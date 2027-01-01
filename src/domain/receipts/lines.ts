/**
 * Grouping a statement's charges into receipt lines. Amounts are never editable;
 * descriptions are defaults the admin issuer may edit (D18, `applyLineDescriptions`).
 *
 * Every non-membership charge (`pass`, `adhoc`, `guest`, `manual`) in a term collapses
 * into a single `Terminsavgift för badmintonspel, {termLabel}` line (`sum × 1`).
 */
import { clubFeeSeasonYear } from "../club-fee";
import type { ClassifiedCharge } from "./charges";
import { indexContext, type ReceiptContext } from "./context";
import { ReceiptError } from "./errors";
import { swedishSeason, termLabel } from "./labels";
import { clubFeePeriod, type ChargeAttribution } from "./period";
import { RECEIPT_TEXT } from "./strings";
import type { ReceiptLine } from "./types";
import { toLineDescription, validateLineDescription } from "./validation";

/** A charge selected for a statement, with its period attribution. */
export interface StatementItem {
  charge: ClassifiedCharge;
  attribution: ChargeAttribution;
}

/** Line-group order: club fees first, then term groups (by term start; no term last). */
type GroupRank = 0 | 1;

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
  return { ...meta, description: toLineDescription(meta.description, RECEIPT_TEXT.noTermFee) };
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

/** Collapses all items in a group into a single line (`sum × 1`). */
function lineOfGroup(group: Group): ReceiptLine {
  const sumSek = group.items.reduce((sum, item) => sum + item.charge.receiptableSek, 0);
  return {
    description: group.description,
    unitPriceSek: sumSek,
    quantity: 1,
    sumSek,
  };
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
    .map(lineOfGroup);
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
