/**
 * Shared builders for the receipts domain tests. Not exported from `index.ts`.
 */
import type { LedgerKind, LedgerReason } from "../ledger/types";
import type {
  ActiveReceiptEntry,
  ReceiptContext,
  ReceiptInput,
  ReceiptLedgerRow,
  ReceiptTerm,
} from "./context";

export const at = (iso: string): number => Date.parse(iso);

export const FALL_2026: ReceiptTerm = {
  id: "t-ht26",
  name: "HT 2026",
  startsOn: "2026-08-15",
  endsOn: "2026-12-20",
  season: "fall",
  clubYear: 2026,
};
export const SPRING_2027: ReceiptTerm = {
  id: "t-vt27",
  name: "VT 2027",
  startsOn: "2027-01-10",
  endsOn: "2027-06-15",
  season: "spring",
  clubYear: 2026,
};
export const FALL_2027: ReceiptTerm = {
  id: "t-ht27",
  name: "HT 2027",
  startsOn: "2027-08-15",
  endsOn: "2027-12-20",
  season: "fall",
  clubYear: 2027,
};

/** Terms, two series, a series event, a one-off event and a pass. */
export function baseContext(extra: Partial<ReceiptContext> = {}): ReceiptContext {
  return {
    terms: [FALL_2026, SPRING_2027, FALL_2027],
    series: [
      { id: "s-ht26", termId: FALL_2026.id },
      { id: "s-vt27", termId: SPRING_2027.id },
    ],
    events: [
      { id: "ev-ht26", seriesId: "s-ht26", startsAt: at("2026-09-10T17:00:00Z") },
      { id: "ev-vt27", seriesId: "s-vt27", startsAt: at("2027-02-10T17:00:00Z") },
      { id: "ev-oneoff", seriesId: null, startsAt: at("2027-03-05T17:00:00Z") },
    ],
    passes: [{ id: "p-vt27", seriesId: "s-vt27" }],
    clubFees: [],
    ...extra,
  };
}

interface RowSpec {
  kind: LedgerKind;
  amountSek: number;
  reason: LedgerReason;
  createdAt: number;
  reversesEntryId?: string | null;
  note?: string;
  eventId?: string | null;
  passId?: string | null;
}

/** A member ledger builder. Ids are e001, e002, … in creation order. */
export function makeLedger() {
  let n = 0;
  const rows: ReceiptLedgerRow[] = [];
  const add = (spec: RowSpec): ReceiptLedgerRow => {
    n += 1;
    const row: ReceiptLedgerRow = {
      id: `e${String(n).padStart(3, "0")}`,
      reversesEntryId: null,
      note: "",
      eventId: null,
      passId: null,
      ...spec,
    };
    rows.push(row);
    return row;
  };
  return {
    rows,
    charge: (
      reason: LedgerReason,
      amountSek: number,
      iso: string,
      extra: Partial<RowSpec> = {},
    ): ReceiptLedgerRow => add({ kind: "charge", amountSek, reason, createdAt: at(iso), ...extra }),
    pay: (amountSek: number, iso: string): ReceiptLedgerRow =>
      add({ kind: "payment", amountSek: -amountSek, reason: "payment", createdAt: at(iso) }),
    /** A waiver of part (or all) of `target`, recorded as a reversal with reason "waiver". */
    waive: (target: ReceiptLedgerRow, amountSek: number, iso: string): ReceiptLedgerRow =>
      add({
        kind: "reversal",
        amountSek: -amountSek,
        reason: "waiver",
        reversesEntryId: target.id,
        createdAt: at(iso),
      }),
    /** An exact reversal: cancels `target` in the FIFO allocation. */
    reverse: (target: ReceiptLedgerRow, iso: string): ReceiptLedgerRow =>
      add({
        kind: "reversal",
        amountSek: -target.amountSek,
        reason: target.reason === "payment" ? "manual" : target.reason,
        reversesEntryId: target.id,
        createdAt: at(iso),
      }),
    /** A partial reversal of `amountSek` kronor (opposite sign to the target), e.g. a pass revocation. */
    partialReverse: (
      target: ReceiptLedgerRow,
      amountSek: number,
      iso: string,
      reason: LedgerReason,
    ): ReceiptLedgerRow =>
      add({
        kind: "reversal",
        amountSek: target.amountSek > 0 ? -amountSek : amountSek,
        reason,
        reversesEntryId: target.id,
        createdAt: at(iso),
      }),
    adjust: (amountSek: number, iso: string, reason: LedgerReason, note = ""): ReceiptLedgerRow =>
      add({ kind: "adjustment", amountSek, reason, note, createdAt: at(iso) }),
  };
}

export function input(
  rows: readonly ReceiptLedgerRow[],
  context: ReceiptContext = baseContext(),
  activeReceiptEntries: readonly ActiveReceiptEntry[] = [],
): ReceiptInput {
  return { rows, context, activeReceiptEntries };
}
