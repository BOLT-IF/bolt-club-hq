import { and, asc, eq, inArray, isNull, lte, ne, or } from "drizzle-orm";

import { event, guest, rsvp, series, term } from "../../../db/schema";
import { allocate, type Candidate } from "../../domain/allocation";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import { splitTotalCost } from "../events/cost-split";
import { createLedgerService } from "../ledger/service";
import { createNotifyPort } from "../notifications/notify";
import { rsvpDeps } from "./deps";

type EventRow = typeof event.$inferSelect;
type RsvpRow = typeof rsvp.$inferSelect;
type GuestRow = typeof guest.$inferSelect;

/** PLAN §6.3: a single read closes at most 5 due events. */
export const CLOSE_ON_READ_LIMIT = 5;

const ACTIVE_STATUSES = ["requested", "confirmed", "waitlisted"] as const;

export interface CloseDueOptions {
  /** Max due events to close in one call. Default 5 (PLAN §6.3); null means uncapped (cron). */
  limit?: number | null;
  /** Prioritize this event id if due (e.g. GET /events/:id or GET /events/:id/rsvp). */
  targetEventId?: string;
  /** Prioritize this share slug if due (e.g. GET /events/by-slug/:slug). */
  targetSlug?: string;
  /** Close only the target, never unrelated overdue events (keeps lock scope to one event). */
  onlyTarget?: boolean;
}

function buildCloseNotification(
  e: EventRow,
  memberAfter: "confirmed" | "waitlisted",
  memberChanged: boolean,
  memberChargedSek: number,
  confirmedGuestCount: number,
  waitlistedGuestCount: number,
): { title: string; body: string } {
  if (memberAfter === "waitlisted") {
    return {
      title: "On the waitlist",
      body: `You're on the waitlist for ${e.title}`,
    };
  }
  const guestParts: string[] = [];
  if (confirmedGuestCount > 0) {
    guestParts.push(
      `${String(confirmedGuestCount)} ${confirmedGuestCount === 1 ? "guest" : "guests"} confirmed`,
    );
  }
  if (waitlistedGuestCount > 0) {
    guestParts.push(
      `${String(waitlistedGuestCount)} ${waitlistedGuestCount === 1 ? "guest" : "guests"} waitlisted`,
    );
  }
  if (e.kind === "admin_oneoff" && e.adhocFeeMode === "total" && memberChargedSek > 0) {
    const shareSentence = `You were charged ${String(memberChargedSek)} kr for your share of ${e.title}.`;
    return {
      title: memberChanged ? "You're in" : "RSVP update",
      body: guestParts.length > 0 ? `${shareSentence} · ${guestParts.join(" · ")}` : shareSentence,
    };
  }
  const parts: string[] = [e.title, ...guestParts];
  if (memberChargedSek > 0) {
    parts.push(`${String(memberChargedSek)} kr charged`);
  }
  return {
    title: memberChanged ? "You're in" : "RSVP update",
    body: parts.join(" · "),
  };
}

/**
 * Closes an already-locked event row inside the caller's transaction (S14.1).
 * Callers locking both `series` and `event` must acquire `series` before `event`.
 * Returns the updated closed event row, or null when the row is not due / already closed.
 */
export async function closeEventLocked(
  tx: Tx,
  clock: Clock,
  e: EventRow,
): Promise<EventRow | null> {
  const now = clock.now();
  if (e.closedProcessedAt !== null || e.status !== "scheduled" || e.rsvpCloseAt > now) {
    return null;
  }

  const activeRsvps = await tx
    .select()
    .from(rsvp)
    .where(and(eq(rsvp.eventId, e.id), inArray(rsvp.status, [...ACTIVE_STATUSES])))
    .orderBy(asc(rsvp.requestedAt), asc(rsvp.id));

  const effectiveRsvps: RsvpRow[] = [];
  if (e.kind === "series") {
    const prepaid = rsvpDeps().prepaid(tx);
    for (const r of activeRsvps) {
      if (r.tier === 1) {
        const covered = await prepaid.isPrepaid({ memberId: r.memberId, eventId: e.id, tx });
        if (!covered) {
          await tx.update(rsvp).set({ tier: 2 }).where(eq(rsvp.id, r.id));
          effectiveRsvps.push({ ...r, tier: 2 });
          continue;
        }
      }
      effectiveRsvps.push(r);
    }
  } else {
    effectiveRsvps.push(...activeRsvps);
  }

  const activeGuests: GuestRow[] = await tx
    .select()
    .from(guest)
    .where(and(eq(guest.eventId, e.id), inArray(guest.status, [...ACTIVE_STATUSES])))
    .orderBy(asc(guest.requestedAt), asc(guest.id));

  const independentConfirmed = activeGuests.filter(
    (g) => g.rsvpId === null && g.status === "confirmed",
  );
  const linkedGuests = activeGuests.filter((g) => g.rsvpId !== null);

  const candidates: Candidate[] = [
    ...effectiveRsvps.map((r) => ({
      kind: "member" as const,
      id: r.id,
      // PLAN §6.8: tier 1 only on series events; admin/member one-offs never have tier 1.
      tier: e.kind === "series" && r.tier === 1 ? (1 as const) : (2 as const),
      requestedAt: r.requestedAt.getTime(),
    })),
    ...linkedGuests.map((g) => ({
      kind: "guest" as const,
      id: g.id,
      hostId: g.rsvpId,
      tier: 3 as const,
      requestedAt: g.requestedAt.getTime(),
    })),
  ];

  const roster = allocate({
    mode: e.allocationMode,
    capacity: Math.max(0, e.capacity - independentConfirmed.length),
    candidates,
  });

  const confirmedMemberIds = new Set(
    roster.confirmed.filter((c) => c.kind === "member").map((c) => c.id),
  );
  const waitlistedMemberIds = new Set(
    roster.waitlist.filter((c) => c.kind === "member").map((c) => c.id),
  );
  const confirmedGuestIds = new Set(
    roster.confirmed.filter((c) => c.kind === "guest").map((c) => c.id),
  );
  const waitlistedGuestIds = new Set(
    roster.waitlist.filter((c) => c.kind === "guest").map((c) => c.id),
  );

  await persistAllocation(
    tx,
    now,
    effectiveRsvps,
    linkedGuests,
    confirmedMemberIds,
    waitlistedMemberIds,
    confirmedGuestIds,
    waitlistedGuestIds,
  );

  const confirmedSeats =
    confirmedMemberIds.size + confirmedGuestIds.size + independentConfirmed.length;
  const settledShareSek =
    e.adhocFeeMode === "total" && confirmedSeats > 0
      ? splitTotalCost(e.adhocFee, confirmedSeats).shareSek
      : null;

  const [closedEvent] = await tx
    .update(event)
    .set({
      status: "closed",
      closedProcessedAt: now,
      ...(settledShareSek !== null ? { settledShareSek } : {}),
    })
    .where(eq(event.id, e.id))
    .returning();
  if (!closedEvent) throw new Error("closeEvent: update returned no row");

  const chargedByMember = await chargeConfirmed(
    tx,
    clock,
    closedEvent,
    effectiveRsvps,
    [...linkedGuests, ...independentConfirmed],
    confirmedMemberIds,
    new Set([...confirmedGuestIds, ...independentConfirmed.map((g) => g.id)]),
  );

  await notifyParticipants(
    tx,
    clock,
    closedEvent,
    effectiveRsvps,
    linkedGuests,
    confirmedMemberIds,
    confirmedGuestIds,
    chargedByMember,
  );

  await publishEvent(tx, clock, {
    id: `evo_close_${e.id}`,
    type: "event_closed",
    payload: {
      eventId: e.id,
      closedAt: now.toISOString(),
      confirmedCount: confirmedSeats,
      waitlistedCount: roster.waitlist.length,
    },
  });

  return closedEvent;
}

/**
 * Closes one event inside a single transaction (PLAN §6.3):
 * 1. Peek `seriesId`, lock `series` before `event` (`FOR UPDATE SKIP LOCKED`), re-verify `seriesId`.
 * 2. Run `closeEventLocked` (re-check close state, verify live passes, allocate, charge, notify, outbox).
 *
 * Returns true if this call closed the event, false if already closed, not due, or locked by another worker.
 */
export async function closeEvent(db: Db | Tx, clock: Clock, eventId: string): Promise<boolean> {
  const [peek] = await db
    .select({ seriesId: event.seriesId })
    .from(event)
    .where(eq(event.id, eventId));
  if (!peek) return false;

  return db.transaction(async (tx) => {
    if (peek.seriesId !== null) {
      await tx
        .select({ id: series.id })
        .from(series)
        .where(eq(series.id, peek.seriesId))
        .for("update");
    }
    const [e] = await tx
      .select()
      .from(event)
      .where(eq(event.id, eventId))
      .for("update", { skipLocked: true });

    if (!e || e.seriesId !== peek.seriesId) {
      return false;
    }

    return (await closeEventLocked(tx, clock, e)) !== null;
  });
}

async function persistAllocation(
  tx: Tx,
  now: Date,
  activeRsvps: readonly RsvpRow[],
  activeGuests: readonly GuestRow[],
  confirmedMemberIds: ReadonlySet<string>,
  waitlistedMemberIds: ReadonlySet<string>,
  confirmedGuestIds: ReadonlySet<string>,
  waitlistedGuestIds: ReadonlySet<string>,
): Promise<void> {
  const rsvpToConfirm = activeRsvps
    .filter((r) => confirmedMemberIds.has(r.id) && (r.status !== "confirmed" || !r.confirmedAt))
    .map((r) => r.id);
  if (rsvpToConfirm.length > 0) {
    await tx
      .update(rsvp)
      .set({ status: "confirmed", confirmedAt: now })
      .where(inArray(rsvp.id, rsvpToConfirm));
  }

  const rsvpToWaitlist = activeRsvps
    .filter(
      (r) => waitlistedMemberIds.has(r.id) && (r.status !== "waitlisted" || r.confirmedAt !== null),
    )
    .map((r) => r.id);
  if (rsvpToWaitlist.length > 0) {
    await tx
      .update(rsvp)
      .set({ status: "waitlisted", confirmedAt: null })
      .where(inArray(rsvp.id, rsvpToWaitlist));
  }

  const guestsToConfirm = activeGuests
    .filter((g) => confirmedGuestIds.has(g.id) && g.status !== "confirmed")
    .map((g) => g.id);
  if (guestsToConfirm.length > 0) {
    await tx.update(guest).set({ status: "confirmed" }).where(inArray(guest.id, guestsToConfirm));
  }

  const guestsToWaitlist = activeGuests
    .filter((g) => waitlistedGuestIds.has(g.id) && g.status !== "waitlisted")
    .map((g) => g.id);
  if (guestsToWaitlist.length > 0) {
    await tx.update(guest).set({ status: "waitlisted" }).where(inArray(guest.id, guestsToWaitlist));
  }
}

async function chargeConfirmed(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  activeRsvps: readonly RsvpRow[],
  activeGuests: readonly GuestRow[],
  confirmedMemberIds: ReadonlySet<string>,
  confirmedGuestIds: ReadonlySet<string>,
): Promise<Map<string, number>> {
  const chargedByMember = new Map<string, number>();
  // PLAN §5.2 inv. 6, §6.4: member one-offs never touch the ledger.
  if (e.kind === "member_oneoff" || e.adhocFee <= 0) {
    return chargedByMember;
  }
  const unitFee = e.adhocFeeMode === "total" ? (e.settledShareSek ?? 0) : e.adhocFee;
  if (unitFee <= 0) {
    return chargedByMember;
  }

  const ledger = createLedgerService({ db: tx, clock });

  for (const r of activeRsvps) {
    if (!confirmedMemberIds.has(r.id)) continue;
    // Prepaid series members (tier 1) are never charged for themselves.
    // Admin one-offs have no tier 1 (PLAN §6.8): everyone confirmed pays.
    if (e.kind === "series" && r.tier === 1) continue;

    const res = await ledger.charge({
      memberId: r.memberId,
      amountSek: unitFee,
      reason: "adhoc",
      eventId: e.id,
      idempotencyKey: `close:${e.id}:${r.memberId}`,
    });
    await tx
      .update(rsvp)
      .set({ activeChargeEntryId: res.entryId, activeChargeReused: false })
      .where(eq(rsvp.id, r.id));
    chargedByMember.set(r.memberId, (chargedByMember.get(r.memberId) ?? 0) + unitFee);
  }

  for (const g of activeGuests) {
    if (!confirmedGuestIds.has(g.id)) continue;
    if (g.rsvpId === null && g.activeChargeEntryId !== null) continue;

    // Guests are always charged to their host, even when the host is prepaid (PLAN §6.4).
    const res = await ledger.charge({
      memberId: g.hostMemberId,
      amountSek: unitFee,
      reason: "guest",
      eventId: e.id,
      guestId: g.id,
      idempotencyKey: `close:${e.id}:guest:${g.id}`,
    });
    await tx.update(guest).set({ activeChargeEntryId: res.entryId }).where(eq(guest.id, g.id));
    if (g.rsvpId !== null) {
      chargedByMember.set(g.hostMemberId, (chargedByMember.get(g.hostMemberId) ?? 0) + unitFee);
    }
  }

  return chargedByMember;
}

async function notifyParticipants(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  activeRsvps: readonly RsvpRow[],
  activeGuests: readonly GuestRow[],
  confirmedMemberIds: ReadonlySet<string>,
  confirmedGuestIds: ReadonlySet<string>,
  chargedByMember: ReadonlyMap<string, number>,
): Promise<void> {
  const notify = createNotifyPort({ db: tx, clock });
  const guestsByRsvp = new Map<string, GuestRow[]>();
  for (const g of activeGuests) {
    if (g.rsvpId === null) continue;
    const list = guestsByRsvp.get(g.rsvpId);
    if (list) list.push(g);
    else guestsByRsvp.set(g.rsvpId, [g]);
  }

  for (const r of activeRsvps) {
    const afterStatus: "confirmed" | "waitlisted" = confirmedMemberIds.has(r.id)
      ? "confirmed"
      : "waitlisted";
    const memberChanged = r.status !== afterStatus;

    const myGuests = guestsByRsvp.get(r.id) ?? [];
    let confirmedGuestCount = 0;
    let waitlistedGuestCount = 0;
    let guestChanged = false;
    for (const g of myGuests) {
      const gAfter = confirmedGuestIds.has(g.id) ? "confirmed" : "waitlisted";
      if (gAfter === "confirmed") confirmedGuestCount += 1;
      else waitlistedGuestCount += 1;
      if (g.status !== gAfter) guestChanged = true;
    }

    const memberCharged = chargedByMember.get(r.memberId) ?? 0;
    if (
      !memberChanged &&
      !guestChanged &&
      !(e.kind === "admin_oneoff" && e.adhocFeeMode === "total" && memberCharged > 0)
    ) {
      continue;
    }

    const { title, body } = buildCloseNotification(
      e,
      afterStatus,
      memberChanged,
      memberCharged,
      confirmedGuestCount,
      waitlistedGuestCount,
    );

    await notify.notify({
      memberId: r.memberId,
      category: "rsvp_status",
      title,
      body,
      link: `/events/${e.shareSlug}`,
      idempotencyKey: `close-notify:${e.id}:${r.memberId}`,
    });
  }
}

const nonDraftTerm = or(isNull(term.status), ne(term.status, "draft"));

/**
 * Finds due scheduled events (`rsvpCloseAt <= now`, `closedProcessedAt IS NULL`) and closes
 * up to `limit` of them (default 5 for close-on-read; pass `limit: null` in the cron hook).
 */
export async function closeDueEvents(
  db: Db | Tx,
  clock: Clock,
  options: CloseDueOptions = {},
): Promise<number> {
  const limit = options.limit === undefined ? CLOSE_ON_READ_LIMIT : options.limit;
  if (limit !== null && limit <= 0) return 0;

  const now = clock.now();
  const baseCond = and(
    eq(event.status, "scheduled"),
    isNull(event.closedProcessedAt),
    lte(event.rsvpCloseAt, now),
    nonDraftTerm,
  );

  const ids: string[] = [];
  let targetId: string | undefined;
  const targetCond = options.targetEventId
    ? eq(event.id, options.targetEventId)
    : options.targetSlug
      ? eq(event.shareSlug, options.targetSlug)
      : null;

  if (targetCond) {
    const [hit] = await db
      .select({ id: event.id })
      .from(event)
      .leftJoin(series, eq(event.seriesId, series.id))
      .leftJoin(term, eq(series.termId, term.id))
      .where(and(baseCond, targetCond))
      .limit(1);
    if (hit) {
      targetId = hit.id;
      ids.push(hit.id);
    }
  }

  const remaining = limit === null ? null : limit - ids.length;
  if (!options.onlyTarget && (remaining === null || remaining > 0)) {
    const cond = targetId !== undefined ? and(baseCond, ne(event.id, targetId)) : baseCond;
    const query = db
      .select({ id: event.id })
      .from(event)
      .leftJoin(series, eq(event.seriesId, series.id))
      .leftJoin(term, eq(series.termId, term.id))
      .where(cond)
      .orderBy(asc(event.rsvpCloseAt), asc(event.id));
    const more = remaining === null ? await query : await query.limit(remaining);
    for (const row of more) ids.push(row.id);
  }

  let closed = 0;
  for (const id of ids) {
    if (await closeEvent(db, clock, id)) closed += 1;
  }
  return closed;
}

/** Earliest `rsvpCloseAt` among unclosed scheduled events, or null when none remain. */
export async function nextCloseDueAt(db: Db): Promise<Date | null> {
  const [row] = await db
    .select({ rsvpCloseAt: event.rsvpCloseAt })
    .from(event)
    .leftJoin(series, eq(event.seriesId, series.id))
    .leftJoin(term, eq(series.termId, term.id))
    .where(and(eq(event.status, "scheduled"), isNull(event.closedProcessedAt), nonDraftTerm))
    .orderBy(asc(event.rsvpCloseAt))
    .limit(1);
  return row?.rsvpCloseAt ?? null;
}
