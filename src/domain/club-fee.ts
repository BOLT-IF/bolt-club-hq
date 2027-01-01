import { localParts } from "./recurrence";

export type TermSeason = "fall" | "spring";

function parseYearMonth(startsOn: string): { year: number; month: number } {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(startsOn);
  if (!match) throw new Error(`club-fee: invalid date ${startsOn}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`club-fee: invalid month in ${startsOn}`);
  return { year, month };
}

/** Month 7..12 -> "fall", month 1..6 -> "spring". */
export function inferTermSeason(startsOn: string): TermSeason {
  const { month } = parseYearMonth(startsOn);
  return month >= 7 ? "fall" : "spring";
}

/** Fall Y and Spring Y+1 share clubYear Y (e.g. Fall 2026 + Spring 2027 -> 2026). */
export function inferClubYear(startsOn: string, season?: TermSeason): number {
  const { year } = parseYearMonth(startsOn);
  const resolvedSeason = season ?? inferTermSeason(startsOn);
  return resolvedSeason === "fall" ? year : year - 1;
}

/** Infers membership year and season at `now` using Stockholm local date. */
export function inferClubYearFromDate(now: Date): { clubYear: number; season: TermSeason } {
  const { date } = localParts(now);
  const season = inferTermSeason(date);
  return { clubYear: inferClubYear(date, season), season };
}

/** Resolves a term's membership period, including Spring terms stored under their calendar year. */
export function resolveTermMembershipPeriod(t: {
  startsOn: string;
  season?: TermSeason | null;
  clubYear?: number | null;
}): { season: TermSeason; clubYear: number } {
  const dateSeason = inferTermSeason(t.startsOn);
  const season = t.season ?? dateSeason;
  const inferredYear = inferClubYear(t.startsOn, season);
  // Spring 2027 may be stored as 2027, the second year of the 2026/2027 membership year.
  const usesSpringCalendarYear =
    season === "spring" && dateSeason === "spring" && t.clubYear === inferredYear + 1;
  const clubYear = usesSpringCalendarYear ? inferredYear : (t.clubYear ?? inferredYear);
  return { season, clubYear };
}

/** The calendar year a club-fee season falls in: fall Y, spring Y+1. */
export function clubFeeSeasonYear(clubYear: number, season: TermSeason): number {
  return season === "fall" ? clubYear : clubYear + 1;
}

export function clubFeeSeasonLabel(clubYear: number, season: TermSeason): string {
  return `${season === "fall" ? "Fall" : "Spring"} ${String(clubFeeSeasonYear(clubYear, season))}`;
}

export function formatClubYear(clubYear: number): string {
  return `${String(clubYear)}/${String(clubYear + 1)}`;
}

export function isClubYear(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2000 && value <= 2100;
}

/** The shared PWA preview and persisted draft fields always use the start date. */
export function termFromStart(startsOn: string) {
  const period = resolveTermMembershipPeriod({ startsOn });
  return { ...period, name: clubFeeSeasonLabel(period.clubYear, period.season) };
}
