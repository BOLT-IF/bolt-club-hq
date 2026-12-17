/**
 * The period picker (`GET /me/receipts/periods`, plan §6): every term, club year and calendar
 * year with at least one candidate charge (available or already on a receipt).
 */
import type { ReceiptInput } from "./context";
import { indexContext } from "./context";
import { periodLabelEnglish } from "./labels";
import { attributeAll, statementFrom, type AttributedCharge } from "./statement";
import type { ReceiptPeriodKind, ReceiptPeriodOption, ReceiptPeriodRef } from "./types";

export interface PeriodOptionsFilter {
  /**
   * Keep only periods whose last calendar year is ≥ `minYear` (term: year of `endsOn`;
   * club year Y: Y+1; calendar year Y: Y). S12.5 passes `stockholmYear(clock.now()) − 2`
   * for "within the last 3 years". Omit to keep every period.
   */
  minYear?: number;
}

const KIND_ORDER: Record<ReceiptPeriodKind, number> = { term: 0, club_year: 1, calendar_year: 2 };

interface PeriodKey {
  ref: ReceiptPeriodRef;
  /** Newest first within a kind: term start date, or the year. */
  sortKey: string;
  lastYear: number;
}

function periodsOf(input: ReceiptInput, attributed: readonly AttributedCharge[]): PeriodKey[] {
  const terms = indexContext(input.context).terms;
  const found = new Map<string, PeriodKey>();
  const add = (p: PeriodKey) => found.set(`${p.ref.kind}:${p.ref.key}`, p);
  for (const { charge, attribution } of attributed) {
    if (!charge.candidate) continue;
    const term = attribution.termId === null ? undefined : terms.get(attribution.termId);
    if (term) {
      add({
        ref: { kind: "term", key: term.id },
        sortKey: `${term.startsOn}:${term.id}`,
        lastYear: Number(term.endsOn.slice(0, 4)),
      });
    }
    const clubYear = String(attribution.clubYear);
    add({
      ref: { kind: "club_year", key: clubYear },
      sortKey: clubYear,
      lastYear: attribution.clubYear + 1,
    });
    if (attribution.paidYear !== null) {
      const year = String(attribution.paidYear);
      add({
        ref: { kind: "calendar_year", key: year },
        sortKey: year,
        lastYear: attribution.paidYear,
      });
    }
  }
  return [...found.values()];
}

/** Options grouped by kind (term, club year, calendar year), newest first within each kind. */
export function listPeriodOptions(
  input: ReceiptInput,
  filter: PeriodOptionsFilter = {},
): ReceiptPeriodOption[] {
  const attributed = attributeAll(input);
  return periodsOf(input, attributed)
    .filter((p) => filter.minYear === undefined || p.lastYear >= filter.minYear)
    .sort(
      (a, b) =>
        KIND_ORDER[a.ref.kind] - KIND_ORDER[b.ref.kind] ||
        (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0),
    )
    .map(({ ref }): ReceiptPeriodOption => {
      const s = statementFrom(input, attributed, ref);
      return {
        ref,
        label: periodLabelEnglish(ref, input.context),
        availableCount: s.entries.length,
        availableSek: s.totalSek,
        alreadyOnReceipts: s.alreadyOnReceipts,
        excluded: s.excluded,
      };
    });
}
