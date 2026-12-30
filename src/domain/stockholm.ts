/**
 * Shared Europe/Stockholm wall-clock helpers (F-I1-014 / #190). Pure: no I/O, no clock.
 *
 * All server and client code uses this single implementation so DST transitions
 * (repeated autumn hour → first/CEST occurrence; skipped spring hour → shifted forward)
 * resolve identically everywhere.
 */

export const CLUB_TIME_ZONE = "Europe/Stockholm";

const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;

export interface LocalParts {
  /** `YYYY-MM-DD` */
  readonly date: string;
  /** `HH:MM`, 24 h */
  readonly time: string;
  /** ISO weekday, Monday = 1 … Sunday = 7 */
  readonly weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

export const pad2 = (n: number) => String(n).padStart(2, "0");

function parseDate(date: string): { y: number; m: number; d: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`stockholm: bad date ${date}`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    m < 1 ||
    m > 12 ||
    d < 1 ||
    d > 31 ||
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw new Error(`stockholm: invalid calendar date ${date}`);
  }
  return { y, m, d };
}

function parseTime(time: string): { h: number; min: number } {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) throw new Error(`stockholm: bad time ${time}`);
  const h = Number(match[1]);
  const min = Number(match[2]);
  if (h > 23 || min > 59) {
    throw new Error(`stockholm: invalid time ${time}`);
  }
  return { h, min };
}

/** Calendar date ↔ epoch-day maths in UTC: no zone, no DST. */
export const dateToDayMs = (date: string): number => {
  const { y, m, d } = parseDate(date);
  return Date.UTC(y, m - 1, d);
};

export const dayMsToDate = (ms: number): string => {
  const day = new Date(ms);
  return `${String(day.getUTCFullYear())}-${pad2(day.getUTCMonth() + 1)}-${pad2(day.getUTCDate())}`;
};

/** ISO weekday (Monday = 1) of a calendar date. */
export function isoWeekday(date: string): number {
  const js = new Date(dateToDayMs(date)).getUTCDay();
  return js === 0 ? 7 : js;
}

/** Wall-clock date, time and weekday of `instant` in `timeZone`. */
export function localParts(instant: Date, timeZone = CLUB_TIME_ZONE): LocalParts {
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  const date = `${parts.year ?? ""}-${parts.month ?? ""}-${parts.day ?? ""}`;
  return { date, time: `${parts.hour ?? ""}:${parts.minute ?? ""}`, weekday: isoWeekday(date) };
}

/** Zone offset (local minus UTC) in minutes at `ms`. */
function offsetMin(ms: number, timeZone: string): number {
  const { date, time } = localParts(new Date(ms), timeZone);
  const { h, min } = parseTime(time);
  const asUtc = dateToDayMs(date) + (h * 60 + min) * MINUTE_MS;
  return Math.round((asUtc - Math.floor(ms / MINUTE_MS) * MINUTE_MS) / MINUTE_MS);
}

/**
 * The UTC instant of wall-clock `date` `time` in `timeZone`.
 * - Repeated hour (autumn): the first one, i.e. summer time.
 * - Skipped hour (spring): moved forward by the gap, so 02:30 becomes 03:30.
 */
export function zonedTimeToUtc(date: string, time: string, timeZone = CLUB_TIME_ZONE): Date {
  const { h, min } = parseTime(time);
  const localMs = dateToDayMs(date) + (h * 60 + min) * MINUTE_MS;
  const before = offsetMin(localMs - DAY_MS, timeZone);
  const after = offsetMin(localMs + DAY_MS, timeZone);
  for (const off of [Math.max(before, after), Math.min(before, after)]) {
    const candidate = localMs - off * MINUTE_MS;
    if (offsetMin(candidate, timeZone) === off) return new Date(candidate);
  }
  return new Date(localMs - before * MINUTE_MS);
}

/** The club-local calendar date (`YYYY-MM-DD`) of `instant`. */
export function stockholmDate(instant: Date): string {
  return localParts(instant, CLUB_TIME_ZONE).date;
}

/** `"2027-03-12"` + `"19:00"` club time → UTC ISO string. */
export function stockholmToUtc(date: string, time: string): string {
  return zonedTimeToUtc(date, time, CLUB_TIME_ZONE).toISOString();
}

/** UTC ISO string → `"YYYY-MM-DDTHH:mm"` in `Europe/Stockholm` for `<input type="datetime-local">`. */
export function utcToStockholmInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const { date, time } = localParts(d, CLUB_TIME_ZONE);
  return `${date}T${time}`;
}

/** `"YYYY-MM-DDTHH:mm"` (or with `:ss`) in `Europe/Stockholm` → UTC ISO string, or `null` if invalid. */
export function stockholmInputToUtc(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const [, date, time, sec] = match;
  if (!date || !time) return null;
  if (sec !== undefined && Number(sec) > 59) return null;
  try {
    return stockholmToUtc(date, time);
  } catch {
    return null;
  }
}

/** UTC ISO instant of 00:00 Stockholm time on `day` (`YYYY-MM-DD`). */
export function stockholmDayStartUtc(day: string): string {
  return zonedTimeToUtc(day, "00:00", CLUB_TIME_ZONE).toISOString();
}
