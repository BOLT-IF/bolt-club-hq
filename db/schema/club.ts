import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  jsonb,
  unique,
  uniqueIndex,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import { RSVP_STATUSES } from "../../src/domain/rsvp-status";
import { member } from "./identity";
import { ledgerEntry } from "./money";

export const termStatus = pgEnum("term_status", ["draft", "open_for_passes", "active", "closed"]);
export const termSeason = pgEnum("term_season", ["fall", "spring"]);
export const seriesFormat = pgEnum("series_format", [
  "Men's Doubles",
  "Mixed Doubles",
  "Women's Doubles",
  "Singles",
  "Training",
  "Open",
]);

export const clubSettings = pgTable("club_settings", {
  /** Singleton row: id is always 1. */
  id: integer("id").primaryKey().default(1),
  clubName: text("club_name").notNull(),
  bankDetails: text("bank_details"),
  paymentInstructions: text("payment_instructions"),
  quietHours: jsonb("quiet_hours"),
  autoPromoteCutoffMin: integer("auto_promote_cutoff_min").notNull().default(180),
  clubFeeFallSek: integer("club_fee_fall_sek").notNull().default(160),
  clubFeeSpringSek: integer("club_fee_spring_sek").notNull().default(85),
  defaults: jsonb("defaults"),
  accountingAccountCodes: jsonb("accounting_account_codes"),
  rosterAppUrl: text("roster_app_url"),
  // Receipt recipient ("Betalningsmottagare"), S12 / RECEIPTS-PLAN-v4 §3. Seeded with the
  // values KvittoMaker hardcoded; snapshotted onto each receipt at issue.
  receiptOrgName: text("receipt_org_name").notNull().default("BOLT Idrottsförening"),
  receiptOrgNr: text("receipt_org_nr").notNull().default("802552-8749"),
  receiptAddressLine1: text("receipt_address_line1").notNull().default("Krögers Promenad 1"),
  receiptAddressLine2: text("receipt_address_line2").notNull().default("Sollentuna 191 37"),
  receiptEmail: text("receipt_email").notNull().default("styrelsen.boltif@gmail.com"),
  receiptReference: text("receipt_reference").notNull().default("Ashok Bommisetti"),
});

export const term = pgTable("term", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  startsOn: date("starts_on").notNull(),
  endsOn: date("ends_on").notNull(),
  season: termSeason("season"),
  clubYear: integer("club_year"),
  status: termStatus("status").notNull().default("draft"),
  clonedFromTermId: text("cloned_from_term_id"),
});

export const SERIES_ACCESS_MODES = ["open", "restricted"] as const;
export type SeriesAccessMode = (typeof SERIES_ACCESS_MODES)[number];

export const series = pgTable(
  "series",
  {
    id: text("id").primaryKey(),
    termId: text("term_id")
      .notNull()
      .references(() => term.id),
    name: text("name").notNull(),
    format: seriesFormat("format").notNull(),
    level: text("level"),
    weekday: integer("weekday").notNull(),
    startTime: text("start_time").notNull(),
    durationMin: integer("duration_min").notNull(),
    location: text("location"),
    capacity: integer("capacity").notNull(),
    passPrice: integer("pass_price").notNull(),
    discountedPassPrice: integer("discounted_pass_price"),
    adhocFee: integer("adhoc_fee").notNull(),
    maxGuestsDefault: integer("max_guests_default").notNull().default(0),
    rsvpCloseOffsetMin: integer("rsvp_close_offset_min").notNull().default(1440),
    autoPromoteCutoffMin: integer("auto_promote_cutoff_min"),
    shareSlug: text("share_slug").notNull().unique(),
    skipDates: date("skip_dates").array().notNull().default([]),
    skipDatesLocked: boolean("skip_dates_locked").notNull().default(false),
    passCap: integer("pass_cap").notNull(),
    accessMode: text("access_mode").$type<SeriesAccessMode>().notNull().default("open"),
  },
  (t) => [check("series_access_mode_check", sql`${t.accessMode} in ('open', 'restricted')`)],
);

export const seriesCaptain = pgTable(
  "series_captain",
  {
    seriesId: text("series_id")
      .notNull()
      .references(() => series.id),
    memberId: text("member_id")
      .notNull()
      .references(() => member.id),
  },
  (t) => [primaryKey({ columns: [t.seriesId, t.memberId] })],
);

export const seriesDiscountEligible = pgTable(
  "series_discount_eligible",
  {
    seriesId: text("series_id")
      .notNull()
      .references(() => series.id),
    memberId: text("member_id")
      .notNull()
      .references(() => member.id),
  },
  (t) => [primaryKey({ columns: [t.seriesId, t.memberId] })],
);

export const seriesInvitedMember = pgTable(
  "series_invited_member",
  {
    seriesId: text("series_id").notNull(),
    memberId: text("member_id").notNull(),
    invitedBy: text("invited_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "series_invited_member_series_id_fkey",
      columns: [t.seriesId],
      foreignColumns: [series.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "series_invited_member_member_id_fkey",
      columns: [t.memberId],
      foreignColumns: [member.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "series_invited_member_invited_by_fkey",
      columns: [t.invitedBy],
      foreignColumns: [member.id],
    }).onDelete("set null"),
    primaryKey({ columns: [t.seriesId, t.memberId] }),
    index("series_invited_member_member_idx").on(t.memberId),
  ],
);

export const eventKind = pgEnum("event_kind", ["series", "member_oneoff", "admin_oneoff"]);
export const eventStatus = pgEnum("event_status", [
  "scheduled",
  "closed",
  "cancelled",
  "completed",
]);
export const allocationMode = pgEnum("allocation_mode", ["tiered", "instant"]);
export const ADHOC_FEE_MODES = ["per_person", "total"] as const;
export type AdhocFeeMode = (typeof ADHOC_FEE_MODES)[number];
export const BOOKING_POLICIES = ["legacy", "v2"] as const;
export type BookingPolicy = (typeof BOOKING_POLICIES)[number];

export const event = pgTable(
  "event",
  {
    id: text("id").primaryKey(),
    seriesId: text("series_id").references(() => series.id),
    kind: eventKind("kind").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => member.id),
    title: text("title").notNull(),
    format: seriesFormat("format").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    location: text("location"),
    capacity: integer("capacity").notNull(),
    adhocFee: integer("adhoc_fee").notNull(),
    adhocFeeMode: text("adhoc_fee_mode").$type<AdhocFeeMode>().notNull().default("per_person"),
    settledShareSek: integer("settled_share_sek"),
    maxGuestsPerMember: integer("max_guests_per_member").notNull().default(0),
    rsvpCloseAt: timestamp("rsvp_close_at", { withTimezone: true }).notNull(),
    allocationMode: allocationMode("allocation_mode").notNull(),
    audienceKind: text("audience_kind").notNull().default("all"),
    audienceSeriesId: text("audience_series_id").references(() => series.id),
    status: eventStatus("status").notNull().default("scheduled"),
    shareSlug: text("share_slug").notNull().unique(),
    closedProcessedAt: timestamp("closed_processed_at", { withTimezone: true }),
    materialChangeAt: timestamp("material_change_at", { withTimezone: true }),
    bookingPolicy: text("booking_policy").$type<BookingPolicy>().notNull().default("legacy"),
  },
  (t) => [
    check("event_adhoc_fee_mode_check", sql`${t.adhocFeeMode} in ('per_person', 'total')`),
    check("event_booking_policy_check", sql`${t.bookingPolicy} in ('legacy', 'v2')`),
  ],
);

export const eventEligibleMember = pgTable(
  "event_eligible_member",
  {
    eventId: text("event_id")
      .notNull()
      .references(() => event.id),
    memberId: text("member_id")
      .notNull()
      .references(() => member.id),
  },
  (t) => [primaryKey({ columns: [t.eventId, t.memberId] })],
);

export const passStatus = pgEnum("pass_status", ["active", "revoked"]);

export const pass = pgTable("pass", {
  id: text("id").primaryKey(),
  memberId: text("member_id")
    .notNull()
    .references(() => member.id),
  seriesId: text("series_id")
    .notNull()
    .references(() => series.id),
  priceCharged: integer("price_charged").notNull(),
  eventsCovered: integer("events_covered").notNull(),
  status: passStatus("status").notNull().default("active"),
  purchasedAt: timestamp("purchased_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  grantedBy: text("granted_by").references(() => member.id),
});

export const rsvpStatus = pgEnum("rsvp_status", RSVP_STATUSES);
export const attendance = pgEnum("attendance", ["unknown", "attended", "no_show"]);

// Break the type inference cycle through the ledger's guest foreign key.
const ledgerEntryIdColumn = (): AnyPgColumn => ledgerEntry.id;

export const rsvp = pgTable(
  "rsvp",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => event.id),
    memberId: text("member_id")
      .notNull()
      .references(() => member.id),
    status: rsvpStatus("status").notNull(),
    tier: integer("tier").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    refilled: boolean("refilled").notNull().default(false),
    /** Capacity in effect when this RSVP was late-cancelled (#197): a later capacity raise refunds the canceller only when final capacity EXCEEDS this — the seat was genuinely re-sold, not restored from an earlier reduction. */
    cancelledAtCapacity: integer("cancelled_at_capacity"),
    attendance: attendance("attendance").notNull().default("unknown"),
    firstLateCancelledAt: timestamp("first_late_cancelled_at", { withTimezone: true }),
    offerId: text("offer_id"),
    activeChargeEntryId: text("active_charge_entry_id"),
    activeChargeReused: boolean("active_charge_reused").notNull().default(false),
  },
  (t) => [
    foreignKey({
      name: "rsvp_active_charge_entry_id_fkey",
      columns: [t.activeChargeEntryId],
      foreignColumns: [ledgerEntryIdColumn()],
    }),
    uniqueIndex("rsvp_event_member_unique").on(t.eventId, t.memberId),
    unique("rsvp_id_event_member_unique").on(t.id, t.eventId, t.memberId),
  ],
);

export const guest = pgTable(
  "guest",
  {
    id: text("id").primaryKey(),
    rsvpId: text("rsvp_id"),
    eventId: text("event_id").notNull(),
    hostMemberId: text("host_member_id").notNull(),
    name: text("name").notNull(),
    status: rsvpStatus("status").notNull(),
    tier: integer("tier").notNull().default(3),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    refilled: boolean("refilled").notNull().default(false),
    attendance: attendance("attendance").notNull().default("unknown"),
    firstLateCancelledAt: timestamp("first_late_cancelled_at", { withTimezone: true }),
    offerId: text("offer_id"),
    activeChargeEntryId: text("active_charge_entry_id"),
  },
  (t) => [
    foreignKey({
      name: "guest_event_id_fk",
      columns: [t.eventId],
      foreignColumns: [event.id],
    }),
    foreignKey({
      name: "guest_host_member_id_fk",
      columns: [t.hostMemberId],
      foreignColumns: [member.id],
    }),
    foreignKey({
      name: "guest_active_charge_entry_id_fkey",
      columns: [t.activeChargeEntryId],
      foreignColumns: [ledgerEntryIdColumn()],
    }),
    foreignKey({
      columns: [t.rsvpId, t.eventId, t.hostMemberId],
      foreignColumns: [rsvp.id, rsvp.eventId, rsvp.memberId],
      name: "guest_rsvp_event_host_fk",
    }),
    index("guest_event_status_idx").on(t.eventId, t.status),
    index("guest_host_member_idx").on(t.hostMemberId),
  ],
);

/** Durable booking action log for retry recovery independent of HTTP idempotency cache (S14.0). Store IDs/statuses/amounts only — never PII. */
export const bookingAction = pgTable(
  "booking_action",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull(),
    actorId: text("actor_id").notNull(),
    eventId: text("event_id").notNull(),
    action: text("action").notNull(),
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code").notNull(),
    responseJson: jsonb("response_json").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "booking_action_actor_id_fkey",
      columns: [t.actorId],
      foreignColumns: [member.id],
    }),
    foreignKey({
      name: "booking_action_event_id_fkey",
      columns: [t.eventId],
      foreignColumns: [event.id],
    }),
    unique("booking_action_unique_key").on(t.idempotencyKey, t.actorId, t.eventId),
    index("booking_action_event_created_idx").on(t.eventId, t.createdAt),
  ],
);
