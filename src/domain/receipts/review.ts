/**
 * Needs-review derivation (plan §4.7), computed at read time from today's ledger, so the
 * ledger code has no receipt hooks. It uses the same receiptable formula as issue (cash cover
 * only), so a later reversal, revocation or goodwill credit that replaces cash flags the receipt.
 */
import { chargeCovers, itemize, type ItemStatus } from "../ledger/itemize";
import type { LedgerRow } from "../ledger/types";
import { stateHash } from "./hash";

export interface ReviewEntryState {
  ledgerEntryId: string;
  /** itemize status today, or "missing" if the row is not in the ledger passed in. */
  status: ItemStatus | "missing";
  /** `receipt_entry.amount_sek` stored at issue. */
  wasSek: number;
  /** Receiptable kronor today (0 unless paid). */
  nowSek: number;
  /** Not paid any more, or receiptable below what the receipt states. */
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

/** Review state of an ACTIVE receipt. Callers skip replaced/voided receipts. */
export async function reviewState(input: ReviewInput): Promise<ReviewState> {
  const items = new Map(itemize(input.rows).items.map((item) => [item.entry.id, item]));
  const covers = chargeCovers(input.rows);
  const detail = input.entries.map((e): ReviewEntryState => {
    const item = items.get(e.ledgerEntryId);
    if (!item) {
      return {
        ledgerEntryId: e.ledgerEntryId,
        status: "missing",
        wasSek: e.amountSek,
        nowSek: 0,
        changed: true,
      };
    }
    const nowSek =
      item.status === "paid"
        ? item.entry.amountSek - (covers.get(e.ledgerEntryId)?.nonCashSek ?? 0)
        : 0;
    return {
      ledgerEntryId: e.ledgerEntryId,
      status: item.status,
      wasSek: e.amountSek,
      nowSek,
      changed: item.status !== "paid" || nowSek < e.amountSek,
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
