import { and, asc, eq, inArray, isNull, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { guest, ledgerEntry, member, rsvp } from "../../../db/schema";
import { waiverCoverSek } from "../../domain/ledger";
import type { Clock } from "../core/clock";
import type { Tx } from "../core/db/client";
import type { PrepaidPort } from "../core/ports";
import { createLedgerService } from "../ledger/service";
import { createNotifyPort } from "../notifications/notify";
import { rsvpDeps } from "./deps";
import type { EventRow } from "./model";
import { resolveEventBookingPolicy } from "./policy";

/**
 * Refill engine (WHITEBOX-PLAN-v2 I1 fix, F-I1-003/F-I1-004; council triage 2026-12-02).
 *
 * One implementation of "a late-cancelled spot was taken again, so reverse the
 * cancelled member's charge". It previously existed twice — claim.ts and
 * postclose.ts — and the copies had drifted: the claim path ignored
 * `guest.cancelledAt` (refunded the wrong charge) and capped refills at 1 per
 * call regardless of seats filled, while the postclose offer-phase branch forgot
 * to call it at all (a post-cutoff late join left the canceller charged).
 *
 * Semantics (unchanged from the tested postclose version, now applied uniformly):
 * - Candidates: `late_cancelled` rows with `refilled = false`.
 * - Effective time: member `cancelledAt ?? requestedAt`; guest
 *   `cancelledAt ?? hostCancelledAt ?? requestedAt` (earliest wins, F-I1-004).
 * - Order: effective time, then member before guest, then id.
 * - How many: `min(seatsFilled, candidates - freeSpots)` — refunds are owed only
 *   when seats actually filled AND cancellers outnumber the seats still free.
 *
 * Every confirm path calls `afterSeatsFilled` with the number of seats it just
 * filled: offer claims (1), late immediate confirm, auto-promotion, and the
 * capacity-raise promotion.
 */

export interface RefillCandidate {
  kind: "member" | "guest";
  id: string;
  memberId: string;
  /** Effective cancellation instant, epoch ms. */
  at: number;
  /** Capacity in effect at cancel time (member rows, #197); null when unstamped. */
  cancelledAtCapacity: number | null;
}

export function selectRefillTargets(
  candidates: readonly RefillCandidate[],
  freeSpots: number,
  seatsFilled: number,
): RefillCandidate[] {
  if (seatsFilled <= 0) return [];
  const sorted = [...candidates].sort((a, b) => {
    if (a.at !== b.at) return a.at - b.at;
    if (a.kind !== b.kind) return a.kind === "member" ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const toRefill = Math.min(seatsFilled, Math.max(0, sorted.length - freeSpots));
  return sorted.slice(0, Math.max(0, toRefill));
}

async function loadCandidates(tx: Tx, eventId: string): Promise<RefillCandidate[]> {
  const cancelledRsvps = await tx
    .select()
    .from(rsvp)
    .where(
      and(eq(rsvp.eventId, eventId), eq(rsvp.status, "late_cancelled"), eq(rsvp.refilled, false)),
    );

  const cancelledGuests = await tx
    .select({ guest, memberId: guest.hostMemberId, hostCancelledAt: rsvp.cancelledAt })
    .from(guest)
    .leftJoin(rsvp, eq(guest.rsvpId, rsvp.id))
    .where(
      and(
        eq(guest.eventId, eventId),
        eq(guest.status, "late_cancelled"),
        eq(guest.refilled, false),
      ),
    );

  return [
    ...cancelledRsvps.map((row) => ({
      kind: "member" as const,
      id: row.id,
      memberId: row.memberId,
      at: (row.cancelledAt ?? row.requestedAt).getTime(),
      cancelledAtCapacity: row.cancelledAtCapacity,
    })),
    ...cancelledGuests.map(({ guest: g, memberId, hostCancelledAt }) => ({
      kind: "guest" as const,
      id: g.id,
      memberId,
      at: (g.cancelledAt ?? hostCancelledAt ?? g.requestedAt).getTime(),
      cancelledAtCapacity: null,
    })),
  ];
}

async function confirmedCount(tx: Tx, eventId: string): Promise<number> {
  const members = await tx
    .select({ id: rsvp.id })
    .from(rsvp)
    .where(and(eq(rsvp.eventId, eventId), eq(rsvp.status, "confirmed")));
  const guests = await tx
    .select({ id: guest.id })
    .from(guest)
    .where(and(eq(guest.eventId, eventId), eq(guest.status, "confirmed")));
  return members.length + guests.length;
}

/** Earliest charge for this seat that has no reversal row yet. */
export async function findUnreversedCharge(
  tx: Tx,
  eventId: string,
  memberId: string,
  guestId: string | null,
): Promise<{ id: string; amountSek: number } | undefined> {
  const reversal = alias(ledgerEntry, "reversal");
  const [row] = await tx
    .select({ id: ledgerEntry.id, amountSek: ledgerEntry.amountSek })
    .from(ledgerEntry)
    .where(
      and(
        eq(ledgerEntry.memberId, memberId),
        eq(ledgerEntry.eventId, eventId),
        eq(ledgerEntry.kind, "charge"),
        guestId ? eq(ledgerEntry.guestId, guestId) : isNull(ledgerEntry.guestId),
        notExists(
          tx
            .select({ id: reversal.id })
            .from(reversal)
            .where(eq(reversal.reversesEntryId, ledgerEntry.id)),
        ),
      ),
    )
    .orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id))
    .limit(1);
  return row;
}

/** True for a club total-mode event that closed with zero confirmed seats (no settled price). */
export function isUnsettledTotalEvent(
  e: Pick<EventRow, "kind" | "adhocFeeMode" | "settledShareSek">,
): boolean {
  return e.kind !== "member_oneoff" && e.adhocFeeMode === "total" && e.settledShareSek === null;
}

/**
 * Per-seat fee charged on a closed event (0 for member one-offs; settled share in total mode).
 */
export function eventSeatFeeSek(
  e: Pick<EventRow, "kind" | "adhocFee" | "adhocFeeMode" | "settledShareSek">,
): number {
  if (e.kind === "member_oneoff") return 0;
  return e.adhocFeeMode === "total" ? (e.settledShareSek ?? 0) : e.adhocFee;
}

/**
 * Charge a seat that was just confirmed on a closed event (#137, S14.1).
 * On `v2`, always checks live pass coverage on series events, refuses unsettled total-mode
 * events, reuses any unreversed charge for the same seat (`activeChargeReused = true`), and
 * stamps `activeChargeEntryId` on the seat.
 */
export async function chargeConfirmedCandidate(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  memberId: string,
  tier: number,
  guestId: string | null,
  keySuffix: string,
  options: { skipIfAlreadyCharged?: boolean; prepaid?: PrepaidPort } = {},
): Promise<{ entryId: string | null; reused: boolean }> {
  const isV2 = resolveEventBookingPolicy(e) === "v2";
  if (isV2 && isUnsettledTotalEvent(e)) return { entryId: null, reused: false };
  const amountSek = eventSeatFeeSek(e);
  if (amountSek <= 0) return { entryId: null, reused: false };

  if (!guestId && e.kind === "series") {
    if (isV2) {
      const prepaid = options.prepaid ?? rsvpDeps().prepaid(tx);
      const covered = await prepaid.isPrepaid({ memberId, eventId: e.id, tx });
      if (covered) return { entryId: null, reused: false };
    } else if (tier === 1) {
      return { entryId: null, reused: false };
    }
  }

  if (isV2 || options.skipIfAlreadyCharged) {
    const existing = await findUnreversedCharge(tx, e.id, memberId, guestId);
    if (existing) {
      if (guestId) {
        await tx
          .update(guest)
          .set({ activeChargeEntryId: existing.id })
          .where(eq(guest.id, guestId));
      } else {
        await tx
          .update(rsvp)
          .set({ activeChargeEntryId: existing.id, activeChargeReused: true })
          .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, memberId)));
      }
      return { entryId: existing.id, reused: true };
    }
  }

  const ledger = createLedgerService({ db: tx, clock });
  const res = await ledger.charge({
    memberId,
    amountSek,
    reason: guestId ? "guest" : "adhoc",
    eventId: e.id,
    ...(guestId ? { guestId } : {}),
    idempotencyKey: `postclose:${e.id}:${keySuffix}`,
  });
  if (guestId) {
    await tx.update(guest).set({ activeChargeEntryId: res.entryId }).where(eq(guest.id, guestId));
  } else {
    await tx
      .update(rsvp)
      .set({ activeChargeEntryId: res.entryId, activeChargeReused: false })
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, memberId)));
  }
  return { entryId: res.entryId, reused: false };
}

/**
 * Call after an action filled `seatsFilled` seats on a closed event. Reverses the
 * earliest unreversed charge of each refill target and notifies them. Idempotent:
 * already-refilled rows are excluded, and reversal/notification keys are stable.
 *
 * `fromCapacityRaise` (#197) restricts member candidates to those whose
 * `cancelledAtCapacity` stamp is below the FINAL capacity: a raise refunds only
 * when the seat was genuinely re-sold (capacity above what it was at the cancel),
 * never when it merely restores an earlier reduction (the S4.4b rule). Unstamped
 * rows (cancels that predate the stamp, or test fixtures) are ineligible on the
 * raise path — conservative by default.
 */
export async function afterSeatsFilled(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  seatsFilled: number,
  options: { fromCapacityRaise?: boolean } = {},
): Promise<void> {
  if (seatsFilled <= 0) return;
  if (resolveEventBookingPolicy(e) === "v2") return;
  let candidates = await loadCandidates(tx, e.id);
  if (options.fromCapacityRaise) {
    candidates = candidates.filter((c) =>
      c.kind === "guest"
        ? false // guest seats have no capacity stamp; the raise path stays conservative
        : c.cancelledAtCapacity !== null && e.capacity > c.cancelledAtCapacity,
    );
  }
  if (candidates.length === 0) return;

  const freeSpots = Math.max(0, e.capacity - (await confirmedCount(tx, e.id)));
  const targets = selectRefillTargets(candidates, freeSpots, seatsFilled);
  if (targets.length === 0) return;

  // Take payer locks in ID order across events while keeping refunds in cancellation order.
  await tx
    .select({ id: member.id })
    .from(member)
    .where(inArray(member.id, [...new Set(targets.map((target) => target.memberId))]))
    .orderBy(asc(member.id))
    .for("no key update");

  const now = clock.now();
  const ledger = createLedgerService({ db: tx, clock });
  const notify = createNotifyPort({ db: tx, clock });

  for (const target of targets) {
    if (target.kind === "member") {
      await tx.update(rsvp).set({ refilled: true }).where(eq(rsvp.id, target.id));
    } else {
      await tx.update(guest).set({ refilled: true }).where(eq(guest.id, target.id));
    }

    const unreversedCharge = await findUnreversedCharge(
      tx,
      e.id,
      target.memberId,
      target.kind === "guest" ? target.id : null,
    );

    let reversedSek = 0;
    if (unreversedCharge) {
      const itemized = await ledger.itemize(target.memberId);
      const forgivenSek = waiverCoverSek(
        itemized.items.map((item) => item.entry),
        unreversedCharge.id,
      );
      reversedSek = unreversedCharge.amountSek - forgivenSek;
      if (reversedSek > 0) {
        await ledger.reverse({
          entryId: unreversedCharge.id,
          idempotencyKey: `refill:${unreversedCharge.id}`,
          ...(forgivenSek > 0 ? { amountSek: reversedSek } : {}),
        });
      }
    }

    await notify.notify({
      memberId: target.memberId,
      category: "rsvp_status",
      title: "Spot refilled",
      body:
        reversedSek === 0
          ? `Your cancelled spot for ${e.title} was refilled.`
          : reversedSek === unreversedCharge?.amountSek
            ? `Your cancelled spot for ${e.title} was refilled and your ${String(reversedSek)} kr charge was reversed.`
            : `Your cancelled spot for ${e.title} was refilled and ${String(reversedSek)} kr was reversed on your balance.`,
      link: `/events/${e.shareSlug}`,
      idempotencyKey: `refill-notify:${e.id}:${target.kind}:${target.id}:${String(now.getTime())}`,
    });
  }
}
