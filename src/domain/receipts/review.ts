/**
 * Needs-review derivation (plan §4.7), computed at read time from today's ledger, so the
 * ledger code has no receipt hooks. It uses the same receiptable formula as issue (cash cover
 * only), so a later reversal, revocation or goodwill credit that replaces cash flags the receipt.
 */
import { chargeCovers, itemize, type ItemStatus } from "../ledger/itemize";
import type { LedgerRow } from "../ledger/types";
import { assertUniqueRowIds } from "./charges";
import { stateHash } from "./hash";

export interface ReviewEntryState {
  ledgerEntryId: string;
  /** itemize status today, or "missing" if the row is not in the ledger passed in. */
  status: ItemStatus | "missing";
  /** `receipt_entry.amount_sek` stored at issue. */
  wasSek: number;
  /** Receiptable kronor today (0 unless paid). */
  nowSek: number;
  /** Not paid any more, or receiptable different from what the receipt states (either way). */
  changed: boolean;
}

export interface ReviewState {
  /** Changed and not acknowledged with the current hash: show "Needs Review". */
  needsReview: boolean;
  /** Any linked entry changed (regardless of acknowledgement). */
  changed: boolean;
  /** Changed, but `reviewAckHash` equals the current `stateHash` ("Keep As Is"). */
  acknowledged: boolean;
  stateHash: string;
  detail: ReviewEntryState[];
}

export interface ReviewInput {
  /** All of the member's ledger rows today. */
  rows: readonly LedgerRow[];
  /** The receipt's `receipt_entry` rows. */
  entries: readonly { ledgerEntryId: string; amountSek: number }[];
  /** `receipt.review_ack_hash`. */
  reviewAckHash: string | null;
}

/** Receiptable kronor of every live debit today: `amountSek − nonCash` when paid, else 0. */
function currentReceiptable(rows: readonly LedgerRow[]) {
  const items = new Map(itemize(rows).items.map((item) => [item.entry.id, item]));
  const covers = chargeCovers(rows);
  return (id: string): { status: ItemStatus | "missing"; nowSek: number } => {
    const item = items.get(id);
    if (!item) return { status: "missing", nowSek: 0 };
    const nowSek =
      item.status === "paid" ? item.entry.amountSek - (covers.get(id)?.nonCashSek ?? 0) : 0;
    return { status: item.status, nowSek };
  };
}

/**
 * Review state of an ACTIVE receipt (callers skip replaced/voided ones). A linked entry has
 * changed when it is no longer `paid`, or when its receiptable amount today differs from the
 * stored `receipt_entry.amount_sek` in EITHER direction: lower (cash was replaced or reversed)
 * or higher (e.g. a waiver was reversed and the rest paid in cash, so a new statement could
 * capture the full amount after a void). A change of period only (paidAt moving to another
 * year after issue) is not a change: the receipt stays valid as issued.
 */
export async function reviewState(input: ReviewInput): Promise<ReviewState> {
  assertUniqueRowIds(input.rows);
  const current = currentReceiptable(input.rows);
  const detail = input.entries.map((e): ReviewEntryState => {
    const { status, nowSek } = current(e.ledgerEntryId);
    return {
      ledgerEntryId: e.ledgerEntryId,
      status,
      wasSek: e.amountSek,
      nowSek,
      changed: status !== "paid" || nowSek !== e.amountSek,
    };
  });
  const hash = await stateHash(
    detail.map((d) => ({
      ledgerEntryId: d.ledgerEntryId,
      status: d.status,
      receiptableSek: d.nowSek,
    })),
  );
  const changed = detail.some((d) => d.changed);
  const acknowledged = changed && input.reviewAckHash === hash;
  return { needsReview: changed && !acknowledged, changed, acknowledged, stateHash: hash, detail };
}

export interface ReceiptedWithinCash {
  /** Σ `amount_sek` of the member's ACTIVE `receipt_entry` rows (all active receipts). */
  receiptedSek: number;
  /** Cash the member has really paid: live payments, net of partial refunds of payments. */
  cashSek: number;
  /** receiptedSek ≤ cashSek. */
  ok: boolean;
}

/**
 * Guard for "Keep As Is" (S12.5 answers 409 `over_cash` when `ok` is false): the member's
 * active receipts must never state more kronor than they have paid in cash. Example: A and B
 * are receipted; A is reversed and the freed cash pays C, which is receipted too — each
 * receipt looks fine alone, but together they over-state the cash by A's amount.
 *
 * `cashSek` = Σ −amount of `kind: "payment"` rows still live (not cancelled by an exact
 * reversal) − Σ amount of live positive reversals that point at a payment (partial refunds).
 */
export function memberReceiptedWithinCash(
  rows: readonly LedgerRow[],
  activeEntries: readonly { amountSek: number }[],
): ReceiptedWithinCash {
  assertUniqueRowIds(rows);
  const live = new Map(
    itemize(rows)
      .items.filter((i) => i.status !== "reversed" && i.status !== "reversal")
      .map((i) => [i.entry.id, i.entry]),
  );
  let cashSek = 0;
  for (const row of live.values()) {
    if (row.kind === "payment") cashSek -= row.amountSek;
    const target = row.reversesEntryId === null ? undefined : live.get(row.reversesEntryId);
    if (row.kind === "reversal" && row.amountSek > 0 && target?.kind === "payment") {
      cashSek -= row.amountSek;
    }
  }
  const receiptedSek = activeEntries.reduce((sum, e) => sum + e.amountSek, 0);
  return { receiptedSek, cashSek, ok: receiptedSek <= cashSek };
}
