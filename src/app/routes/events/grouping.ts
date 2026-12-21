import type { EventDetail } from "../../api/events";

const STOCKHOLM_TZ = "Europe/Stockholm";

const datePartsFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: STOCKHOLM_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const monthLabelFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: STOCKHOLM_TZ,
  month: "long",
  year: "numeric",
});

export interface EventGroup {
  readonly key: string;
  readonly label: string;
  readonly events: readonly EventDetail[];
}

export interface GroupedEvents {
  readonly visibleGroups: readonly EventGroup[];
  readonly laterGroups: readonly EventGroup[];
  readonly laterCount: number;
}

interface StockholmDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly isoDate: string;
  readonly monthKey: string;
}

function stockholmDateParts(date: Date): StockholmDateParts {
  let yearStr = "";
  let monthStr = "";
  let dayStr = "";
  for (const part of datePartsFormatter.formatToParts(date)) {
    if (part.type === "year") yearStr = part.value;
    else if (part.type === "month") monthStr = part.value;
    else if (part.type === "day") dayStr = part.value;
  }
  return {
    year: Number(yearStr),
    month: Number(monthStr),
    day: Number(dayStr),
    isoDate: `${yearStr}-${monthStr}-${dayStr}`,
    monthKey: `${yearStr}-${monthStr}`,
  };
}

function addCalendarDays(year: number, month: number, day: number, deltaDays: number): string {
  return new Date(Date.UTC(year, month - 1, day + deltaDays)).toISOString().slice(0, 10);
}

export function groupUpcomingEvents(events: readonly EventDetail[], now: Date): GroupedEvents {
  if (events.length === 0) {
    return { visibleGroups: [], laterGroups: [], laterCount: 0 };
  }

  const today = stockholmDateParts(now);
  const utcDay = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
  const isoWeekday = ((utcDay + 6) % 7) + 1;
  const daysToSunday = 7 - isoWeekday;

  const thisWeekEnd = addCalendarDays(today.year, today.month, today.day, daysToSunday);
  const nextWeekEnd = addCalendarDays(today.year, today.month, today.day, daysToSunday + 7);

  const thisWeek: EventDetail[] = [];
  const nextWeek: EventDetail[] = [];
  const laterByMonth = new Map<string, { label: string; events: EventDetail[] }>();

  for (const event of events) {
    const start = new Date(event.startsAt);
    const parts = stockholmDateParts(start);
    if (parts.isoDate <= thisWeekEnd) {
      thisWeek.push(event);
    } else if (parts.isoDate <= nextWeekEnd) {
      nextWeek.push(event);
    } else {
      let bucket = laterByMonth.get(parts.monthKey);
      if (!bucket) {
        bucket = { label: monthLabelFormatter.format(start), events: [] };
        laterByMonth.set(parts.monthKey, bucket);
      }
      bucket.events.push(event);
    }
  }

  const laterMonthBuckets: EventGroup[] = [...laterByMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, bucket]) => ({
      key,
      label: bucket.label,
      events: bucket.events,
    }));

  let visibleGroups: EventGroup[];
  let laterGroups: EventGroup[];

  if (thisWeek.length + nextWeek.length > 0) {
    visibleGroups = [];
    if (thisWeek.length > 0) {
      visibleGroups.push({ key: "this-week", label: "This Week", events: thisWeek });
    }
    if (nextWeek.length > 0) {
      visibleGroups.push({ key: "next-week", label: "Next Week", events: nextWeek });
    }
    laterGroups = laterMonthBuckets;
  } else {
    visibleGroups = laterMonthBuckets.slice(0, 1);
    laterGroups = laterMonthBuckets.slice(1);
  }

  const laterCount = laterGroups.reduce((sum, g) => sum + g.events.length, 0);
  return { visibleGroups, laterGroups, laterCount };
}

export function filterByPassSeries(
  events: readonly EventDetail[],
  myPassSeriesIds: ReadonlySet<string>,
): EventDetail[] {
  return events.filter((e) => e.seriesId !== null && myPassSeriesIds.has(e.seriesId));
}
