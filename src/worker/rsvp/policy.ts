import { and, asc, countDistinct, eq, gt, inArray, ne, notInArray } from "drizzle-orm";

import { event, guest, ledgerEntry, member, pass, rsvp } from "../../../db/schema";
import type { BookingPolicy } from "../../../db/schema";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import type { EventRow } from "../events/model";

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
  readonly activePassHoldersBySeries: ReadonlyMap<string, number>;
  readonly protected: EventRow[];
  readonly eligibleForV2: EventRow[];
}

function legacyPaidEventsFilter() {
  return and(
    ne(event.kind, "member_oneoff"),
    gt(event.adhocFee, 0),
    eq(event.bookingPolicy, "legacy"),
    notInArray(event.status, ["cancelled", "completed"]),
  );
}

async function classifyRows(db: Db | Tx, rows: EventRow[], now: Date) {
  if (rows.length === 0) return { protected: [] as EventRow[], eligibleForV2: [] as EventRow[] };
  const ids = rows.map((row) => row.id);
  const [rsvpHits, guestHits, ledgerHits] = await Promise.all([
    db.selectDistinct({ eventId: rsvp.eventId }).from(rsvp).where(inArray(rsvp.eventId, ids)),
    db.selectDistinct({ eventId: guest.eventId }).from(guest).where(inArray(guest.eventId, ids)),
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
    if (row.startsAt <= now || protectedSet.has(row.id)) {
      protectedRows.push(row);
    } else {
      eligibleForV2.push(row);
    }
  }
  return { protected: protectedRows, eligibleForV2 };
}

/** Classifies non-cancelled, non-completed legacy paid club events into protected vs eligibleForV2. */
export async function inventoryPaidEvents(db: Db | Tx, clock: Clock): Promise<PaidEventInventory> {
  const now = clock.now();
  const rows = await db.select().from(event).where(legacyPaidEventsFilter()).orderBy(asc(event.id));
  const seriesIds = [
    ...new Set(rows.flatMap((row) => (row.seriesId === null ? [] : [row.seriesId]))),
  ];
  const [classified, passHolders] = await Promise.all([
    classifyRows(db, rows, now),
    seriesIds.length === 0
      ? []
      : db
          .select({ seriesId: pass.seriesId, holders: countDistinct(pass.memberId) })
          .from(pass)
          .innerJoin(member, eq(member.id, pass.memberId))
          .where(
            and(
              inArray(pass.seriesId, seriesIds),
              eq(pass.status, "active"),
              eq(member.status, "active"),
            ),
          )
          .groupBy(pass.seriesId),
  ]);
  return {
    asOf: now.toISOString(),
    activePassHoldersBySeries: new Map(passHolders.map((row) => [row.seriesId, row.holders])),
    ...classified,
  };
}

/**
 * Locks target legacy paid club events in ascending ID order (booking-write fence), promotes
 * eligible events to `v2`, leaves protected events at `legacy`, and audits when promotions occur.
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
      .where(legacyPaidEventsFilter())
      .orderBy(asc(event.id))
      .for("update");
    const classified = await classifyRows(tx, locked, clock.now());
    const promotedIds = classified.eligibleForV2.map((row) => row.id);
    const protectedIds = classified.protected.map((row) => row.id);

    if (promotedIds.length > 0) {
      await tx
        .update(event)
        .set({ bookingPolicy: "v2" })
        .where(and(inArray(event.id, promotedIds), eq(event.bookingPolicy, "legacy")));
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
    }

    return { promotedIds, protectedIds };
  });
}
