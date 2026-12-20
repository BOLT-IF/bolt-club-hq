import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import { member } from "./identity";
import { ledgerEntry } from "./money";

/**
 * Receipts (Kvitto), epic S12 — docs/plans/RECEIPTS-PLAN-v4.md §3.
 * A receipt is frozen at issue: only status, status_*, void_reason and review_ack_* change
 * afterwards, and `receipt_entry.active` may flip true -> false. Rows are never deleted.
 * The ledger is never written by this module; receipts only reference ledger rows.
 */
export const receiptPeriodKind = pgEnum("receipt_period_kind", [
  "term",
  "club_year",
  "calendar_year",
]);
export const receiptStatus = pgEnum("receipt_status", ["active", "replaced", "voided"]);

/** Gap-free per-year counter, row-locked inside the issuing transaction. */
export const receiptNumberSeq = pgTable(
  "receipt_number_seq",
  {
    year: integer("year").primaryKey(),
    lastSeq: integer("last_seq").notNull().default(0),
  },
  (t) => [check("receipt_number_seq_range", sql`${t.lastSeq} between 0 and 9999`)],
);

export const receipt = pgTable(
  "receipt",
  {
    id: text("id").primaryKey(),
    /** "YYYYNNNN", e.g. "20270001". */
    number: text("number").notNull().unique(),
    memberId: text("member_id")
      .notNull()
      .references(() => member.id),
    periodKind: receiptPeriodKind("period_kind").notNull(),
    /** term.id | club year "2026" | calendar year "2027". */
    periodKey: text("period_key").notNull(),
    /** Swedish, frozen: "Vårtermin 2027" | "Verksamhetsår 2026/27" | "Kalenderår 2027". */
    periodLabel: text("period_label").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    issuedBy: text("issued_by")
      .notNull()
      .references(() => member.id),
    status: receiptStatus("status").notNull().default("active"),
    replacesReceiptId: text("replaces_receipt_id").references((): AnyPgColumn => receipt.id),
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true }),
    statusChangedBy: text("status_changed_by").references(() => member.id),
    voidReason: text("void_reason"),
    reviewAckHash: text("review_ack_hash"),
    reviewAckAt: timestamp("review_ack_at", { withTimezone: true }),
    reviewAckBy: text("review_ack_by").references(() => member.id),
    payerName: text("payer_name").notNull(),
    payerAddress: text("payer_address"),
    personnummer: text("personnummer"),
    /** ReceiptRecipient (src/domain/receipts/types.ts). */
    recipientSnapshot: jsonb("recipient_snapshot").notNull(),
    /** ReceiptLine[] (src/domain/receipts/types.ts). */
    lines: jsonb("lines").notNull(),
    totalSek: integer("total_sek").notNull(),
    /** CURRENT_LAYOUT_VERSION at issue (plan §7.5); never changed afterwards. */
    layoutVersion: integer("layout_version").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
  },
  (t) => [
    index("receipt_member_idx").on(t.memberId, t.issuedAt.desc()),
    uniqueIndex("receipt_replaces_unique")
      .on(t.replacesReceiptId)
      .where(sql`${t.replacesReceiptId} is not null`),
    check("receipt_total_positive", sql`${t.totalSek} > 0`),
    check(
      "receipt_void_reason_required",
      sql`${t.status} <> 'voided' or (${t.voidReason} is not null and btrim(${t.voidReason}) <> '')`,
    ),
    check("receipt_layout_version_positive", sql`${t.layoutVersion} >= 1`),
  ],
);

/** Which ledger charges a receipt covers, and how many kronor of each. */
export const receiptEntry = pgTable(
  "receipt_entry",
  {
    receiptId: text("receipt_id")
      .notNull()
      .references(() => receipt.id),
    ledgerEntryId: text("ledger_entry_id")
      .notNull()
      .references(() => ledgerEntry.id),
    amountSek: integer("amount_sek").notNull(),
    /** False once the receipt is replaced or voided. */
    active: boolean("active").notNull().default(true),
  },
  (t) => [
    primaryKey({ columns: [t.receiptId, t.ledgerEntryId] }),
    // D15: a ledger entry is on at most one active receipt, enforced by the database.
    uniqueIndex("receipt_entry_one_active")
      .on(t.ledgerEntryId)
      .where(sql`${t.active}`),
    check("receipt_entry_amount_positive", sql`${t.amountSek} > 0`),
  ],
);
