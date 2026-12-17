/**
 * One member's statement for one period (D3): the available charges, their lines and total,
 * plus the info the app shows next to it (already receipted, not yet paid).
 */
import { classifyCharges, type ClassifiedCharge } from "./charges";
import type { ReceiptInput } from "./context";
import { ReceiptError } from "./errors";
import { previewHash } from "./hash";
import { periodLabel } from "./labels";
import { buildLines, type StatementItem } from "./lines";
import { attributeCharge, chargeYear, inPeriod, type ChargeAttribution } from "./period";
import type {
  ReceiptExcludedSummary,
  ReceiptLine,
  ReceiptPeriodRef,
  ReceiptPreview,
} from "./types";

/** What a new receipt would cover: one `receipt_entry` row per item. */
export interface StatementEntry {
  ledgerEntryId: string;
  receiptableSek: number;
}

export interface Statement {
  ref: ReceiptPeriodRef;
  /** Swedish, frozen onto the receipt at issue. */
  periodLabel: string;
  /** Available charges (candidates not on an active receipt), oldest first. */
  items: StatementItem[];
  entries: StatementEntry[];
  lines: ReceiptLine[];
  totalSek: number;
  alreadyOnReceipts: { number: string; count: number }[];
  excluded: ReceiptExcludedSummary;
}

export interface AttributedCharge {
  charge: ClassifiedCharge;
  attribution: ChargeAttribution;
}

/** Classifies and attributes every charge-like entry of the member once. */
export function attributeAll(input: ReceiptInput): AttributedCharge[] {
  return classifyCharges(input).map((charge) => ({
    charge,
    attribution: attributeCharge(charge, input.context),
  }));
}

/**
 * Is an unpaid / partly paid charge in `ref`? It has no payment date yet, so on calendar-year
 * statements it counts in the year it was created (info line only, never on a receipt).
 */
function excludedInPeriod(item: AttributedCharge, ref: ReceiptPeriodRef): boolean {
  if (ref.kind !== "calendar_year") return inPeriod(item.attribution, ref);
  return String(chargeYear(item.charge)) === ref.key;
}

/** Counts by receipt number, sorted by number. */
export function countByReceipt(numbers: readonly string[]): { number: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const n of numbers) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([number, count]) => ({ number, count }));
}

/**
 * `unpaidCount`: unpaid charges; `partlyPaidCount`: partly paid charges; `unpaidSek`: kronor
 * still owed across both.
 */
export function excludedSummary(
  attributed: readonly AttributedCharge[],
  ref: ReceiptPeriodRef,
): ReceiptExcludedSummary {
  const summary: ReceiptExcludedSummary = { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 };
  for (const item of attributed) {
    const { exclusion, outstandingSek } = item.charge;
    if (exclusion !== "unpaid" && exclusion !== "partly_paid") continue;
    if (!excludedInPeriod(item, ref)) continue;
    if (exclusion === "unpaid") summary.unpaidCount += 1;
    else summary.partlyPaidCount += 1;
    summary.unpaidSek += outstandingSek;
  }
  return summary;
}

/** Builds from already-attributed charges (lets `listPeriodOptions` classify only once). */
export function statementFrom(
  input: ReceiptInput,
  attributed: readonly AttributedCharge[],
  ref: ReceiptPeriodRef,
): Statement {
  const label = periodLabel(ref, input.context);
  const inRef = attributed.filter(
    (item) => item.charge.candidate && inPeriod(item.attribution, ref),
  );
  const items = inRef.filter((item) => item.charge.receiptNumber === null);
  const lines = buildLines(items, input.context);
  return {
    ref,
    periodLabel: label,
    items,
    entries: items.map(({ charge }) => ({
      ledgerEntryId: charge.entry.id,
      receiptableSek: charge.receiptableSek,
    })),
    lines,
    totalSek: lines.reduce((sum, line) => sum + line.sumSek, 0),
    alreadyOnReceipts: countByReceipt(
      inRef.flatMap(({ charge }) => (charge.receiptNumber === null ? [] : [charge.receiptNumber])),
    ),
    excluded: excludedSummary(attributed, ref),
  };
}

/** The member's statement for `ref`. Throws `invalid_period` for an unknown term. */
export function buildStatement(input: ReceiptInput, ref: ReceiptPeriodRef): Statement {
  return statementFrom(input, attributeAll(input), ref);
}

/** Throws `nothing_to_receipt` when the statement has no available entries. */
export function assertHasEntries(statement: Statement): void {
  if (statement.entries.length === 0) {
    throw new ReceiptError("nothing_to_receipt", `no paid items for ${statement.periodLabel}`);
  }
}

/** The preview hash of a statement: period, label, entries and default lines (`previewHash`). */
export function statementHash(statement: Statement): Promise<string> {
  return previewHash({
    ref: statement.ref,
    periodLabel: statement.periodLabel,
    entries: statement.entries,
    lines: statement.lines,
  });
}

/**
 * The `ReceiptPreview` payload (plan §5/§6). Throws `nothing_to_receipt` when nothing is
 * available; issue (§6.1) recomputes the same preview and compares `previewHash`.
 */
export async function buildPreview(
  input: ReceiptInput,
  ref: ReceiptPeriodRef,
  payerName: string,
): Promise<{ preview: ReceiptPreview; statement: Statement }> {
  const statement = buildStatement(input, ref);
  assertHasEntries(statement);
  const preview: ReceiptPreview = {
    ref,
    periodLabel: statement.periodLabel,
    lines: statement.lines,
    totalSek: statement.totalSek,
    previewHash: await statementHash(statement),
    alreadyOnReceipts: statement.alreadyOnReceipts,
    excluded: statement.excluded,
    payerDefaults: { name: payerName },
  };
  return { preview, statement };
}
