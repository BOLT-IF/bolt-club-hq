import { CLUB_TIME_ZONE, stockholmDate } from "../../../domain/stockholm";
import type { EventDetail } from "../../api/events";

const monthLabelFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: CLUB_TIME_ZONE,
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

function addCalendarDays(day: Date, deltaDays: number): string {
  const shifted = new Date(day);
  shifted.setUTCDate(day.getUTCDate() + deltaDays);
  return shifted.toISOString().slice(0, 10);
}

export function groupUpcomingEvents(events: readonly EventDetail[], now: Date): GroupedEvents {
  if (events.length === 0) {
    return { visibleGroups: [], laterGroups: [], laterCount: 0 };
  }

  const today = new Date(`${stockholmDate(now)}T00:00:00Z`);
  const isoWeekday = ((today.getUTCDay() + 6) % 7) + 1;
  const daysToSunday = 7 - isoWeekday;

  const thisWeekEnd = addCalendarDays(today, daysToSunday);
  const nextWeekEnd = addCalendarDays(today, daysToSunday + 7);

  const thisWeek: EventDetail[] = [];
  const nextWeek: EventDetail[] = [];
  const laterByMonth = new Map<string, { label: string; events: EventDetail[] }>();

  for (const event of events) {
    const start = new Date(event.startsAt);
    const date = stockholmDate(start);
    if (date <= thisWeekEnd) {
      thisWeek.push(event);
    } else if (date <= nextWeekEnd) {
      nextWeek.push(event);
    } else {
      const month = date.slice(0, 7);
      let bucket = laterByMonth.get(month);
      if (!bucket) {
        bucket = { label: monthLabelFormatter.format(start), events: [] };
        laterByMonth.set(month, bucket);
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
