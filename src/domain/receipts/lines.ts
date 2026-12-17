/**
 * Grouping a statement's charges into receipt lines (plan §4.4). Amounts are never editable;
 * descriptions are defaults the issuer may edit (D18, `applyLineDescriptions`).
 */
import type { ClassifiedCharge } from "./charges";
import { indexContext, type ReceiptContext } from "./context";
import { ReceiptError } from "./errors";
import { clubFeeSeasonYear, swedishSeason, termLabel } from "./labels";
import { clubFeePeriod, type ChargeAttribution } from "./period";
import { RECEIPT_TEXT } from "./strings";
import type { ReceiptLine } from "./types";
import { toLineDescription, validateLineDescription } from "./validation";

/** A charge selected for a statement, with its period attribution. */
export interface StatementItem {
  charge: ClassifiedCharge;
  attribution: ChargeAttribution;
}

/** Line-group order: club fees, then term groups (by term start; no term last), then manual. */
type GroupRank = 0 | 1 | 2;

interface Group {
  rank: GroupRank;
  /** Orders groups of the same rank. */
  sortKey: string;
  description: string;
  items: StatementItem[];
}

const pad = (n: number, width: number): string => String(n).padStart(width, "0");

function groupMeta(
  item: StatementItem,
  context: ReceiptContext,
): Omit<Group, "items"> & { key: string } {
  const meta = groupOf(item, context);
  // Every default must pass validateLineDescription unchanged (bulk issue sends defaults back).
  return { ...meta, description: toLineDescription(meta.description, RECEIPT_TEXT.otherFee) };
}

function groupOf(
  item: StatementItem,
  context: ReceiptContext,
): Omit<Group, "items"> & { key: string } {
  const { entry } = item.charge;
  if (entry.reason === "club_fee") {
    const { clubYear, season } = clubFeePeriod(item.charge, context);
    const year = clubFeeSeasonYear(clubYear, season);
    return {
      key: `club_fee:${String(clubYear)}:${season}`,
      rank: 0,
      sortKey: `${pad(year, 4)}:${season === "spring" ? "0" : "1"}`,
      description: `${RECEIPT_TEXT.clubFee}, ${swedishSeason(season)} ${String(year)}`,
    };
  }
  if (entry.reason === "manual") {
    return {
      key: `manual:${entry.id}`,
      rank: 2,
      sortKey: `${pad(entry.createdAt, 15)}:${entry.id}`,
      description: toLineDescription(entry.note, RECEIPT_TEXT.otherFee),
    };
  }
  const termId = item.attribution.termId;
  const term = termId === null ? undefined : indexContext(context).terms.get(termId);
  if (!term) {
    return { key: "term:", rank: 1, sortKey: "~", description: RECEIPT_TEXT.noTermFee };
  }
  return {
    key: `term:${term.id}`,
    rank: 1,
    sortKey: `${term.startsOn}:${term.id}`,
    description: `${RECEIPT_TEXT.termFee}, ${termLabel(term)}`,
  };
}

/**
 * Within a group, each distinct receiptable amount is one line. An entry whose receiptable
 * amount was reduced by non-cash cover always gets its own line (§4.1), never merged.
 */
function linesOfGroup(group: Group): ReceiptLine[] {
  const buckets = new Map<
    string,
    { unit: number; count: number; merged: boolean; first: string }
  >();
  for (const { charge } of group.items) {
    const unit = charge.receiptableSek;
    const merged = unit === charge.entry.amountSek;
    const key = merged ? `full:${String(unit)}` : `reduced:${charge.entry.id}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.count += 1;
    else buckets.set(key, { unit, count: 1, merged, first: charge.entry.id });
  }
  return [...buckets.values()]
    .sort(
      (a, b) =>
        b.unit - a.unit ||
        Number(b.merged) - Number(a.merged) ||
        (a.first < b.first ? -1 : a.first > b.first ? 1 : 0),
    )
    .map((b) => ({
      description: group.description,
      unitPriceSek: b.unit,
      quantity: b.count,
      sumSek: b.unit * b.count,
    }));
}

/** Throws `receipt_total_mismatch` unless Σ line sums equals `expectedTotalSek`. */
export function assertLinesTotal(lines: readonly ReceiptLine[], expectedTotalSek: number): void {
  const total = lines.reduce((sum, line) => sum + line.sumSek, 0);
  const consistent = lines.every((l) => l.sumSek === l.unitPriceSek * l.quantity);
  if (!consistent || total !== expectedTotalSek) {
    throw new ReceiptError(
      "receipt_total_mismatch",
      `lines total ${String(total)} kr, expected ${String(expectedTotalSek)} kr`,
    );
  }
}

/** Groups and sorts the statement's items into lines; asserts total = Σ receiptable. */
export function buildLines(
  items: readonly StatementItem[],
  context: ReceiptContext,
): ReceiptLine[] {
  const groups = new Map<string, Group>();
  for (const item of items) {
    const { key, ...meta } = groupMeta(item, context);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { ...meta, items: [item] });
  }
  const lines = [...groups.values()]
    .sort((a, b) => a.rank - b.rank || (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))
    .flatMap(linesOfGroup);
  assertLinesTotal(
    lines,
    items.reduce((sum, item) => sum + item.charge.receiptableSek, 0),
  );
  return lines;
}

/**
 * Applies the issuer's edited descriptions (D18) to server-computed lines. Amounts always
 * come from `lines`. Throws `invalid_lines` on a count mismatch or a text out of bounds.
 */
export function applyLineDescriptions(
  lines: readonly ReceiptLine[],
  descriptions: readonly string[],
): ReceiptLine[] {
  if (descriptions.length !== lines.length) {
    throw new ReceiptError(
      "invalid_lines",
      `${String(descriptions.length)} descriptions for ${String(lines.length)} lines`,
    );
  }
  return lines.map((line, i) => ({
    ...line,
    description: validateLineDescription(descriptions[i] ?? ""),
  }));
}
