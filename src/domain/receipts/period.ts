/**
 * Period attribution (plan §4.3): which term, club year and calendar year a charge belongs to.
 * Term and club-year statements go by what the charge was FOR; calendar-year statements go by
 * when it became paid in cash (D14, `paidAt`).
 */
import { inferClubYearFromDate, resolveTermMembershipPeriod, type TermSeason } from "../club-fee";
import { localParts, stockholmDate } from "../stockholm";
import type { ReceiptPeriodRef } from "./types";
import { indexContext, type ContextIndex, type ReceiptContext, type ReceiptTerm } from "./context";
import type { ClassifiedCharge } from "./charges";
import { ReceiptError } from "./errors";

export interface ChargeAttribution {
  /** Null when no term matches: the charge is on no term statement. */
  termId: string | null;
  clubYear: number;
  /** Stockholm calendar year of `paidAt`; null while the charge is not paid in cash. */
  paidYear: number | null;
}

/** Membership period of a club fee: from its `club_fee` row, else inferred from the charge date. */
export interface ClubFeePeriod {
  clubYear: number;
  season: TermSeason;
}

const stockholmYear = (ms: number): number => Number(localParts(new Date(ms)).date.slice(0, 4));

function termContaining(index: ContextIndex, date: string): ReceiptTerm | null {
  return index.termsByStart.find((t) => t.startsOn <= date && date <= t.endsOn) ?? null;
}

export function clubFeePeriod(charge: ClassifiedCharge, context: ReceiptContext): ClubFeePeriod {
  const fee = indexContext(context).clubFeesByEntry.get(charge.entry.id);
  if (fee) return { clubYear: fee.clubYear, season: fee.season };
  return inferClubYearFromDate(new Date(charge.entry.createdAt));
}

/**
 * The term a charge was for, plus the instant to infer a club year from when no term matches.
 * A missing series/event/pass row falls back to the date rule (never throws), so one bad
 * reference cannot hide a member's whole receipts page.
 */
function resolveTerm(
  charge: ClassifiedCharge,
  context: ReceiptContext,
): { term: ReceiptTerm | null; dateMs: number; clubFee: ClubFeePeriod | null } {
  const index = indexContext(context);
  const { entry } = charge;
  const viaSeries = (seriesId: string | null | undefined): ReceiptTerm | null => {
    const series = seriesId ? index.series.get(seriesId) : undefined;
    return series ? (index.terms.get(series.termId) ?? null) : null;
  };
  const byDate = (ms: number) => termContaining(index, stockholmDate(new Date(ms)));

  switch (entry.reason) {
    case "adhoc":
    case "guest": {
      const event = entry.eventId ? index.events.get(entry.eventId) : undefined;
      const dateMs = event?.startsAt ?? entry.createdAt;
      return { term: viaSeries(event?.seriesId) ?? byDate(dateMs), dateMs, clubFee: null };
    }
    case "pass": {
      const pass = entry.passId ? index.passes.get(entry.passId) : undefined;
      return {
        term: viaSeries(pass?.seriesId) ?? byDate(entry.createdAt),
        dateMs: entry.createdAt,
        clubFee: null,
      };
    }
    case "club_fee": {
      const period = clubFeePeriod(charge, context);
      const term =
        index.termsByStart.find((t) => {
          const resolved = resolveTermMembershipPeriod(t);
          return resolved.clubYear === period.clubYear && resolved.season === period.season;
        }) ?? null;
      return { term, dateMs: entry.createdAt, clubFee: period };
    }
    default:
      return { term: byDate(entry.createdAt), dateMs: entry.createdAt, clubFee: null };
  }
}

export function attributeCharge(
  charge: ClassifiedCharge,
  context: ReceiptContext,
): ChargeAttribution {
  const { term, dateMs, clubFee } = resolveTerm(charge, context);
  const clubYear = term
    ? resolveTermMembershipPeriod(term).clubYear
    : (clubFee?.clubYear ?? inferClubYearFromDate(new Date(dateMs)).clubYear);
  return {
    termId: term?.id ?? null,
    clubYear,
    paidYear: charge.paidAt === null ? null : stockholmYear(charge.paidAt),
  };
}

/** The Stockholm year a charge was created: places excluded (unpaid) charges on calendar years. */
export function chargeYear(charge: ClassifiedCharge): number {
  return stockholmYear(charge.entry.createdAt);
}

export function inPeriod(attribution: ChargeAttribution, ref: ReceiptPeriodRef): boolean {
  switch (ref.kind) {
    case "term":
      return attribution.termId !== null && attribution.termId === ref.key;
    case "club_year":
      return String(attribution.clubYear) === ref.key;
    case "calendar_year":
      return attribution.paidYear !== null && String(attribution.paidYear) === ref.key;
  }
}

const YEAR_KEY = /^\d{4}$/;

/** Validates a `{ kind, key }` from a request. Throws `invalid_period`. */
export function parsePeriodRef(
  kind: string,
  key: string,
  context: ReceiptContext,
): ReceiptPeriodRef {
  if (kind === "term") {
    if (!indexContext(context).terms.has(key)) {
      throw new ReceiptError("invalid_period", `unknown term ${key}`);
    }
    return { kind, key };
  }
  if ((kind === "club_year" || kind === "calendar_year") && YEAR_KEY.test(key)) {
    return { kind, key };
  }
  throw new ReceiptError("invalid_period", `bad period ${kind}:${key}`);
}
