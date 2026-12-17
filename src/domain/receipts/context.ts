/**
 * Input shapes for the receipts domain (RECEIPTS-PLAN §4). Everything is plain data that
 * S12.5 builds from ONE read (plan §6.1 step 1); nothing here touches the DB or the clock.
 *
 * - `rows`: every ledger row of the member (all kinds: charges, payments, reversals, …).
 *   FIFO needs the whole ledger, not just the period's charges.
 * - `context`: the term / series / event / pass / club-fee rows the charges point at.
 *   Passing every term is fine (one-off events and manual charges are matched by date);
 *   series, events and passes only need the ones referenced by `rows`.
 * - `activeReceiptEntries`: the member's `receipt_entry` rows with `active = true`,
 *   joined to their receipt's number.
 *
 * Instants are epoch milliseconds (as `LedgerRow.createdAt`); dates are `YYYY-MM-DD`.
 * Money is whole kronor.
 */
import type { TermSeason } from "../club-fee";
import type { LedgerRow } from "../ledger/types";

/** A ledger row plus the columns receipts need (`ledger_entry.note`, `event_id`, `pass_id`). */
export interface ReceiptLedgerRow extends LedgerRow {
  note: string;
  eventId: string | null;
  passId: string | null;
}

/** `term` row. `season` / `clubYear` may be null on older terms (inferred from `startsOn`). */
export interface ReceiptTerm {
  id: string;
  name: string;
  startsOn: string;
  endsOn: string;
  season: TermSeason | null;
  clubYear: number | null;
}

export interface ReceiptSeries {
  id: string;
  termId: string;
}

export interface ReceiptEvent {
  id: string;
  /** Null for a one-off event. */
  seriesId: string | null;
  /** Epoch ms of `event.starts_at`. */
  startsAt: number;
}

export interface ReceiptPass {
  id: string;
  seriesId: string;
}

/** `club_fee` row, keyed by the ledger charge it created. */
export interface ReceiptClubFee {
  ledgerEntryId: string;
  clubYear: number;
  season: TermSeason;
}

export interface ReceiptContext {
  terms: readonly ReceiptTerm[];
  series: readonly ReceiptSeries[];
  events: readonly ReceiptEvent[];
  passes: readonly ReceiptPass[];
  clubFees: readonly ReceiptClubFee[];
}

/** An active `receipt_entry` row and the number of the receipt it belongs to. */
export interface ActiveReceiptEntry {
  ledgerEntryId: string;
  receiptNumber: string;
}

export interface ReceiptInput {
  rows: readonly ReceiptLedgerRow[];
  context: ReceiptContext;
  activeReceiptEntries: readonly ActiveReceiptEntry[];
}

/** Id-keyed lookups over a `ReceiptContext`, built once per context object. */
export interface ContextIndex {
  terms: ReadonlyMap<string, ReceiptTerm>;
  series: ReadonlyMap<string, ReceiptSeries>;
  events: ReadonlyMap<string, ReceiptEvent>;
  passes: ReadonlyMap<string, ReceiptPass>;
  clubFeesByEntry: ReadonlyMap<string, ReceiptClubFee>;
  /** Terms ordered by (startsOn, id): the first match wins when terms overlap. */
  termsByStart: readonly ReceiptTerm[];
}

const cache = new WeakMap<ReceiptContext, ContextIndex>();

export function indexContext(context: ReceiptContext): ContextIndex {
  const hit = cache.get(context);
  if (hit) return hit;
  const byId = <T extends { id: string }>(rows: readonly T[]) =>
    new Map(rows.map((row) => [row.id, row]));
  const index: ContextIndex = {
    terms: byId(context.terms),
    series: byId(context.series),
    events: byId(context.events),
    passes: byId(context.passes),
    clubFeesByEntry: new Map(context.clubFees.map((fee) => [fee.ledgerEntryId, fee])),
    termsByStart: [...context.terms].sort((a, b) =>
      a.startsOn !== b.startsOn ? (a.startsOn < b.startsOn ? -1 : 1) : a.id < b.id ? -1 : 1,
    ),
  };
  cache.set(context, index);
  return index;
}
