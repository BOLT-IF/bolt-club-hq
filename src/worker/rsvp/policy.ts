import { and, asc, eq, gt, inArray, ne, notInArray } from "drizzle-orm";

import { BOOKING_POLICIES, event, guest, ledgerEntry, rsvp } from "../../../db/schema";
import type { BookingPolicy } from "../../../db/schema";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import type { EventRow } from "../events/model";

export { BOOKING_POLICIES };
export type { BookingPolicy };

export type BookingOwnerStory = "S14.1" | "S14.2" | "S14.3";

export interface BookingMutationOwnership {
  readonly path: string;
  readonly owner: BookingOwnerStory;
  readonly responsibility: string;
}

/** Every booking, cancel, promotion, refund, capacity, and pass mutation path mapped to its owning story (S14.0 DoD #1). */
export const BOOKING_MUTATION_OWNERSHIP: readonly BookingMutationOwnership[] = [
  {
    path: "PUT /api/v1/events/:id/rsvp",
    owner: "S14.2",
    responsibility: "Pre-close RSVP and guest edits",
  },
  {
    path: "DELETE /api/v1/events/:id/rsvp",
    owner: "S14.1",
    responsibility: "Pre-close free cancellation",
  },
  {
    path: "POST /api/v1/events/:id/rsvp/decline",
    owner: "S14.2",
    responsibility: "Pre-close decline",
  },
  {
    path: "PUT /api/v1/events/:id/rsvp/late",
    owner: "S14.2",
    responsibility: "Post-close direct join, waitlist join, and guest edits",
  },
  {
    path: "POST /api/v1/events/:id/rsvp/late-cancel",
    owner: "S14.1",
    responsibility: "Late cancellation, retained fee, and first-late history",
  },
  {
    path: "POST /api/v1/events/:id/claim",
    owner: "S14.2",
    responsibility: "Member and linked guest offer claims",
  },
  {
    path: "PATCH /api/v1/events/:id/capacity",
    owner: "S14.3",
    responsibility: "Capacity changes and offer reconciliation",
  },
  {
    path: "POST /api/v1/events/:id/roster/add",
    owner: "S14.3",
    responsibility: "Organizer roster addition and override",
  },
  {
    path: "POST /api/v1/events/:id/roster/remove",
    owner: "S14.3",
    responsibility: "Player cancelled, reduce headcount, and admin correction",
  },
  {
    path: "POST /api/v1/events/:id/cancel",
    owner: "S14.1",
    responsibility: "Whole-event cancellation and reversals",
  },
  {
    path: "PATCH /api/v1/events/:id/details",
    owner: "S14.1",
    responsibility: "Event edit commitment protections and material change",
  },
  {
    path: "PATCH /api/v1/series/:id/occurrences/:eventId",
    owner: "S14.1",
    responsibility: "Recurrence edit commitment protections",
  },
  {
    path: "POST /api/v1/passes",
    owner: "S14.1",
    responsibility: "Pass purchase and live coverage boundary",
  },
  { path: "POST /api/v1/admin/passes", owner: "S14.1", responsibility: "Admin pass grant" },
  {
    path: "POST /api/v1/admin/passes/:id/revoke",
    owner: "S14.1",
    responsibility: "Pass revocation, overdue close sequencing, and disclosure",
  },
  {
    path: "internal:closeDueEvents",
    owner: "S14.1",
    responsibility: "Single close allocation, split-share freeze, and initial charging",
  },
  {
    path: "internal:refill",
    owner: "S14.1",
    responsibility: "Disable replacement reversal on v2 paid confirmations",
  },
  {
    path: "internal:cancelMemberRsvps",
    owner: "S14.1",
    responsibility: "Member exit cancellation and applicable reversals",
  },
  {
    path: "internal:reconcileOffers",
    owner: "S14.2",
    responsibility: "Post-close vacancy offer reconciliation",
  },
];

export function isPaidClubEvent(e: Pick<EventRow, "kind" | "adhocFee">): boolean {
  return e.kind !== "member_oneoff" && e.adhocFee > 0;
}

/** Deterministic from the stored event column only — never inferred from dates or RSVP counts. */
export function resolveEventBookingPolicy(
  e: Pick<EventRow, "kind" | "adhocFee" | "bookingPolicy">,
): BookingPolicy {
  return isPaidClubEvent(e) && e.bookingPolicy === "v2" ? "v2" : "legacy";
}

export function defaultBookingPolicyForNewEvent(
  input: Pick<EventRow, "kind" | "adhocFee">,
  options: { bookingV2Enabled: boolean },
): BookingPolicy {
  return options.bookingV2Enabled && isPaidClubEvent(input) ? "v2" : "legacy";
}

export interface PaidEventInventory {
  readonly asOf: string;
  readonly protected: EventRow[];
  readonly eligibleForV2: EventRow[];
}

function activePaidEventsFilter() {
  return and(
    ne(event.kind, "member_oneoff"),
    gt(event.adhocFee, 0),
    notInArray(event.status, ["cancelled", "completed"]),
  );
}

async function classifyRows(db: Db | Tx, rows: EventRow[]) {
  if (rows.length === 0) return { protected: [] as EventRow[], eligibleForV2: [] as EventRow[] };
  const ids = rows.map((row) => row.id);
  const [rsvpHits, guestHits, ledgerHits] = await Promise.all([
    db.selectDistinct({ eventId: rsvp.eventId }).from(rsvp).where(inArray(rsvp.eventId, ids)),
    db
      .selectDistinct({ eventId: rsvp.eventId })
      .from(guest)
      .innerJoin(rsvp, eq(guest.rsvpId, rsvp.id))
      .where(inArray(rsvp.eventId, ids)),
    db
      .selectDistinct({ eventId: ledgerEntry.eventId })
      .from(ledgerEntry)
      .where(inArray(ledgerEntry.eventId, ids)),
  ]);
  const protectedSet = new Set<string>();
  for (const hit of rsvpHits) protectedSet.add(hit.eventId);
  for (const hit of guestHits) protectedSet.add(hit.eventId);
  for (const hit of ledgerHits) {
    if (hit.eventId !== null) protectedSet.add(hit.eventId);
  }
  const protectedRows: EventRow[] = [];
  const eligibleForV2: EventRow[] = [];
  for (const row of rows) {
    if (row.status === "closed" || protectedSet.has(row.id)) {
      protectedRows.push(row);
    } else {
      eligibleForV2.push(row);
    }
  }
  return { protected: protectedRows, eligibleForV2 };
}

/** Classifies all non-cancelled, non-completed paid club events into protected vs eligibleForV2. */
export async function inventoryPaidEvents(db: Db | Tx, clock: Clock): Promise<PaidEventInventory> {
  const rows = await db.select().from(event).where(activePaidEventsFilter()).orderBy(asc(event.id));
  const classified = await classifyRows(db, rows);
  return { asOf: clock.now().toISOString(), ...classified };
}

/**
 * Locks target paid club events in ascending ID order (booking-write fence), promotes
 * eligible legacy events to `v2`, leaves protected events at `legacy`, and writes one audit row.
 */
export async function activateBookingPolicyV2(
  db: Db,
  clock: Clock,
  input: { actorId: string },
): Promise<{ promotedIds: string[]; protectedIds: string[] }> {
  return db.transaction(async (tx) => {
    // Lock first so classification reads a fresh post-lock snapshot under READ COMMITTED.
    const locked = await tx
      .select()
      .from(event)
      .where(activePaidEventsFilter())
      .orderBy(asc(event.id))
      .for("update");
    const classified = await classifyRows(tx, locked);
    const promotedIds = classified.eligibleForV2
      .filter((row) => row.bookingPolicy === "legacy")
      .map((row) => row.id);
    const protectedIds = classified.protected
      .filter((row) => row.bookingPolicy === "legacy")
      .map((row) => row.id);

    if (promotedIds.length > 0) {
      await tx
        .update(event)
        .set({ bookingPolicy: "v2" })
        .where(and(inArray(event.id, promotedIds), eq(event.bookingPolicy, "legacy")));
    }

    await audit(
      tx,
      clock,
      {
        actorId: input.actorId,
        action: "booking_policy.activate_v2",
        entity: "club_settings",
        entityId: "1",
        after: { promotedIds, protectedIds },
      },
      `aud_${crypto.randomUUID()}`,
    );

    return { promotedIds, protectedIds };
  });
}
