import type { RsvpStatus } from "../../domain/rsvp-status";
import { and, asc, eq, inArray, ne } from "drizzle-orm";

import { event, guest, member, rsvp, series } from "../../../db/schema";
import { fillFromWaitlist, type Candidate } from "../../domain/allocation";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import type { PrepaidPort } from "../core/ports";
import { canMemberAccessEvent } from "../events/audience";
import { rsvpTier } from "../events/oneoff-rules";
import { lockMatchingDeactivation } from "../members/deactivation";
import { ACTIVE_STATUSES } from "./roster";

export type EventRow = typeof event.$inferSelect;
export type RsvpRow = typeof rsvp.$inferSelect;
export type GuestRow = typeof guest.$inferSelect;
export type { RsvpStatus } from "../../domain/rsvp-status";

export const MAX_GUEST_NAME = 60;
/** PLAN A4: guests have a display name only. A blank name is shown as "Guest". */
export const DEFAULT_GUEST_NAME = "Guest";

/** `{ guests?: string[] }`, nothing else. Blank names become "Guest" (A4). Null when malformed. */
export function parseGuests(body: unknown): string[] | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.some((k) => k !== "guests")) return null;
  const raw = (body as { guests?: unknown }).guests;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const name = item.trim();
    if (name.length > MAX_GUEST_NAME) return null;
    names.push(name === "" ? DEFAULT_GUEST_NAME : name);
  }
  return names;
}

export interface RsvpView {
  id: string;
  status: RsvpStatus;
  tier: number;
  offerId?: string | null;
  firstLateCancelledAt?: string | null;
  guests: Array<{ id: string; name: string; status: RsvpStatus; offerId?: string | null }>;
}

export type RsvpResult =
  | { ok: true; rsvp: RsvpView | null }
  | {
      ok: false;
      error: "not_found" | "not_eligible" | "rsvp_closed" | "guest_limit";
      max?: number;
    };

/** Pre-close RSVPs are taken only while the event is scheduled, the window is open and it has not started. */
export function isRsvpOpen(e: EventRow, now: Date): boolean {
  return e.status === "scheduled" && e.rsvpCloseAt > now && e.startsAt > now;
}

const ACTIVE_STATUS_SET = new Set<string>(ACTIVE_STATUSES);

const isActive = (status: RsvpStatus): status is (typeof ACTIVE_STATUSES)[number] =>
  ACTIVE_STATUS_SET.has(status);

export function toRsvpView(
  row: RsvpRow,
  guests: readonly GuestRow[],
  options?: { hideExpiredOffers?: boolean },
): RsvpView {
  const hide = options?.hideExpiredOffers === true;
  return {
    id: row.id,
    status: row.status,
    tier: row.tier,
    ...(row.offerId ? { offerId: hide ? null : row.offerId } : {}),
    ...(row.firstLateCancelledAt
      ? { firstLateCancelledAt: row.firstLateCancelledAt.toISOString() }
      : {}),
    guests: isActive(row.status)
      ? guests
          .filter((g) => isActive(g.status))
          .map((g) => ({
            id: g.id,
            name: g.name,
            status: g.status,
            ...(g.offerId ? { offerId: hide ? null : g.offerId } : {}),
          }))
      : [],
  };
}

const toView = toRsvpView;

async function lockEvent(tx: Tx, eventId: string): Promise<EventRow | undefined> {
  const [row] = await tx.select().from(event).where(eq(event.id, eventId)).for("no key update");
  return row;
}

// Pass issuance, revocation, and captain changes lock the series for update. Share that
// lock before the event lock so coverage and captaincy stay consistent. The event lock
// still allows a ledger entry to reference the event through its foreign key.
export async function lockBookingEvent(tx: Tx, eventId: string) {
  await tx
    .select({ id: series.id })
    .from(series)
    .innerJoin(event, eq(event.seriesId, series.id))
    .where(eq(event.id, eventId))
    .for("share", { of: series });
  return lockEvent(tx, eventId);
}

async function findRsvp(db: Db | Tx, eventId: string, memberId: string) {
  const [row] = await db
    .select()
    .from(rsvp)
    .where(and(eq(rsvp.eventId, eventId), eq(rsvp.memberId, memberId)));
  return row;
}

async function guestsOf(db: Db | Tx, rsvpId: string): Promise<GuestRow[]> {
  return db
    .select()
    .from(guest)
    .where(eq(guest.rsvpId, rsvpId))
    .orderBy(asc(guest.requestedAt), asc(guest.id));
}

export async function getRsvp(
  db: Db,
  eventId: string,
  memberId: string,
  options?: { hideExpiredOffers?: boolean },
) {
  const [e] = await db.select({ id: event.id }).from(event).where(eq(event.id, eventId));
  if (!e) return { ok: false as const, error: "not_found" as const };
  const row = await findRsvp(db, eventId, memberId);
  return {
    ok: true as const,
    rsvp: row ? toView(row, await guestsOf(db, row.id), options) : null,
  };
}

interface ChangeEvent {
  row: RsvpRow;
  previousStatus: RsvpStatus | null;
  guests: number;
  reason: "rsvp" | "cancel" | "decline" | "promoted" | "member_exit";
}

async function emit(tx: Tx, clock: Clock, change: ChangeEvent): Promise<void> {
  await publishEvent(tx, clock, {
    id: `evo_${crypto.randomUUID()}`,
    type: "rsvp_changed",
    payload: {
      eventId: change.row.eventId,
      memberId: change.row.memberId,
      rsvpId: change.row.id,
      status: change.row.status,
      previousStatus: change.previousStatus,
      tier: change.row.tier,
      guests: change.guests,
      reason: change.reason,
    },
  });
}

/**
 * Instant mode (PLAN §6.1, §6.8): fills free seats from the waitlist, first-come, through the
 * S4.1 engine. Confirmed people are never moved. Returns members whose own status changed,
 * other than `exceptRsvpId` (the caller reports that one itself).
 */
export async function fillInstant(tx: Tx, clock: Clock, e: EventRow, exceptRsvpId?: string) {
  const members = await tx
    .select()
    .from(rsvp)
    .where(and(eq(rsvp.eventId, e.id), inArray(rsvp.status, ["confirmed", "waitlisted"])));
  const guests = await tx
    .select()
    .from(guest)
    .where(and(eq(guest.eventId, e.id), inArray(guest.status, ["confirmed", "waitlisted"])));

  const toCandidate = (status: string) => (status === "confirmed" ? "confirmed" : "waitlist");
  const roster = {
    capacity: e.capacity,
    confirmed: [] as Candidate[],
    waitlist: [] as Candidate[],
  };
  for (const m of members) {
    roster[toCandidate(m.status)].push({
      kind: "member",
      id: m.id,
      tier: m.tier === 1 ? 1 : 2,
      requestedAt: m.requestedAt.getTime(),
    });
  }
  for (const g of guests) {
    if (g.status !== "confirmed" && g.rsvpId === null) continue;
    roster[toCandidate(g.status)].push({
      kind: "guest",
      id: g.id,
      hostId: g.rsvpId,
      tier: 3,
      requestedAt: g.requestedAt.getTime(),
    });
  }

  const { promoted } = fillFromWaitlist("instant", roster);
  const now = clock.now();
  const promotedMembers = promoted.filter((p) => p.kind === "member").map((p) => p.id);
  const promotedGuests = promoted.filter((p) => p.kind === "guest").map((p) => p.id);
  if (promotedGuests.length > 0) {
    await tx.update(guest).set({ status: "confirmed" }).where(inArray(guest.id, promotedGuests));
  }
  if (promotedMembers.length === 0) return;
  const updated = await tx
    .update(rsvp)
    .set({ status: "confirmed", confirmedAt: now })
    .where(inArray(rsvp.id, promotedMembers))
    .returning();
  for (const row of updated) {
    if (row.id === exceptRsvpId) continue;
    const count = (await guestsOf(tx, row.id)).filter((g) => isActive(g.status)).length;
    await emit(tx, clock, { row, previousStatus: "waitlisted", guests: count, reason: "promoted" });
  }
}

export interface PutRsvpInput {
  eventId: string;
  memberId: string;
  /** Guest names in display order; length is the guest count. */
  guests: string[];
}

/**
 * PUT /events/:id/rsvp before close (PLAN §6.1). One row per member per event: a repeat PUT
 * updates it, a PUT after a cancel reopens it with a new request time. The event row lock
 * serialises every RSVP write for the event, so capacity and "one RSVP per member" hold
 * under concurrent requests (there is no unique index on (event_id, member_id)).
 */
export async function putRsvp(
  db: Db,
  clock: Clock,
  prepaid: PrepaidPort,
  input: PutRsvpInput,
): Promise<RsvpResult> {
  const now = clock.now();

  return db.transaction(async (tx) => {
    const e = await lockEvent(tx, input.eventId);
    if (!e) return { ok: false, error: "not_found" } as const;
    if (!(await canMemberAccessEvent(tx, input.memberId, e))) {
      return { ok: false, error: "not_eligible" } as const;
    }
    if (!isRsvpOpen(e, now)) return { ok: false, error: "rsvp_closed" } as const;
    if (input.guests.length > e.maxGuestsPerMember) {
      return { ok: false, error: "guest_limit", max: e.maxGuestsPerMember } as const;
    }

    // Tier 1 only exists on series events (admin one-offs have none, member one-offs are instant).
    // Evaluated inside the transaction after locking the event row so pass issuance/revocation serializes cleanly.
    const isPrepaid =
      e.kind === "series"
        ? await prepaid.isPrepaid({ memberId: input.memberId, eventId: e.id, tx })
        : false;
    const tier = rsvpTier(e, isPrepaid);

    const instant = e.allocationMode === "instant";
    const existing = await findRsvp(tx, e.id, input.memberId);
    const reopening = !existing || !isActive(existing.status);
    const previousStatus = existing?.status ?? null;
    const before = existing ? toView(existing, await guestsOf(tx, existing.id)) : null;

    // Instant mode places people with the engine below; new entries start on the waitlist.
    const tieredStatus: RsvpStatus = tier === 1 ? "confirmed" : "requested";
    let row: RsvpRow;
    if (!existing) {
      const [created] = await tx
        .insert(rsvp)
        .values({
          id: `rsv_${crypto.randomUUID()}`,
          eventId: e.id,
          memberId: input.memberId,
          status: instant ? "waitlisted" : tieredStatus,
          tier,
          requestedAt: now,
          confirmedAt: !instant && tier === 1 ? now : null,
        })
        .returning();
      if (!created) throw new Error("putRsvp: insert returned no row");
      row = created;
    } else {
      const status: RsvpStatus = instant
        ? reopening
          ? "waitlisted"
          : existing.status
        : // Tiered: a member's status follows their tier (a pass bought later upgrades it, §6.5).
          tieredStatus;
      const [updated] = await tx
        .update(rsvp)
        .set({
          status,
          tier,
          ...(reopening ? { requestedAt: now, cancelledAt: null, confirmedAt: null } : {}),
          ...(status === "confirmed" && existing.status !== "confirmed"
            ? { confirmedAt: now }
            : {}),
          ...(!instant && status !== "confirmed" ? { confirmedAt: null } : {}),
        })
        .where(eq(rsvp.id, existing.id))
        .returning();
      if (!updated) throw new Error("putRsvp: update returned no row");
      row = updated;
    }

    // Guests: keep the earliest active ones (renamed in order), cancel extras, add the rest.
    const active = reopening ? [] : (await guestsOf(tx, row.id)).filter((g) => isActive(g.status));
    for (const [i, g] of active.entries()) {
      const name = input.guests[i];
      if (name === undefined) {
        await tx.update(guest).set({ status: "cancelled" }).where(eq(guest.id, g.id));
      } else if (name !== g.name) {
        await tx.update(guest).set({ name }).where(eq(guest.id, g.id));
      }
    }
    const newGuestStatus: RsvpStatus = instant ? "waitlisted" : "requested";
    const added = input.guests.slice(active.length);
    if (added.length > 0) {
      await tx.insert(guest).values(
        // Guests added together share requested_at; the padded index keeps (requested_at, id)
        // in the order the member entered them, so later renames and trims hit the right guest.
        added.map((name, i) => ({
          id: `gst_${String(active.length + i).padStart(2, "0")}_${crypto.randomUUID()}`,
          rsvpId: row.id,
          eventId: e.id,
          hostMemberId: input.memberId,
          name,
          status: newGuestStatus,
          tier: 3,
          requestedAt: now,
        })),
      );
    }

    if (instant) {
      await fillInstant(tx, clock, e, row.id);
      row = (await findRsvp(tx, e.id, input.memberId)) ?? row;
    }

    const after = toView(row, await guestsOf(tx, row.id));
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await emit(tx, clock, { row, previousStatus, guests: after.guests.length, reason: "rsvp" });
    }
    return { ok: true, rsvp: after } as const;
  });
}

/** Cancels one RSVP and its guests inside a transaction that already holds the event lock. No ledger writes (§6.4). */
export async function cancelLocked(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  row: RsvpRow,
  reason: "cancel" | "member_exit",
): Promise<RsvpRow> {
  const [cancelled] = await tx
    .update(rsvp)
    .set({ status: "cancelled", cancelledAt: clock.now() })
    .where(eq(rsvp.id, row.id))
    .returning();
  if (!cancelled) throw new Error("cancelRsvp: update returned no row");
  await tx
    .update(guest)
    .set({ status: "cancelled" })
    .where(and(eq(guest.rsvpId, row.id), ne(guest.status, "cancelled")));
  if (e.allocationMode === "instant") await fillInstant(tx, clock, e);
  await emit(tx, clock, { row: cancelled, previousStatus: row.status, guests: 0, reason });
  return cancelled;
}

/** DELETE /events/:id/rsvp before close: CANCELLED, no fee (PLAN §6.1). Already cancelled is a no-op. */
export async function cancelRsvp(
  db: Db,
  clock: Clock,
  input: { eventId: string; memberId: string },
): Promise<RsvpResult> {
  return db.transaction(async (tx) => {
    const e = await lockEvent(tx, input.eventId);
    if (!e) return { ok: false, error: "not_found" } as const;
    if (!(await canMemberAccessEvent(tx, input.memberId, e))) {
      return { ok: false, error: "not_eligible" } as const;
    }
    if (!isRsvpOpen(e, clock.now())) return { ok: false, error: "rsvp_closed" } as const;
    const row = await findRsvp(tx, e.id, input.memberId);
    if (!row) return { ok: false, error: "not_found" } as const;
    const result = isActive(row.status) ? await cancelLocked(tx, clock, e, row, "cancel") : row;
    return { ok: true, rsvp: toView(result, []) } as const;
  });
}

/**
 * POST /events/:id/rsvp/decline before close: marks the member as explicitly not going (`declined`),
 * suppressing `event_unrsvped` reminders. If they previously had an active RSVP, cancels any guests
 * and promotes from the waitlist in instant mode. Already declined is a no-op.
 */
export async function declineRsvp(
  db: Db,
  clock: Clock,
  input: { eventId: string; memberId: string },
): Promise<RsvpResult> {
  const now = clock.now();
  return db.transaction(async (tx) => {
    const e = await lockEvent(tx, input.eventId);
    if (!e) return { ok: false, error: "not_found" } as const;
    if (!(await canMemberAccessEvent(tx, input.memberId, e))) {
      return { ok: false, error: "not_eligible" } as const;
    }
    if (!isRsvpOpen(e, now)) return { ok: false, error: "rsvp_closed" } as const;

    const existing = await findRsvp(tx, e.id, input.memberId);
    if (!existing) {
      const [created] = await tx
        .insert(rsvp)
        .values({
          id: `rsv_${crypto.randomUUID()}`,
          eventId: e.id,
          memberId: input.memberId,
          status: "declined",
          tier: rsvpTier(e, false),
          requestedAt: now,
          confirmedAt: null,
          cancelledAt: null,
        })
        .returning();
      if (!created) throw new Error("declineRsvp: insert returned no row");
      await emit(tx, clock, { row: created, previousStatus: null, guests: 0, reason: "decline" });
      return { ok: true, rsvp: toView(created, []) } as const;
    }

    if (existing.status === "declined") {
      return { ok: true, rsvp: toView(existing, []) } as const;
    }

    const wasActive = isActive(existing.status);
    const [declined] = await tx
      .update(rsvp)
      .set({
        status: "declined",
        confirmedAt: null,
        cancelledAt: wasActive ? now : existing.cancelledAt,
      })
      .where(eq(rsvp.id, existing.id))
      .returning();
    if (!declined) throw new Error("declineRsvp: update returned no row");

    if (wasActive) {
      await tx
        .update(guest)
        .set({ status: "cancelled" })
        .where(and(eq(guest.rsvpId, existing.id), ne(guest.status, "cancelled")));
      if (e.allocationMode === "instant") await fillInstant(tx, clock, e);
    }
    await emit(tx, clock, {
      row: declined,
      previousStatus: existing.status,
      guests: 0,
      reason: "decline",
    });
    return { ok: true, rsvp: toView(declined, []) } as const;
  });
}

/**
 * For S2.1's `rsvp.cancel` port (member deactivation, PLAN §6.7). Cancels the member's RSVPs
 * on events whose RSVP window is still open at `at`: those are pre-close cancels, so no fee.
 * RSVPs on events that already closed are left alone: late-cancel rules belong to S4.3/S4.4a.
 * Idempotent: a cancelled RSVP is skipped, so a retry with the same key changes nothing.
 */
export async function cancelMemberRsvps(
  db: Db | Tx,
  clock: Clock,
  input: { memberId: string; at: Date; idempotencyKey: string; requireDeactivation?: true },
): Promise<void> {
  const rows = await db
    .select({ eventId: rsvp.eventId })
    .from(rsvp)
    .where(
      and(
        eq(rsvp.memberId, input.memberId),
        inArray(rsvp.status, ["requested", "confirmed", "waitlisted", "offered"]),
      ),
    );
  for (const { eventId } of rows) {
    await db.transaction(async (tx) => {
      const e = await lockBookingEvent(tx, eventId);
      if (!e || !isRsvpOpen(e, input.at)) return;
      if (
        input.requireDeactivation &&
        !(await lockMatchingDeactivation(tx, input.memberId, input.at))
      ) {
        return;
      }
      const row = await findRsvp(tx, eventId, input.memberId);
      if (row && isActive(row.status)) await cancelLocked(tx, clock, e, row, "member_exit");
    });
  }
}

export interface EventAttendeeView {
  memberId: string;
  displayName: string;
  status: (typeof ACTIVE_STATUSES)[number];
  guestCount: number;
  guests: Array<{ id?: string; status: (typeof ACTIVE_STATUSES)[number]; requestedAt: string }>;
  requestedAt: string;
}

export interface DeclinedMemberView {
  guestId?: string;
  memberId: string;
  displayName: string;
  status: "declined" | "cancelled" | "late_cancelled";
  respondedAt: string;
}

export interface IndependentGuestView {
  id?: string;
  hostMemberId: string;
  hostDisplayName: string;
  status: (typeof ACTIVE_STATUSES)[number];
  requestedAt: string;
}

export interface EventAttendeesView {
  eventId: string;
  capacity: number;
  attendees: EventAttendeeView[];
  independentGuests: IndependentGuestView[];
  declined: DeclinedMemberView[];
}

/**
 * Member-visible roster: confirmed members, then offered/requested/waitlisted in queue order,
 * plus members who declined or cancelled newest-first.
 * `late_cancelled` is exposed only to organizers (`includeGuestIds`) and the player themselves (`viewerMemberId`);
 * ordinary attendees see `declined` ("Not Going") so cancellation context stays private (S14.4 / A12).
 */
export async function getEventAttendees(
  db: Db,
  eventId: string,
  options?: { includeGuestIds?: boolean; includeLateGuests?: boolean; viewerMemberId?: string },
): Promise<EventAttendeesView | null> {
  return db.transaction(
    async (tx) => {
      const [e] = await tx
        .select({ id: event.id, capacity: event.capacity })
        .from(event)
        .where(eq(event.id, eventId));
      if (!e) return null;

      const activeStatuses = [...ACTIVE_STATUSES];
      const rsvpRows = await tx
        .select({
          rsvpId: rsvp.id,
          memberId: rsvp.memberId,
          displayName: member.displayName,
          status: rsvp.status,
          requestedAt: rsvp.requestedAt,
        })
        .from(rsvp)
        .innerJoin(member, eq(member.id, rsvp.memberId))
        .where(and(eq(rsvp.eventId, eventId), inArray(rsvp.status, activeStatuses)))
        .orderBy(asc(rsvp.requestedAt), asc(rsvp.id));

      const guestRows = await tx
        .select({
          id: guest.id,
          rsvpId: guest.rsvpId,
          hostMemberId: guest.hostMemberId,
          hostDisplayName: member.displayName,
          status: guest.status,
          requestedAt: guest.requestedAt,
        })
        .from(guest)
        .innerJoin(member, eq(member.id, guest.hostMemberId))
        .where(and(eq(guest.eventId, eventId), inArray(guest.status, activeStatuses)))
        .orderBy(asc(guest.requestedAt), asc(guest.id));

      // Match guestsOf order so guest numbers agree with the host's form.
      // Keep names private; include guest IDs only for organizers who can manage the event.
      const includeGuestIds = options?.includeGuestIds === true;
      const guestsByRsvp = new Map<string, EventAttendeeView["guests"]>();
      const independentGuests: IndependentGuestView[] = [];
      for (const g of guestRows) {
        if (!isActive(g.status)) continue;
        if (g.rsvpId === null) {
          independentGuests.push({
            ...(includeGuestIds ? { id: g.id } : {}),
            hostMemberId: g.hostMemberId,
            hostDisplayName: g.hostDisplayName,
            status: g.status,
            requestedAt: g.requestedAt.toISOString(),
          });
          continue;
        }
        const guests = guestsByRsvp.get(g.rsvpId) ?? [];
        guests.push({
          ...(includeGuestIds ? { id: g.id } : {}),
          status: g.status,
          requestedAt: g.requestedAt.toISOString(),
        });
        guestsByRsvp.set(g.rsvpId, guests);
      }

      const confirmed: EventAttendeeView[] = [];
      const offered: EventAttendeeView[] = [];
      const requested: EventAttendeeView[] = [];
      const waitlisted: EventAttendeeView[] = [];
      for (const row of rsvpRows) {
        const { status } = row;
        if (!isActive(status)) continue;
        const guests = guestsByRsvp.get(row.rsvpId) ?? [];
        const entry: EventAttendeeView = {
          memberId: row.memberId,
          displayName: row.displayName,
          status,
          guestCount: guests.length,
          guests,
          requestedAt: row.requestedAt.toISOString(),
        };
        if (status === "confirmed") confirmed.push(entry);
        else if (status === "offered") offered.push(entry);
        else if (status === "requested") requested.push(entry);
        else waitlisted.push(entry);
      }

      const notGoingRows = await tx
        .select({
          memberId: rsvp.memberId,
          displayName: member.displayName,
          status: rsvp.status,
          requestedAt: rsvp.requestedAt,
          cancelledAt: rsvp.cancelledAt,
        })
        .from(rsvp)
        .innerJoin(member, eq(member.id, rsvp.memberId))
        .where(
          and(
            eq(rsvp.eventId, eventId),
            inArray(rsvp.status, ["declined", "cancelled", "late_cancelled"]),
          ),
        );

      const lateGuests =
        options?.includeLateGuests === true
          ? await tx
              .select({
                guestId: guest.id,
                memberId: guest.hostMemberId,
                payer: member.displayName,
                cancelledAt: guest.cancelledAt,
                requestedAt: guest.requestedAt,
              })
              .from(guest)
              .innerJoin(member, eq(member.id, guest.hostMemberId))
              .where(and(eq(guest.eventId, eventId), eq(guest.status, "late_cancelled")))
              .orderBy(asc(guest.id))
          : [];
      const isOrganizer = options?.includeGuestIds === true;
      const declined: DeclinedMemberView[] = notGoingRows
        .map((row): DeclinedMemberView => {
          const canSeeLate = isOrganizer || row.memberId === options?.viewerMemberId;
          const status: DeclinedMemberView["status"] =
            row.status === "late_cancelled"
              ? canSeeLate
                ? "late_cancelled"
                : "declined"
              : row.status === "declined"
                ? "declined"
                : "cancelled";
          return {
            memberId: row.memberId,
            displayName: row.displayName,
            status,
            respondedAt: (row.cancelledAt ?? row.requestedAt).toISOString(),
          };
        })
        .concat(
          lateGuests.map((row): DeclinedMemberView => ({
            guestId: row.guestId,
            memberId: row.memberId,
            displayName: `Guest of ${row.payer}`,
            status: "late_cancelled",
            respondedAt: (row.cancelledAt ?? row.requestedAt).toISOString(),
          })),
        )
        .sort((a, b) => {
          const timeDiff = Date.parse(b.respondedAt) - Date.parse(a.respondedAt);
          if (timeDiff !== 0) return timeDiff;
          return a.displayName.localeCompare(b.displayName);
        });

      return {
        eventId: e.id,
        capacity: e.capacity,
        attendees: [...confirmed, ...offered, ...requested, ...waitlisted],
        independentGuests,
        declined,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
