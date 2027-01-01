import { describe, expect, it } from "vitest";

import {
  CAPTAIN_EDITABLE_FIELDS,
  parseCaptainIds,
  parseClone,
  parseInvitationPatch,
  parseSeriesCreate,
  parseSeriesPatch,
  parseTermCreate,
  parseTermPatch,
} from "./validate";

const validSeries = {
  termId: "t1",
  name: "Thursday XD",
  format: "Mixed Doubles",
  weekday: 4,
  startTime: "19:00",
  durationMin: 90,
  capacity: 16,
  passPrice: 1800,
  adhocFee: 120,
};

describe("term input", () => {
  it("fee contract accepts only matching cached PWA pairs without passing them through", () => {
    const data = { name: "Spring", startsOn: "2027-01-01", endsOn: "2027-06-30" };
    const cached = { ...data, season: "spring", clubYear: 2026 };
    for (const parse of [parseTermCreate, parseClone]) {
      expect(parse(cached)).toEqual({ ok: true, value: data });
      expect(parse({ ...cached, clubYear: 2027 }).ok).toBe(false);
      expect(parse({ ...cached, season: "fall" }).ok).toBe(false);
    }
    expect(parseTermPatch(cached).ok).toBe(false);
  });
  it("fee contract bounds start dates on every write", () => {
    for (const parse of [parseTermCreate, parseClone, parseTermPatch]) {
      const data = { name: "x", endsOn: "2102-01-01" };
      for (const startsOn of ["2000-06-30", "2101-07-01"])
        expect(parse({ ...data, startsOn }).ok).toBe(false);
      for (const startsOn of ["2000-07-01", "2101-06-30"])
        expect(parse({ ...data, startsOn }).ok).toBe(true);
    }
  });
  it("accepts a name and a real date range", () => {
    const parsed = parseTermCreate({
      name: "Spring 2027",
      startsOn: "2027-01-11",
      endsOn: "2027-06-24",
    });
    expect(parsed.ok).toBe(true);
  });

  it("rejects impossible dates, reversed ranges and blank names", () => {
    expect(parseTermCreate({ name: "x", startsOn: "2027-02-30", endsOn: "2027-06-01" }).ok).toBe(
      false,
    );
    expect(parseTermCreate({ name: "x", startsOn: "2027-06-02", endsOn: "2027-06-01" }).ok).toBe(
      false,
    );
    expect(parseTermCreate({ name: "  ", startsOn: "2027-01-01", endsOn: "2027-06-01" }).ok).toBe(
      false,
    );
    expect(parseTermCreate(null).ok).toBe(false);
  });

  it.each([{ season: "fall" }, { clubYear: 2027 }])(
    "rejects a client-supplied fee period on create, edit and clone (%o)",
    (override) => {
      const term = { name: "Spring", startsOn: "2027-01-11", endsOn: "2027-06-24", ...override };
      expect(parseTermCreate(term).ok).toBe(false);
      expect(parseTermPatch(term).ok).toBe(false);
      expect(parseClone(term).ok).toBe(false);
    },
  );

  it("accepts a known status and rejects unknown values and fields", () => {
    expect(parseTermPatch({ status: "open_for_passes" }).ok).toBe(true);
    expect(parseTermPatch({ status: "archived" }).ok).toBe(false);
    expect(parseTermPatch({ nope: 1 }).ok).toBe(false);
  });
});

describe("series input", () => {
  it("applies the plan defaults: 1 guest per member, RSVP closes 24h before", () => {
    const parsed = parseSeriesCreate(validSeries);
    expect(parsed.ok && parsed.value.maxGuestsDefault).toBe(1);
    expect(parsed.ok && parsed.value.rsvpCloseOffsetMin).toBe(1440);
  });

  it("keeps money as whole kronor: floats and negatives are rejected", () => {
    expect(parseSeriesCreate({ ...validSeries, passPrice: 1800.5 }).ok).toBe(false);
    expect(parseSeriesCreate({ ...validSeries, adhocFee: -1 }).ok).toBe(false);
  });

  it("weekday is ISO 1 (Monday) to 7 (Sunday); time is HH:MM", () => {
    expect(parseSeriesCreate({ ...validSeries, weekday: 0 }).ok).toBe(false);
    expect(parseSeriesCreate({ ...validSeries, weekday: 8 }).ok).toBe(false);
    expect(parseSeriesCreate({ ...validSeries, weekday: 7 }).ok).toBe(true);
    expect(parseSeriesCreate({ ...validSeries, startTime: "7pm" }).ok).toBe(false);
    expect(parseSeriesCreate({ ...validSeries, startTime: "24:00" }).ok).toBe(false);
  });

  it("rejects an unknown format and a zero capacity", () => {
    expect(parseSeriesCreate({ ...validSeries, format: "invalid" }).ok).toBe(false);
    expect(parseSeriesCreate({ ...validSeries, capacity: 0 }).ok).toBe(false);
  });

  it("a patch takes the override flag and never a term change", () => {
    expect(parseSeriesPatch({ capacity: 10, overrideCapBelowSold: true }).ok).toBe(true);
    expect(parseSeriesPatch({ termId: "t2" }).ok).toBe(false);
  });

  it("captains may edit only operational fields", () => {
    expect([...CAPTAIN_EDITABLE_FIELDS].sort()).toEqual(
      ["autoPromoteCutoffMin", "location", "maxGuestsDefault", "rsvpCloseOffsetMin"].sort(),
    );
  });

  it("validates optional per-series autoPromoteCutoffMin (0..10080 or null)", () => {
    const okNum = parseSeriesCreate({ ...validSeries, autoPromoteCutoffMin: 60 });
    expect(okNum.ok && okNum.value.autoPromoteCutoffMin).toBe(60);
    const okNull = parseSeriesPatch({ autoPromoteCutoffMin: null });
    expect(okNull.ok && okNull.value.autoPromoteCutoffMin).toBeNull();
    expect(parseSeriesCreate({ ...validSeries, autoPromoteCutoffMin: -1 }).ok).toBe(false);
    expect(parseSeriesCreate({ ...validSeries, autoPromoteCutoffMin: 10081 }).ok).toBe(false);
  });
});

describe("captain ids", () => {
  it("takes a list of ids, dropping duplicates", () => {
    const parsed = parseCaptainIds({ memberIds: ["a", "b", "a"] });
    expect(parsed.ok && parsed.value).toEqual(["a", "b"]);
  });

  it("rejects a non-list", () => {
    expect(parseCaptainIds({ memberIds: "a" }).ok).toBe(false);
    expect(parseCaptainIds({}).ok).toBe(false);
  });
});

describe("clone input", () => {
  it("needs the new term's dates; the name is optional", () => {
    const parsed = parseClone({ startsOn: "2027-07-05", endsOn: "2027-12-20" });
    expect(parsed.ok && parsed.value.name).toBeUndefined();
    expect(parseClone({ name: "Autumn", startsOn: "2027-07-05", endsOn: "2027-12-20" }).ok).toBe(
      true,
    );
  });

  it("rejects a missing or reversed range", () => {
    expect(parseClone({ name: "Autumn" }).ok).toBe(false);
    expect(parseClone({ startsOn: "2027-12-20", endsOn: "2027-07-05" }).ok).toBe(false);
  });
});

describe("invitation patch (S15.2)", () => {
  it("accepts discrete add/remove lists and deduplicates ids", () => {
    const addOnly = parseInvitationPatch({ add: ["m1", "m2", "m1"] });
    expect(addOnly.ok && addOnly.value).toEqual({ add: ["m1", "m2"], remove: [] });

    const both = parseInvitationPatch({ add: ["m1"], remove: ["m2", "m2"] });
    expect(both.ok && both.value).toEqual({ add: ["m1"], remove: ["m2"] });
  });

  it("rejects empty patches, overlapping add/remove ids, unknown fields, and invalid items", () => {
    expect(parseInvitationPatch({}).ok).toBe(false);
    expect(parseInvitationPatch({ add: [], remove: [] }).ok).toBe(false);
    expect(parseInvitationPatch({ add: ["m1"], remove: ["m1"] }).ok).toBe(false);
    expect(parseInvitationPatch({ add: ["m1"], extra: true }).ok).toBe(false);
    expect(parseInvitationPatch({ add: [""] }).ok).toBe(false);
    expect(parseInvitationPatch({ add: ["  "] }).ok).toBe(false);
    expect(parseInvitationPatch(null).ok).toBe(false);
  });
});
