import { describe, expect, it } from "vitest";

import type { EventDetail } from "../../api/events";
import { filterByPassSeries, groupUpcomingEvents } from "./grouping";

function makeEvent(id: string, startsAt: string, over: Partial<EventDetail> = {}): EventDetail {
  return {
    id,
    slug: id,
    seriesId: "ser_1",
    kind: "series",
    title: `Event ${id}`,
    format: "Mixed Doubles",
    startsAt,
    endsAt: startsAt,
    location: "Hall X",
    capacity: 12,
    adhocFee: 0,
    maxGuestsPerMember: 1,
    rsvpCloseAt: startsAt,
    allocationMode: "tiered",
    status: "scheduled",
    readOnly: false,
    ...over,
  };
}

describe("groupUpcomingEvents", () => {
  it("returns empty groups for an empty list", () => {
    const grouped = groupUpcomingEvents([], new Date("2027-03-08T10:00:00.000Z"));
    expect(grouped).toEqual({ visibleGroups: [], laterGroups: [], laterCount: 0 });
  });

  it("groups Monday through Sunday into This Week, following week into Next Week, and remaining into month buckets", () => {
    // Monday 2027-03-08 10:00 UTC (11:00 CET) -> This Week ends Sun 2027-03-14, Next Week ends Sun 2027-03-21
    const now = new Date("2027-03-08T10:00:00.000Z");
    const events = [
      makeEvent("mon", "2027-03-08T18:00:00.000Z"),
      makeEvent("sun_late_cet", "2027-03-14T22:30:00.000Z"), // 23:30 CET Sun 14 Mar
      makeEvent("next_mon_early_cet", "2027-03-14T23:15:00.000Z"), // 00:15 CET Mon 15 Mar
      makeEvent("next_sun", "2027-03-21T18:00:00.000Z"),
      makeEvent("late_mar", "2027-03-25T18:00:00.000Z"),
      makeEvent("apr_1", "2027-04-01T18:00:00.000Z"),
      makeEvent("apr_2", "2027-04-15T18:00:00.000Z"),
      makeEvent("may_1", "2027-05-06T18:00:00.000Z"),
    ];

    const grouped = groupUpcomingEvents(events, now);
    expect(
      grouped.visibleGroups.map((g) => ({
        key: g.key,
        label: g.label,
        ids: g.events.map((e) => e.id),
      })),
    ).toEqual([
      { key: "this-week", label: "This Week", ids: ["mon", "sun_late_cet"] },
      { key: "next-week", label: "Next Week", ids: ["next_mon_early_cet", "next_sun"] },
    ]);
    expect(
      grouped.laterGroups.map((g) => ({
        key: g.key,
        label: g.label,
        ids: g.events.map((e) => e.id),
      })),
    ).toEqual([
      { key: "2027-03", label: "March 2027", ids: ["late_mar"] },
      { key: "2027-04", label: "April 2027", ids: ["apr_1", "apr_2"] },
      { key: "2027-05", label: "May 2027", ids: ["may_1"] },
    ]);
    expect(grouped.laterCount).toBe(4);
  });

  it("handles Sunday night Stockholm boundaries accurately", () => {
    // 2027-03-14T22:30Z is Sunday 23:30 CET
    const sunNight = new Date("2027-03-14T22:30:00.000Z");
    const events = [
      makeEvent("sun_2345", "2027-03-14T22:45:00.000Z"), // Sunday 23:45 CET
      makeEvent("mon_0015", "2027-03-14T23:15:00.000Z"), // Monday 00:15 CET
    ];
    const onSunday = groupUpcomingEvents(events, sunNight);
    expect(onSunday.visibleGroups.map((g) => [g.label, g.events.map((e) => e.id)])).toEqual([
      ["This Week", ["sun_2345"]],
      ["Next Week", ["mon_0015"]],
    ]);

    // 45 minutes later: 2027-03-14T23:15Z is Monday 00:15 CET -> new ISO week started
    const monMorning = new Date("2027-03-14T23:15:00.000Z");
    const onMonday = groupUpcomingEvents(
      [makeEvent("mon_1900", "2027-03-15T18:00:00.000Z")],
      monMorning,
    );
    expect(onMonday.visibleGroups.map((g) => [g.label, g.events.map((e) => e.id)])).toEqual([
      ["This Week", ["mon_1900"]],
    ]);
  });

  it("handles DST spring-forward week in Europe/Stockholm (2027-03-28)", () => {
    // Monday 2027-03-22 (CET UTC+1); Sunday 2027-03-28 switches to CEST (UTC+2) at 01:00 UTC.
    const now = new Date("2027-03-22T10:00:00.000Z");
    const events = [
      makeEvent("sun_2330_cest", "2027-03-28T21:30:00.000Z"), // 23:30 CEST Sun 28 Mar -> This Week
      makeEvent("mon_0030_cest", "2027-03-28T22:30:00.000Z"), // 00:30 CEST Mon 29 Mar -> Next Week
      makeEvent("sun_apr4_cest", "2027-04-04T21:30:00.000Z"), // 23:30 CEST Sun 4 Apr -> Next Week
      makeEvent("mon_apr5_cest", "2027-04-04T22:30:00.000Z"), // 00:30 CEST Mon 5 Apr -> Later (April 2027)
    ];

    const grouped = groupUpcomingEvents(events, now);
    expect(grouped.visibleGroups.map((g) => [g.label, g.events.map((e) => e.id)])).toEqual([
      ["This Week", ["sun_2330_cest"]],
      ["Next Week", ["mon_0030_cest", "sun_apr4_cest"]],
    ]);
    expect(grouped.laterGroups.map((g) => [g.key, g.label, g.events.map((e) => e.id)])).toEqual([
      ["2027-04", "April 2027", ["mon_apr5_cest"]],
    ]);
    expect(grouped.laterCount).toBe(1);
  });

  it("auto-surfaces the earliest upcoming month when This Week and Next Week are empty", () => {
    const now = new Date("2027-01-10T10:00:00.000Z");
    const events = [
      makeEvent("mar_1", "2027-03-11T18:00:00.000Z"),
      makeEvent("mar_2", "2027-03-18T18:00:00.000Z"),
      makeEvent("apr_1", "2027-04-08T18:00:00.000Z"),
      makeEvent("may_1", "2027-05-06T18:00:00.000Z"),
    ];

    const grouped = groupUpcomingEvents(events, now);
    expect(grouped.visibleGroups.map((g) => [g.key, g.label, g.events.map((e) => e.id)])).toEqual([
      ["2027-03", "March 2027", ["mar_1", "mar_2"]],
    ]);
    expect(grouped.laterGroups.map((g) => [g.key, g.label, g.events.map((e) => e.id)])).toEqual([
      ["2027-04", "April 2027", ["apr_1"]],
      ["2027-05", "May 2027", ["may_1"]],
    ]);
    expect(grouped.laterCount).toBe(2);
  });
});

describe("filterByPassSeries", () => {
  it("keeps only events whose non-null seriesId is in myPassSeriesIds", () => {
    const events = [
      makeEvent("a", "2027-03-11T18:00:00.000Z", { seriesId: "ser_1" }),
      makeEvent("b", "2027-03-12T18:00:00.000Z", { seriesId: "ser_2" }),
      makeEvent("c", "2027-03-13T18:00:00.000Z", { seriesId: null, kind: "member_oneoff" }),
      makeEvent("d", "2027-03-14T18:00:00.000Z", { seriesId: "ser_3" }),
    ];

    expect(filterByPassSeries(events, new Set(["ser_1", "ser_3"])).map((e) => e.id)).toEqual([
      "a",
      "d",
    ]);
    expect(filterByPassSeries(events, new Set())).toEqual([]);
  });
});
