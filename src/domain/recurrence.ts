/**
 * Weekly recurrence for term series (PLAN §5.1 Series, §11.5). Pure: no I/O, no clock.
 *
 * Series times are wall-clock times in the club's zone (Europe/Stockholm). Each
 * occurrence is resolved to a UTC instant on its own date through `Intl`, so 19:00
 * stays 19:00 local on both sides of a DST shift. `rsvpCloseAt` and `endsAt` are
 * absolute offsets from the start in minutes (PLAN §11.5), not local-time maths.
 */

import {
  CLUB_TIME_ZONE,
  DAY_MS,
  dateToDayMs,
  dayMsToDate,
  isoWeekday,
  localParts,
  zonedTimeToUtc,
  type LocalParts,
} from "./stockholm";

export { CLUB_TIME_ZONE, isoWeekday, localParts, zonedTimeToUtc, type LocalParts };

const MINUTE_MS = 60_000;

export interface WeeklyRule {
  /** First and last calendar day of the term, inclusive, `YYYY-MM-DD`. */
  readonly startsOn: string;
  readonly endsOn: string;
  /** ISO weekday, Monday = 1. */
  readonly weekday: number;
  /** Local `HH:MM`. */
  readonly startTime: string;
  readonly durationMin: number;
  readonly rsvpCloseOffsetMin: number;
  readonly skipDates?: readonly string[];
  readonly timeZone?: string;
}

export interface Occurrence {
  /** Local calendar date: the occurrence's identity within its series. */
  readonly date: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly rsvpCloseAt: Date;
}

/** Instants for one occurrence. Exposed so occurrence edits use the same maths. */
export function occurrenceAt(
  date: string,
  startTime: string,
  durationMin: number,
  rsvpCloseOffsetMin: number,
  timeZone = CLUB_TIME_ZONE,
): Occurrence {
  const startsAt = zonedTimeToUtc(date, startTime, timeZone);
  const start = startsAt.getTime();
  return {
    date,
    startsAt,
    endsAt: new Date(start + durationMin * MINUTE_MS),
    rsvpCloseAt: new Date(start - rsvpCloseOffsetMin * MINUTE_MS),
  };
}

/** Every `weekday` from `startsOn` to `endsOn` inclusive, minus skip-dates, oldest first. */
export function weeklyOccurrences(rule: WeeklyRule): Occurrence[] {
  const skip = new Set(rule.skipDates ?? []);
  const last = dateToDayMs(rule.endsOn);
  let day = dateToDayMs(rule.startsOn);
  const firstWeekday = isoWeekday(rule.startsOn);
  day += ((rule.weekday - firstWeekday + 7) % 7) * DAY_MS;
  const out: Occurrence[] = [];
  for (; day <= last; day += 7 * DAY_MS) {
    const date = dayMsToDate(day);
    if (skip.has(date)) continue;
    out.push(
      occurrenceAt(date, rule.startTime, rule.durationMin, rule.rsvpCloseOffsetMin, rule.timeZone),
    );
  }
  return out;
}
