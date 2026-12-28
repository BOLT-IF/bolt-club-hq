import type { LedgerReason } from "../../domain/ledger";
import {
  event,
  ledgerEntry,
  member,
  rsvp,
  series,
  term,
  type BookingPolicy,
} from "../../../db/schema";
import type { Db, Tx } from "../core/db/client";

let counter = 0;
const nextId = (prefix: string): string =>
  `${prefix}_${String(++counter)}_${crypto.randomUUID().slice(0, 8)}`;

export interface MemberOverrides {
  id?: string;
  role?: "member" | "admin";
  status?: "pending" | "active" | "inactive" | "erased";
  displayName?: string;
}

export async function makeMember(db: Db | Tx, overrides: MemberOverrides = {}) {
  const id = overrides.id ?? nextId("mem");
  const [row] = await db
    .insert(member)
    .values({
      id,
      clerkUserId: `clerk_${id}`,
      displayName: overrides.displayName ?? `Member ${id}`,
      role: overrides.role ?? "member",
      status: overrides.status ?? "active",
      paymentRef: `ref_${id}`,
      joinedAt: new Date("2026-01-01T00:00:00Z"),
    })
    .returning();
  if (!row) throw new Error("makeMember: insert returned no row");
  return row;
}

export interface LedgerOverrides {
  amountSek: number;
  reason?: LedgerReason;
  kind?: "charge" | "payment" | "reversal" | "adjustment";
  idempotencyKey?: string;
  eventId?: string | null;
}

export async function makeLedgerEntry(db: Db | Tx, memberId: string, overrides: LedgerOverrides) {
  const id = nextId("led");
  const [row] = await db
    .insert(ledgerEntry)
    .values({
      id,
      memberId,
      kind: overrides.kind ?? "charge",
      amountSek: overrides.amountSek,
      reason: overrides.reason ?? "manual",
      eventId: overrides.eventId ?? null,
      note: "factory",
      createdBy: memberId,
      idempotencyKey: overrides.idempotencyKey ?? `key_${id}`,
    })
    .returning();
  if (!row) throw new Error("makeLedgerEntry: insert returned no row");
  return row;
}

const DEFAULT_STARTS = new Date("2027-04-02T18:00:00Z");
const DEFAULT_ENDS = new Date("2027-04-02T19:30:00Z");
const DEFAULT_CLOSE = new Date("2027-04-01T18:00:00Z");
const DEFAULT_NOW = new Date("2027-03-10T12:00:00Z");

export interface BookingEventOverrides {
  id?: string;
  createdBy: string;
  kind?: "series" | "member_oneoff" | "admin_oneoff";
  seriesId?: string | null;
  title?: string;
  capacity?: number;
  adhocFee?: number;
  adhocFeeMode?: "per_person" | "total";
  allocationMode?: "tiered" | "instant";
  status?: "scheduled" | "closed" | "cancelled" | "completed";
  startsAt?: Date;
  endsAt?: Date;
  rsvpCloseAt?: Date;
  closedProcessedAt?: Date | null;
  bookingPolicy?: BookingPolicy;
}

async function insertBookingEvent(db: Db | Tx, overrides: BookingEventOverrides) {
  const id = overrides.id ?? nextId("evt");
  const [row] = await db
    .insert(event)
    .values({
      id,
      seriesId: overrides.seriesId ?? null,
      kind: overrides.kind ?? "admin_oneoff",
      createdBy: overrides.createdBy,
      title: overrides.title ?? `Event ${id}`,
      format: "Open",
      startsAt: overrides.startsAt ?? DEFAULT_STARTS,
      endsAt: overrides.endsAt ?? DEFAULT_ENDS,
      location: "Hall A",
      capacity: overrides.capacity ?? 8,
      adhocFee: overrides.adhocFee ?? 85,
      adhocFeeMode: overrides.adhocFeeMode ?? "per_person",
      maxGuestsPerMember: 1,
      rsvpCloseAt: overrides.rsvpCloseAt ?? DEFAULT_CLOSE,
      allocationMode: overrides.allocationMode ?? "tiered",
      status: overrides.status ?? "scheduled",
      closedProcessedAt: overrides.closedProcessedAt ?? null,
      shareSlug: `slug-${id}`,
      bookingPolicy: overrides.bookingPolicy ?? "v2",
    })
    .returning();
  if (!row) throw new Error("insertBookingEvent: insert returned no row");
  return row;
}

export async function paidTieredSeries(db: Db | Tx, overrides: BookingEventOverrides) {
  const termId = nextId("trm");
  const seriesId = overrides.seriesId ?? nextId("ser");
  const [termRow] = await db
    .insert(term)
    .values({
      id: termId,
      name: `Term ${termId}`,
      startsOn: "2027-01-01",
      endsOn: "2027-06-30",
      status: "active",
    })
    .returning();
  if (!termRow) throw new Error("paidTieredSeries: term insert returned no row");
  const [seriesRow] = await db
    .insert(series)
    .values({
      id: seriesId,
      termId,
      name: `Series ${seriesId}`,
      format: "Open",
      weekday: 5,
      startTime: "18:00",
      durationMin: 90,
      capacity: overrides.capacity ?? 8,
      passPrice: 1200,
      adhocFee: overrides.adhocFee ?? 85,
      maxGuestsDefault: 1,
      shareSlug: `slug-${seriesId}`,
      passCap: overrides.capacity ?? 8,
    })
    .returning();
  if (!seriesRow) throw new Error("paidTieredSeries: series insert returned no row");
  const eventRow = await insertBookingEvent(db, {
    ...overrides,
    kind: "series",
    seriesId,
    allocationMode: "tiered",
  });
  return { term: termRow, series: seriesRow, event: eventRow };
}

export function paidInstantOneoff(db: Db | Tx, overrides: BookingEventOverrides) {
  const kind = overrides.kind ?? "admin_oneoff";
  const adhocFee = overrides.adhocFee ?? 85;
  const adhocFeeMode = overrides.adhocFeeMode ?? "per_person";
  // Matches planOneoff: paid per-person club instant events start closed at creation time.
  const startsClosed = kind === "admin_oneoff" && adhocFee > 0 && adhocFeeMode === "per_person";
  const status = overrides.status ?? (startsClosed ? "closed" : "scheduled");
  const rsvpCloseAt = overrides.rsvpCloseAt ?? (startsClosed ? DEFAULT_NOW : DEFAULT_CLOSE);
  const closedProcessedAt =
    overrides.closedProcessedAt !== undefined
      ? overrides.closedProcessedAt
      : status === "closed"
        ? rsvpCloseAt
        : null;
  return insertBookingEvent(db, {
    ...overrides,
    kind,
    adhocFee,
    adhocFeeMode,
    allocationMode: "instant",
    status,
    rsvpCloseAt,
    closedProcessedAt,
  });
}

export function splitCostOneoff(db: Db | Tx, overrides: BookingEventOverrides) {
  return insertBookingEvent(db, {
    ...overrides,
    kind: overrides.kind ?? "admin_oneoff",
    adhocFee: overrides.adhocFee ?? 200,
    adhocFeeMode: "total",
    capacity: overrides.capacity ?? 15,
    allocationMode: "tiered",
  });
}

export async function protectedLegacyEvent(
  db: Db | Tx,
  overrides: BookingEventOverrides & { memberId: string },
) {
  const { memberId, ...eventOverrides } = overrides;
  const eventRow = await insertBookingEvent(db, {
    ...eventOverrides,
    bookingPolicy: "legacy",
  });
  const [rsvpRow] = await db
    .insert(rsvp)
    .values({
      id: nextId("rsv"),
      eventId: eventRow.id,
      memberId,
      status: "confirmed",
      tier: 2,
      requestedAt: new Date("2027-03-01T10:00:00Z"),
    })
    .returning();
  if (!rsvpRow) throw new Error("protectedLegacyEvent: rsvp insert returned no row");
  return { event: eventRow, rsvp: rsvpRow };
}
