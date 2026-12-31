import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  notInArray,
  or,
} from "drizzle-orm";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  event,
  guest,
  ledgerEntry,
  member,
  pass,
  rsvp,
  series,
  seriesCaptain,
  seriesDiscountEligible,
  seriesInvitedMember,
  term,
  type SeriesAccessMode,
} from "../../../db/schema";
import { resolveTermMembershipPeriod } from "../../domain/club-fee";
import {
  itemize,
  LedgerError,
  selfLedgerGuard,
  waiverCoverSek,
  type LedgerRow,
} from "../../domain/ledger";
import { computePassOffer, passTermsNotice } from "../../domain/proration";
import { localParts, weeklyOccurrences } from "../../domain/recurrence";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import type { CurrentMember } from "../core/ports";
import { canAccessSeries, filterAccessibleSeries } from "../events/audience";
import { ensureClubFeeForMember } from "../ledger/club-fees";
import { createLedgerService } from "../ledger/service";
import { createNotifyPort } from "../notifications/notify";
import { closeEventLocked } from "../rsvp/close";
import { findUnreversedCharge } from "../rsvp/refill";
import {
  loadOccurrenceEvents,
  occupiedOccurrenceDates,
  type OccurrenceEvent,
} from "../terms/occurrence-events";

const DAY_MS = 86_400_000;
export const SALE_TERM_STATUSES = ["open_for_passes", "active"] as const;

type SeriesRow = typeof series.$inferSelect;
type TermRow = typeof term.$inferSelect;
type EventRow = typeof event.$inferSelect;
type PassRow = typeof pass.$inferSelect;

export type ServiceOut<T> =
  | { ok: true; value: T }
  | { ok: false; status: ContentfulStatusCode; body: { error: string } & Record<string, unknown> };

const ok = <T>(value: T): ServiceOut<T> => ({ ok: true, value });
const fail = (
  status: ContentfulStatusCode,
  error: string,
  extra: Record<string, unknown> = {},
): ServiceOut<never> => ({ ok: false, status, body: { error, ...extra } });

export interface PassOfferView {
  seriesId: string;
  seriesName: string;
  termId: string;
  termName: string;
  accessMode: SeriesAccessMode;
  format: string;
  weekday: number;
  startTime: string;
  durationMin: number;
  location: string | null;
  passPrice: number;
  regularPassPrice: number;
  discounted: boolean;
  priceSek: number;
  remainingEvents: number;
  totalEvents: number;
  passCap: number;
  passesSold: number;
  seatsRemaining: number;
  alreadyOwned: boolean;
  termsNotice: string;
}

export interface MemberPassView {
  id: string;
  seriesId: string;
  seriesName: string;
  termName: string;
  priceCharged: number;
  eventsCovered: number;
  status: PassRow["status"];
  purchasedAt: string;
  revokedAt: string | null;
}

export interface AdminPassView {
  id: string;
  memberId: string;
  memberName: string;
  paymentRef: string;
  seriesId: string;
  seriesName: string;
  termName: string;
  priceCharged: number;
  eventsCovered: number;
  purchasedAt: string;
  chargeStatus: "unpaid" | "partly_paid" | "paid" | "none";
  unpaidSek: number;
  daysElapsed: number;
  revocable: boolean;
}

function isOpenForPass(e: Pick<EventRow, "status" | "rsvpCloseAt" | "endsAt">, now: Date): boolean {
  return e.status === "scheduled" && e.rsvpCloseAt > now && e.endsAt > now;
}

/**
 * Counts total planned sessions and remaining open sessions for a series at `now`.
 * Uses concrete event rows where generated and falls back to `weeklyOccurrences` for
 * dates not yet generated (e.g. when a term opens for passes before `generate-events`).
 */
export function calculateOffer(
  s: SeriesRow,
  t: TermRow,
  seriesEvents: readonly OccurrenceEvent[],
  now: Date,
  discountEligible = false,
) {
  const occupiedDates = occupiedOccurrenceDates(seriesEvents);
  const ungenerated = weeklyOccurrences({
    startsOn: t.startsOn,
    endsOn: t.endsOn,
    weekday: s.weekday,
    startTime: s.startTime,
    durationMin: s.durationMin,
    rsvpCloseOffsetMin: s.rsvpCloseOffsetMin,
    skipDates: s.skipDates,
  }).filter((occ) => !occupiedDates.has(occ.date));
  const totalEvents = seriesEvents.length + ungenerated.length;
  const remainingEvents =
    seriesEvents.filter((ev) => isOpenForPass(ev.event, now)).length +
    ungenerated.filter((occ) => occ.rsvpCloseAt > now && occ.endsAt > now).length;
  const discounted = discountEligible && s.discountedPassPrice !== null;
  const effectivePassPrice = discounted ? (s.discountedPassPrice ?? s.passPrice) : s.passPrice;
  return {
    ...computePassOffer({
      passPrice: effectivePassPrice,
      remainingEvents,
      totalEvents,
    }),
    effectivePassPrice,
    discounted,
  };
}

/** Counts only guests linked to the member's RSVP; independent guests are unaffected by pass downgrades. */
async function countActiveGuests(tx: Tx, rsvpId: string): Promise<number> {
  const [{ n } = { n: 0 }] = await tx
    .select({ n: count() })
    .from(guest)
    .where(
      and(
        eq(guest.rsvpId, rsvpId),
        notInArray(guest.status, ["cancelled", "late_cancelled", "declined"]),
      ),
    );
  return n;
}

/**
 * Upgrades (`pass_purchased`) or downgrades (`pass_revoked`) the member's open future
 * series RSVPs (before close) while holding event locks in id order to serialise with `putRsvp`.
 */
async function transitionOpenSeriesRsvps(
  tx: Tx,
  clock: Clock,
  input: {
    seriesId: string;
    memberId: string;
    now: Date;
    direction: "upgrade" | "downgrade";
  },
): Promise<{ changed: number; nearestCloseAt: Date | null }> {
  // Both upgrade and downgrade only touch events whose RSVP close is still ahead and unprocessed.
  // Overdue events are closed first via `closeOverdueSeriesEvents` before revocation proceeds (S14.1).
  const openEvents = await tx
    .select()
    .from(event)
    .where(
      and(
        eq(event.seriesId, input.seriesId),
        eq(event.kind, "series"),
        eq(event.status, "scheduled"),
        gt(event.rsvpCloseAt, input.now),
        isNull(event.closedProcessedAt),
        gt(event.endsAt, input.now),
      ),
    )
    .orderBy(asc(event.id))
    .for("update");

  const tieredEvents = openEvents.filter((row) => row.allocationMode === "tiered");
  if (tieredEvents.length === 0) return { changed: 0, nearestCloseAt: null };
  const booked = await tx
    .select()
    .from(rsvp)
    .where(
      and(
        eq(rsvp.memberId, input.memberId),
        inArray(
          rsvp.eventId,
          tieredEvents.map((row) => row.id),
        ),
      ),
    );
  const rsvpByEvent = new Map(booked.map((row) => [row.eventId, row]));
  let changed = 0;
  let nearestCloseAt: Date | null = null;
  for (const ev of tieredEvents) {
    const existing = rsvpByEvent.get(ev.id);
    if (!existing) continue;

    if (input.direction === "upgrade") {
      if (existing.status !== "requested") continue;
      const [updated] = await tx
        .update(rsvp)
        .set({ status: "confirmed", tier: 1, confirmedAt: input.now })
        .where(eq(rsvp.id, existing.id))
        .returning();
      if (!updated) continue;
      await publishEvent(tx, clock, {
        id: `evo_${crypto.randomUUID()}`,
        type: "rsvp_changed",
        payload: {
          eventId: updated.eventId,
          memberId: updated.memberId,
          rsvpId: updated.id,
          status: updated.status,
          previousStatus: existing.status,
          tier: updated.tier,
          guests: await countActiveGuests(tx, updated.id),
          reason: "pass_purchased",
        },
      });
      changed += 1;
      if (nearestCloseAt === null || ev.rsvpCloseAt < nearestCloseAt) {
        nearestCloseAt = ev.rsvpCloseAt;
      }
    } else {
      if (
        existing.status === "cancelled" ||
        existing.status === "late_cancelled" ||
        existing.status === "declined"
      )
        continue;
      if (existing.status !== "confirmed" && existing.tier !== 1) continue;
      const [updated] = await tx
        .update(rsvp)
        .set({ status: "requested", tier: 2, confirmedAt: null })
        .where(eq(rsvp.id, existing.id))
        .returning();
      if (!updated) continue;
      await publishEvent(tx, clock, {
        id: `evo_${crypto.randomUUID()}`,
        type: "rsvp_changed",
        payload: {
          eventId: updated.eventId,
          memberId: updated.memberId,
          rsvpId: updated.id,
          status: updated.status,
          previousStatus: existing.status,
          tier: updated.tier,
          guests: await countActiveGuests(tx, updated.id),
          reason: "pass_revoked",
        },
      });
      changed += 1;
      if (nearestCloseAt === null || ev.rsvpCloseAt < nearestCloseAt) {
        nearestCloseAt = ev.rsvpCloseAt;
      }
    }
  }
  return { changed, nearestCloseAt };
}

export async function listOffersAndPasses(
  db: Db,
  actorOrMemberId: CurrentMember | string,
  clock: Clock,
  options: { includeRestricted?: boolean } = {},
): Promise<{
  offers: PassOfferView[];
  passes: (MemberPassView & { termStatus: TermRow["status"] })[];
}> {
  const now = clock.now();
  const memberId = typeof actorOrMemberId === "string" ? actorOrMemberId : actorOrMemberId.id;
  let actor: CurrentMember | null;
  if (typeof actorOrMemberId === "string") {
    const [row] = await db
      .select({ id: member.id, role: member.role, status: member.status })
      .from(member)
      .where(eq(member.id, memberId))
      .limit(1);
    actor = row ? { ...row, seriesIds: [] } : null;
  } else {
    actor = actorOrMemberId;
  }

  const allSeriesRows = await db
    .select({ series, term })
    .from(series)
    .innerJoin(term, eq(term.id, series.termId))
    .where(inArray(term.status, [...SALE_TERM_STATUSES]))
    .orderBy(asc(term.startsOn), asc(series.weekday), asc(series.startTime), asc(series.name));

  const seriesRows =
    options.includeRestricted === true
      ? actor && actor.status === "active"
        ? allSeriesRows
        : []
      : (
          await filterAccessibleSeries(
            db,
            actor,
            allSeriesRows.map((r) => ({
              id: r.series.id,
              accessMode: r.series.accessMode,
              row: r,
            })),
          )
        ).map((v) => v.row);

  const seriesIds = seriesRows.map((r) => r.series.id);
  const events = await loadOccurrenceEvents(db, seriesIds);
  const soldRows =
    seriesIds.length === 0
      ? []
      : await db
          .select({ seriesId: pass.seriesId, n: count() })
          .from(pass)
          .where(and(inArray(pass.seriesId, seriesIds), eq(pass.status, "active")))
          .groupBy(pass.seriesId);
  const myPasses = await db
    .select({
      pass,
      seriesName: series.name,
      termName: term.name,
      termStatus: term.status,
    })
    .from(pass)
    .innerJoin(series, eq(series.id, pass.seriesId))
    .innerJoin(term, eq(term.id, series.termId))
    .where(eq(pass.memberId, memberId))
    .orderBy(desc(pass.purchasedAt), asc(pass.id));
  const eligibleRows =
    seriesIds.length === 0
      ? []
      : await db
          .select({ seriesId: seriesDiscountEligible.seriesId })
          .from(seriesDiscountEligible)
          .where(
            and(
              inArray(seriesDiscountEligible.seriesId, seriesIds),
              eq(seriesDiscountEligible.memberId, memberId),
            ),
          );
  const eligibleSeriesIds = new Set(eligibleRows.map((r) => r.seriesId));

  const eventsBySeries = new Map<string, OccurrenceEvent[]>();
  for (const ev of events) {
    const seriesId = ev.event.seriesId;
    if (!seriesId) continue;
    const list = eventsBySeries.get(seriesId) ?? [];
    list.push(ev);
    eventsBySeries.set(seriesId, list);
  }
  const soldBySeries = new Map(soldRows.map((r) => [r.seriesId, r.n]));
  const ownedSeriesIds = new Set(
    myPasses.filter((p) => p.pass.status === "active").map((p) => p.pass.seriesId),
  );

  const offers: PassOfferView[] = [];
  for (const { series: s, term: t } of seriesRows) {
    const calc = calculateOffer(
      s,
      t,
      eventsBySeries.get(s.id) ?? [],
      now,
      eligibleSeriesIds.has(s.id),
    );
    if (!calc.offered) continue;
    const passesSold = soldBySeries.get(s.id) ?? 0;
    offers.push({
      seriesId: s.id,
      seriesName: s.name,
      termId: t.id,
      termName: t.name,
      accessMode: s.accessMode,
      format: s.format,
      weekday: s.weekday,
      startTime: s.startTime,
      durationMin: s.durationMin,
      location: s.location,
      passPrice: calc.effectivePassPrice,
      regularPassPrice: s.passPrice,
      discounted: calc.discounted,
      priceSek: calc.priceSek,
      remainingEvents: calc.remainingEvents,
      totalEvents: calc.totalEvents,
      passCap: s.passCap,
      passesSold,
      seatsRemaining: Math.max(0, s.passCap - passesSold),
      alreadyOwned: ownedSeriesIds.has(s.id),
      termsNotice: passTermsNotice(calc.remainingEvents),
    });
  }

  return {
    offers,
    passes: myPasses.map(({ pass: p, seriesName, termName, termStatus }) => ({
      id: p.id,
      seriesId: p.seriesId,
      seriesName,
      termName,
      termStatus,
      priceCharged: p.priceCharged,
      eventsCovered: p.eventsCovered,
      status: p.status,
      purchasedAt: p.purchasedAt.toISOString(),
      revokedAt: p.revokedAt?.toISOString() ?? null,
    })),
  };
}

interface IssuePassInput {
  seriesId: string;
  memberId: string;
  actorId: string;
  grant?: { actor: CurrentMember; customPriceSek?: number };
}

interface IssuedPass {
  pass: MemberPassView & { memberId: string; grantedBy: string | null };
  upgradedRsvps: number;
}

export async function issuePass(
  db: Db,
  clock: Clock,
  input: IssuePassInput,
): Promise<ServiceOut<IssuedPass>> {
  const now = clock.now();
  return db.transaction(async (tx) => {
    if (input.grant) {
      const [target] = await tx
        .select({ id: member.id, status: member.status })
        .from(member)
        .where(eq(member.id, input.memberId));
      if (!target) return fail(404, "member_not_found");
      if (target.status !== "active") return fail(409, "member_not_active");
    }

    // Lock the series row so concurrent buyers for the last pass_cap seat strictly serialise.
    const [s] = await tx.select().from(series).where(eq(series.id, input.seriesId)).for("update");
    if (!s) return fail(404, "series_not_found");
    const [t] = await tx.select().from(term).where(eq(term.id, s.termId));
    if (!t) return fail(404, "series_not_found");
    if (!(SALE_TERM_STATUSES as readonly string[]).includes(t.status)) {
      return fail(409, "term_not_open");
    }
    if (!input.grant) {
      const [buyer] = await tx
        .select({ id: member.id, role: member.role, status: member.status })
        .from(member)
        .where(eq(member.id, input.memberId))
        .limit(1);
      if (!buyer || !(await canAccessSeries(tx, { ...buyer, seriesIds: [] }, s.id))) {
        return fail(403, "not_eligible");
      }
    }

    const [existing] = await tx
      .select({ id: pass.id })
      .from(pass)
      .where(
        and(eq(pass.seriesId, s.id), eq(pass.memberId, input.memberId), eq(pass.status, "active")),
      )
      .limit(1);
    if (existing) return fail(409, "already_has_pass");

    const [{ sold } = { sold: 0 }] = await tx
      .select({ sold: count() })
      .from(pass)
      .where(and(eq(pass.seriesId, s.id), eq(pass.status, "active")));
    if (sold >= s.passCap) return fail(409, "pass_cap_reached");

    const [eligibleRow] = await tx
      .select({ memberId: seriesDiscountEligible.memberId })
      .from(seriesDiscountEligible)
      .where(
        and(
          eq(seriesDiscountEligible.seriesId, s.id),
          eq(seriesDiscountEligible.memberId, input.memberId),
        ),
      )
      .limit(1);
    const seriesEvents = await loadOccurrenceEvents(tx, [s.id]);
    const calc = calculateOffer(s, t, seriesEvents, now, eligibleRow !== undefined);
    if (!calc.offered) return fail(409, "no_events_remaining");

    const priceCharged = input.grant?.customPriceSek ?? calc.priceSek;
    let selfLedgerFlagged = false;
    if (input.grant && priceCharged === 0) {
      const grantActor = input.grant.actor;
      if (grantActor.role !== "admin" || grantActor.status !== "active") {
        throw new LedgerError("forbidden", "only an active admin can grant a comp pass");
      }
      let otherActiveAdmins = 0;
      if (grantActor.id === input.memberId) {
        const [others] = await tx
          .select({ n: count() })
          .from(member)
          .where(
            and(
              eq(member.role, "admin"),
              eq(member.status, "active"),
              ne(member.id, grantActor.id),
            ),
          );
        otherActiveAdmins = others?.n ?? 0;
      }
      const verdict = selfLedgerGuard({
        actorId: grantActor.id,
        memberId: input.memberId,
        otherActiveAdmins,
      });
      if (verdict === "block") {
        throw new LedgerError(
          "self_ledger_blocked",
          "an admin cannot grant themselves a free pass while another admin exists",
        );
      }
      selfLedgerFlagged = verdict === "allow_flagged";
    }

    const { pass: issued, upgradedRsvps } = await writeIssuedPass(tx, clock, input, {
      series: s,
      term: t,
      now,
      priceCharged,
      eventsCovered: calc.remainingEvents,
      selfLedgerFlagged,
    });
    return ok({ pass: issued, upgradedRsvps });
  });
}

/** Persists an assignment after the caller validates eligibility and holds the series lock. */
export async function writeIssuedPass(
  tx: Tx,
  clock: Clock,
  input: IssuePassInput,
  quote: {
    series: SeriesRow;
    term: TermRow;
    now: Date;
    priceCharged: number;
    eventsCovered: number;
    selfLedgerFlagged: boolean;
  },
): Promise<IssuedPass & { clubFeeSek: number }> {
  const { series: s, term: t, now, priceCharged, eventsCovered, selfLedgerFlagged } = quote;
  const passId = `pas_${crypto.randomUUID()}`;
  const [created] = await tx
    .insert(pass)
    .values({
      id: passId,
      memberId: input.memberId,
      seriesId: s.id,
      priceCharged,
      eventsCovered,
      status: "active",
      purchasedAt: now,
      grantedBy: input.grant ? input.grant.actor.id : null,
    })
    .returning();
  if (!created) throw new Error("issuePass: insert returned no row");

  if (priceCharged > 0) {
    await createLedgerService({ db: tx, clock }).charge({
      memberId: input.memberId,
      amountSek: priceCharged,
      reason: "pass",
      passId,
      ...(input.grant ? { actor: input.grant.actor } : {}),
      note: `${s.name} (${String(eventsCovered)} sessions)`,
      idempotencyKey: `pass:${passId}`,
    });
  }

  const period = resolveTermMembershipPeriod(t);
  const clubFee = await ensureClubFeeForMember(tx, clock, {
    memberId: input.memberId,
    clubYear: period.clubYear,
    season: period.season,
    ...(input.grant ? { actor: input.grant.actor } : {}),
  });

  const { changed: upgradedRsvps } = await transitionOpenSeriesRsvps(tx, clock, {
    seriesId: s.id,
    memberId: input.memberId,
    now,
    direction: "upgrade",
  });

  if (input.grant) {
    const priceNote = priceCharged === 0 ? "complimentary (0 kr)" : `${String(priceCharged)} kr`;
    await createNotifyPort({ db: tx, clock }).notify({
      memberId: input.memberId,
      category: "payment_status",
      title: "Pass granted",
      body: `You were granted a ${s.name} pass (${priceNote}). ${passTermsNotice(eventsCovered)}`,
      link: "/money/passes",
      idempotencyKey: `pass-grant:${passId}`,
    });
  }

  await audit(
    tx,
    clock,
    {
      actorId: input.actorId,
      action: input.grant ? "pass.grant" : "pass.purchase",
      entity: "pass",
      entityId: passId,
      after: {
        memberId: input.memberId,
        seriesId: s.id,
        priceCharged,
        eventsCovered,
        upgradedRsvps,
        grantedBy: created.grantedBy,
        ...(input.grant && priceCharged === 0 ? { selfLedgerFlagged } : {}),
      },
    },
    crypto.randomUUID(),
  );

  return {
    pass: {
      id: created.id,
      memberId: created.memberId,
      seriesId: created.seriesId,
      seriesName: s.name,
      termName: t.name,
      priceCharged: created.priceCharged,
      eventsCovered: created.eventsCovered,
      status: created.status,
      purchasedAt: created.purchasedAt.toISOString(),
      revokedAt: null,
      grantedBy: created.grantedBy,
    },
    upgradedRsvps,
    clubFeeSek: clubFee.charged ? clubFee.amountSek : 0,
  };
}

export async function listAdminPasses(db: Db, clock: Clock): Promise<{ passes: AdminPassView[] }> {
  const now = clock.now();

  const rows = await db
    .select({
      pass,
      memberName: member.displayName,
      paymentRef: member.paymentRef,
      seriesName: series.name,
      termName: term.name,
    })
    .from(pass)
    .innerJoin(member, eq(member.id, pass.memberId))
    .innerJoin(series, eq(series.id, pass.seriesId))
    .innerJoin(term, eq(term.id, series.termId))
    .where(eq(pass.status, "active"))
    .orderBy(asc(pass.purchasedAt), asc(pass.id));

  const memberIds = [...new Set(rows.map((r) => r.pass.memberId))];
  const entries =
    memberIds.length === 0
      ? []
      : await db
          .select()
          .from(ledgerEntry)
          .where(inArray(ledgerEntry.memberId, memberIds))
          .orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id));

  type EntryWithPass = LedgerRow & { passId: string | null };
  const byMember = new Map<string, EntryWithPass[]>();
  for (const row of entries) {
    const list = byMember.get(row.memberId) ?? [];
    list.push({
      id: row.id,
      kind: row.kind,
      amountSek: row.amountSek,
      reason: row.reason,
      createdAt: row.createdAt.getTime(),
      reversesEntryId: row.reversesEntryId,
      passId: row.passId,
    });
    byMember.set(row.memberId, list);
  }

  const itemizedByMember = new Map(
    [...byMember.entries()].map(([id, list]) => [id, itemize(list)]),
  );

  const passes: AdminPassView[] = rows.map(
    ({ pass: p, memberName, paymentRef, seriesName, termName }) => {
      const itemized = itemizedByMember.get(p.memberId);
      const chargeItem = itemized?.items.find(
        (i) => i.entry.passId === p.id && i.entry.kind === "charge" && i.entry.reason === "pass",
      );
      const unpaidSek =
        chargeItem && (chargeItem.status === "unpaid" || chargeItem.status === "partly_paid")
          ? chargeItem.outstandingSek
          : 0;
      const chargeStatus: AdminPassView["chargeStatus"] =
        !chargeItem || chargeItem.status === "reversed"
          ? "none"
          : chargeItem.status === "paid"
            ? "paid"
            : chargeItem.status === "partly_paid"
              ? "partly_paid"
              : "unpaid";

      const daysElapsed = Math.max(
        0,
        Math.floor((now.getTime() - p.purchasedAt.getTime()) / DAY_MS),
      );
      const revocable = unpaidSek > 0;

      return {
        id: p.id,
        memberId: p.memberId,
        memberName,
        paymentRef,
        seriesId: p.seriesId,
        seriesName,
        termName,
        priceCharged: p.priceCharged,
        eventsCovered: p.eventsCovered,
        purchasedAt: p.purchasedAt.toISOString(),
        chargeStatus,
        unpaidSek,
        daysElapsed,
        revocable,
      };
    },
  );

  return { passes };
}

async function closeOverdueSeriesEvents(
  tx: Tx,
  clock: Clock,
  seriesId: string,
  now: Date,
): Promise<number> {
  const overdue = await tx
    .select()
    .from(event)
    .where(
      and(
        eq(event.seriesId, seriesId),
        eq(event.kind, "series"),
        eq(event.status, "scheduled"),
        isNull(event.closedProcessedAt),
        lte(event.rsvpCloseAt, now),
      ),
    )
    .orderBy(asc(event.id))
    .for("update");
  let closed = 0;
  for (const ev of overdue) {
    if (await closeEventLocked(tx, clock, ev)) closed += 1;
  }
  return closed;
}

export interface PassRevokePreviewView {
  unpaidSek: number;
  reverseAmountSek: number;
  waiverCoverSek: number;
  overdueClosedCount: number;
  affectedOpenSessions: Array<{
    eventId: string;
    title: string;
    startsAt: string;
    rsvpCloseAt: string;
    adhocFee: number;
    activeGuestCount: number;
  }>;
  retroChargedSessions: Array<{
    eventId: string;
    title: string;
    startsAt: string;
    adhocFee: number;
  }>;
  totalRetroChargeSek: number;
  accessLostOnRevoke: boolean;
}

/**
 * Locks `series` -> `pass` -> `member` (deadlock-free order matching `issuePass`, balance
 * waivers, and receipts), verifies the pass is active and unpaid, and computes the un-waived
 * reversal amount.
 */
async function lockRevocablePass(
  tx: Tx,
  clock: Clock,
  input: { seriesId: string; passId: string },
) {
  const [s] = await tx.select().from(series).where(eq(series.id, input.seriesId)).for("update");
  const [p] = await tx.select().from(pass).where(eq(pass.id, input.passId)).for("no key update");
  if (!p || !s) return fail(404, "pass_not_found");
  if (p.status === "revoked") return fail(409, "pass_already_revoked");
  await tx
    .select({ id: member.id })
    .from(member)
    .where(eq(member.id, p.memberId))
    .for("no key update");

  const ledger = createLedgerService({ db: tx, clock });
  const itemized = await ledger.itemize(p.memberId);
  const chargeItem = itemized.items.find(
    (i) => i.entry.passId === p.id && i.entry.kind === "charge" && i.entry.reason === "pass",
  );
  if (!chargeItem || chargeItem.outstandingSek <= 0) {
    return fail(409, "pass_already_paid");
  }

  // F-I2-001 (#198): the reversal returns only the part of the charge that was not
  // already forgiven by a waiver. Waived debt stays forgiven — reversing it too
  // would hand the member spendable credit no payment ever backed. Payments, by
  // contrast, are reversed and become credit that the retro charges (Option A)
  // then offset, per the 2026-12-03 revoke decision.
  const rows = itemized.items.map((i) => i.entry);
  const waiverCover = waiverCoverSek(rows, chargeItem.entry.id);
  const reverseAmountSek = chargeItem.entry.amountSek - waiverCover;

  return ok({ s, p, ledger, chargeItem, waiverCover, reverseAmountSek });
}

/**
 * Confirmed or late-cancelled (v2, or unrefilled legacy) tier-1 sessions on already-closed/completed
 * events strictly covered by `p` (`purchasedAt < rsvpCloseAt`) that do not already carry an
 * unreversed charge (Ashok decision 2026-12-28).
 */
async function listRetroChargeableSessions(tx: Tx, p: PassRow) {
  const candidates = await tx
    .select({
      rsvpId: rsvp.id,
      eventId: rsvp.eventId,
      title: event.title,
      startsAt: event.startsAt,
      adhocFee: event.adhocFee,
    })
    .from(rsvp)
    .innerJoin(event, eq(event.id, rsvp.eventId))
    .where(
      and(
        eq(rsvp.memberId, p.memberId),
        eq(rsvp.tier, 1),
        or(
          eq(rsvp.status, "confirmed"),
          and(
            eq(rsvp.status, "late_cancelled"),
            or(eq(event.bookingPolicy, "v2"), eq(rsvp.refilled, false)),
          ),
        ),
        eq(event.seriesId, p.seriesId),
        eq(event.kind, "series"),
        inArray(event.status, ["closed", "completed"]),
        gt(event.rsvpCloseAt, p.purchasedAt),
      ),
    )
    .orderBy(asc(event.startsAt), asc(event.id));

  const chargeable: typeof candidates = [];
  for (const row of candidates) {
    if (row.adhocFee <= 0) continue;
    if (await findUnreversedCharge(tx, row.eventId, p.memberId, null)) continue;
    chargeable.push(row);
  }
  return chargeable;
}

/**
 * Computes revocation consequences after closing any overdue unclosed events in the pass's
 * series first (under `series` -> `pass` -> `event` lock order).
 */
export async function previewPassRevocation(
  db: Db,
  clock: Clock,
  input: { passId: string },
): Promise<ServiceOut<PassRevokePreviewView>> {
  const now = clock.now();
  const [peek] = await db
    .select({ seriesId: pass.seriesId })
    .from(pass)
    .where(eq(pass.id, input.passId));
  if (!peek) return fail(404, "pass_not_found");

  return db.transaction(async (tx) => {
    const locked = await lockRevocablePass(tx, clock, {
      seriesId: peek.seriesId,
      passId: input.passId,
    });
    if (!locked.ok) return locked;
    const { s, p, chargeItem, waiverCover, reverseAmountSek } = locked.value;

    const overdueClosedCount = await closeOverdueSeriesEvents(tx, clock, p.seriesId, now);

    const openEvents = await tx
      .select()
      .from(event)
      .where(
        and(
          eq(event.seriesId, p.seriesId),
          eq(event.kind, "series"),
          eq(event.status, "scheduled"),
          gt(event.rsvpCloseAt, now),
          isNull(event.closedProcessedAt),
          gt(event.endsAt, now),
        ),
      )
      .orderBy(asc(event.startsAt), asc(event.id));

    const affectedOpenSessions: PassRevokePreviewView["affectedOpenSessions"] = [];
    for (const ev of openEvents) {
      if (ev.allocationMode !== "tiered") continue;
      const [existing] = await tx
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, p.memberId)));
      if (
        !existing ||
        existing.status === "cancelled" ||
        existing.status === "late_cancelled" ||
        existing.status === "declined"
      ) {
        continue;
      }
      if (existing.status !== "confirmed" && existing.tier !== 1) continue;
      affectedOpenSessions.push({
        eventId: ev.id,
        title: ev.title,
        startsAt: ev.startsAt.toISOString(),
        rsvpCloseAt: ev.rsvpCloseAt.toISOString(),
        adhocFee: ev.adhocFee,
        activeGuestCount: await countActiveGuests(tx, existing.id),
      });
    }

    const chargeable = await listRetroChargeableSessions(tx, p);
    const retroChargedSessions = chargeable.map((row) => ({
      eventId: row.eventId,
      title: row.title,
      startsAt: row.startsAt.toISOString(),
      adhocFee: row.adhocFee,
    }));
    const totalRetroChargeSek = chargeable.reduce((sum, row) => sum + row.adhocFee, 0);

    let accessLostOnRevoke = false;
    if (s.accessMode === "restricted") {
      const [owner] = await tx
        .select({ role: member.role, status: member.status })
        .from(member)
        .where(eq(member.id, p.memberId))
        .limit(1);
      const isAdmin = owner?.role === "admin" && owner.status === "active";
      if (!isAdmin) {
        const [captain, invite, otherPass] = await Promise.all([
          tx
            .select({ memberId: seriesCaptain.memberId })
            .from(seriesCaptain)
            .where(and(eq(seriesCaptain.seriesId, s.id), eq(seriesCaptain.memberId, p.memberId)))
            .limit(1),
          tx
            .select({ memberId: seriesInvitedMember.memberId })
            .from(seriesInvitedMember)
            .where(
              and(
                eq(seriesInvitedMember.seriesId, s.id),
                eq(seriesInvitedMember.memberId, p.memberId),
              ),
            )
            .limit(1),
          tx
            .select({ id: pass.id })
            .from(pass)
            .where(
              and(
                eq(pass.seriesId, s.id),
                eq(pass.memberId, p.memberId),
                eq(pass.status, "active"),
                ne(pass.id, p.id),
              ),
            )
            .limit(1),
        ]);
        const isActiveCaptain = owner?.status === "active" && captain.length > 0;
        accessLostOnRevoke = !isActiveCaptain && invite.length === 0 && otherPass.length === 0;
      }
    }

    return ok({
      unpaidSek: chargeItem.outstandingSek,
      reverseAmountSek,
      waiverCoverSek: waiverCover,
      overdueClosedCount,
      affectedOpenSessions,
      retroChargedSessions,
      totalRetroChargeSek,
      accessLostOnRevoke,
    });
  });
}

/**
 * Retro-charges sessions the member already used under a revoked pass (decision
 * 2026-12-03, "Option A", tightened in S14.1): only confirmed tier-1 RSVPs on
 * already-closed/completed events strictly covered by this pass (`purchasedAt < rsvpCloseAt`)
 * that do not already have an unreversed charge are billed once.
 */
async function chargeConfirmedSessions(
  tx: Tx,
  clock: Clock,
  input: { passRow: PassRow; actor: CurrentMember },
): Promise<{ chargedRsvps: number; chargedSek: number }> {
  const used = await listRetroChargeableSessions(tx, input.passRow);
  const ledger = createLedgerService({ db: tx, clock });
  let chargedRsvps = 0;
  let chargedSek = 0;
  for (const row of used) {
    const res = await ledger.charge({
      memberId: input.passRow.memberId,
      amountSek: row.adhocFee,
      reason: "adhoc",
      eventId: row.eventId,
      note: "Session used under a later-revoked pass",
      actor: input.actor,
      idempotencyKey: `revoke:${input.passRow.id}:${row.eventId}`,
    });
    await tx
      .update(rsvp)
      .set({ activeChargeEntryId: res.entryId, activeChargeReused: false })
      .where(eq(rsvp.id, row.rsvpId));
    chargedRsvps += 1;
    chargedSek += row.adhocFee;
  }
  return { chargedRsvps, chargedSek };
}

export async function revokePass(
  db: Db,
  clock: Clock,
  input: { passId: string; actor: CurrentMember; note?: string },
): Promise<
  ServiceOut<{
    pass: { id: string; status: "revoked"; revokedAt: string };
    reversalEntryId: string;
    downgradedRsvps: number;
    retroChargedRsvps: number;
    retroChargedSek: number;
  }>
> {
  const now = clock.now();
  const [peek] = await db
    .select({ seriesId: pass.seriesId })
    .from(pass)
    .where(eq(pass.id, input.passId));
  if (!peek) return fail(404, "pass_not_found");

  return db.transaction(async (tx) => {
    const locked = await lockRevocablePass(tx, clock, {
      seriesId: peek.seriesId,
      passId: input.passId,
    });
    if (!locked.ok) return locked;
    const { s, p, ledger, chargeItem, reverseAmountSek } = locked.value;

    // Close overdue unclosed events BEFORE reversing/revoking the pass so pass coverage at
    // original close time is honored and overdue events are never downgraded to `requested`.
    await closeOverdueSeriesEvents(tx, clock, p.seriesId, now);

    const note = input.note?.trim() || "Pass revoked (unpaid)";
    const reversal = await ledger.reverse({
      entryId: chargeItem.entry.id,
      ...(reverseAmountSek > 0 ? { amountSek: reverseAmountSek } : {}),
      actor: input.actor,
      reason: "revocation",
      note,
      idempotencyKey: `pass-revoke:${p.id}`,
    });
    const reversalEntryId = reversal.entryId;

    const [updated] = await tx
      .update(pass)
      .set({ status: "revoked", revokedAt: now })
      .where(eq(pass.id, p.id))
      .returning();
    if (!updated || !updated.revokedAt) throw new Error("revokePass: update returned no row");

    const { changed: downgradedRsvps, nearestCloseAt: nearestDowngradedCloseAt } =
      await transitionOpenSeriesRsvps(tx, clock, {
        seriesId: p.seriesId,
        memberId: p.memberId,
        now,
        direction: "downgrade",
      });

    // Sessions already used under the pass are charged retroactively (Option A);
    // the reversed pass charge lets any payments offset them in the balance.
    const retro = await chargeConfirmedSessions(tx, clock, {
      passRow: p,
      actor: input.actor,
    });

    const notifParts: string[] = [`Your ${s.name} pass was revoked.`];
    if (downgradedRsvps > 0) {
      const deadline = nearestDowngradedCloseAt
        ? (() => {
            const parts = localParts(nearestDowngradedCloseAt);
            return ` (nearest RSVP close: ${parts.date} ${parts.time} Stockholm time)`;
          })()
        : "";
      notifParts.push(
        `${String(downgradedRsvps)} upcoming RSVP(s) were moved to requested at the drop-in rate${deadline} — cancel before RSVP close to avoid being charged.`,
      );
    }
    if (retro.chargedRsvps > 0) {
      notifParts.push(
        `${String(retro.chargedRsvps)} closed session(s) were billed at the drop-in rate (${String(retro.chargedSek)} kr total).`,
      );
    }
    if (downgradedRsvps === 0 && retro.chargedRsvps === 0) {
      notifParts.push("No upcoming or closed sessions were affected.");
    }

    await createNotifyPort({ db: tx, clock }).notify({
      memberId: p.memberId,
      category: "payment_status",
      title: "Pass revoked",
      body: notifParts.join(" "),
      link: "/money/passes",
      idempotencyKey: `pass-revoke:${p.id}`,
    });

    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: "pass.revoke",
        entity: "pass",
        entityId: p.id,
        before: { status: p.status, memberId: p.memberId, seriesId: p.seriesId },
        after: {
          status: "revoked",
          revokedAt: now,
          reversalEntryId,
          downgradedRsvps,
          retroChargedRsvps: retro.chargedRsvps,
          retroChargedSek: retro.chargedSek,
        },
      },
      crypto.randomUUID(),
    );

    return ok({
      pass: { id: updated.id, status: "revoked", revokedAt: updated.revokedAt.toISOString() },
      reversalEntryId,
      downgradedRsvps,
      retroChargedRsvps: retro.chargedRsvps,
      retroChargedSek: retro.chargedSek,
    });
  });
}
