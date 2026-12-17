/**
 * Receiptable charges (plan §4.1, as amended by DECISIONS 2026-12-17 "S12.1 receipts count
 * cash payments only"): which of a member's ledger entries can go on a receipt, and for how
 * many kronor.
 */
import { chargeCovers, itemize, paidAtFromCover, type ItemStatus } from "../ledger/itemize";
import type { LedgerReason } from "../ledger/types";
import type { ReceiptInput, ReceiptLedgerRow } from "./context";
import { ReceiptError } from "./errors";

/** Ledger reasons a receipt may cover (⚑5: never `opening_balance`). */
export const RECEIPTABLE_REASONS: ReadonlySet<LedgerReason> = new Set([
  "pass",
  "adhoc",
  "guest",
  "club_fee",
  "manual",
]);

/** Why a charge-like entry is not a candidate. */
export type ChargeExclusion = "reversed" | "unpaid" | "partly_paid" | "waived";

export interface ClassifiedCharge {
  entry: ReceiptLedgerRow;
  /** `itemize` status: paid, partly_paid, unpaid or reversed. */
  status: ItemStatus;
  /** Kronor still owed on the charge. */
  outstandingSek: number;
  /** `amountSek − nonCashCover` when paid, else 0. Never negative. */
  receiptableSek: number;
  /** Epoch ms the charge became paid in cash (`paidAt`), or null. */
  paidAt: number | null;
  /** Paid, with receiptableSek > 0. */
  candidate: boolean;
  exclusion: ChargeExclusion | null;
  /** Number of the active receipt that already covers this entry, if any. */
  receiptNumber: string | null;
}

/** A positive charge or adjustment with a receiptable reason. */
export function isChargeLike(row: ReceiptLedgerRow): boolean {
  return (
    row.amountSek > 0 &&
    (row.kind === "charge" || row.kind === "adjustment") &&
    RECEIPTABLE_REASONS.has(row.reason)
  );
}

/** Throws `duplicate_row_id` unless every ledger row id is unique (FIFO keys on ids). */
export function assertUniqueRowIds(rows: readonly { id: string }[]): void {
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id))
      throw new ReceiptError("duplicate_row_id", `ledger row ${row.id} appears twice`);
    seen.add(row.id);
  }
}

/**
 * Classifies every charge-like entry of the member, oldest first by (createdAt, id).
 * Payments, credits, reversals and `opening_balance` entries are not listed.
 *
 * Input contract: `input.rows` is the member's COMPLETE ledger (every kind), each row once
 * with a unique id; amounts are whole kronor. Throws `duplicate_row_id` otherwise.
 */
export function classifyCharges(input: ReceiptInput): ClassifiedCharge[] {
  assertUniqueRowIds(input.rows);
  const covers = chargeCovers(input.rows);
  const onReceipt = new Map(
    input.activeReceiptEntries.map((e) => [e.ledgerEntryId, e.receiptNumber] as const),
  );
  return itemize(input.rows)
    .items.filter((item) => isChargeLike(item.entry))
    .map((item): ClassifiedCharge => {
      const entry = item.entry;
      const cover = covers.get(entry.id);
      const paid = item.status === "paid";
      const receiptableSek = paid ? entry.amountSek - (cover?.nonCashSek ?? 0) : 0;
      const exclusion: ChargeExclusion | null = paid
        ? receiptableSek > 0
          ? null
          : "waived"
        : item.status === "partly_paid"
          ? "partly_paid"
          : item.status === "unpaid"
            ? "unpaid"
            : "reversed";
      return {
        entry,
        status: item.status,
        outstandingSek: item.outstandingSek,
        receiptableSek,
        paidAt: paid && receiptableSek > 0 ? paidAtFromCover(entry, cover) : null,
        candidate: exclusion === null,
        exclusion,
        receiptNumber: onReceipt.get(entry.id) ?? null,
      };
    });
}
