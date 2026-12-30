import { describe, expect, it } from "vitest";

import { stockholmInputToUtc, stockholmToUtc } from "./stockholm";

describe("stockholm date/time validation", () => {
  it("converts valid Stockholm inputs including DST transitions", () => {
    expect(stockholmInputToUtc("2027-03-12T19:00")).toBe("2027-03-12T18:00:00.000Z");
    expect(stockholmInputToUtc("2027-07-12T19:00")).toBe("2027-07-12T17:00:00.000Z");
  });

  it("returns null instead of silently rolling over impossible calendar dates or times", () => {
    expect(stockholmInputToUtc("2027-02-29T19:00")).toBeNull();
    expect(stockholmInputToUtc("2027-02-31T19:00")).toBeNull();
    expect(stockholmInputToUtc("2027-04-31T19:00")).toBeNull();
    expect(stockholmInputToUtc("2027-13-01T19:00")).toBeNull();
    expect(stockholmInputToUtc("2027-03-12T25:00")).toBeNull();
    expect(stockholmInputToUtc("2027-03-12T19:60")).toBeNull();
    expect(stockholmInputToUtc("2027-03-12T19:00:60")).toBeNull();
  });

  it("throws on invalid date/time passed directly to stockholmToUtc", () => {
    expect(() => stockholmToUtc("2027-02-31", "19:00")).toThrow(/invalid calendar date/i);
    expect(() => stockholmToUtc("2027-03-12", "24:00")).toThrow(/invalid time/i);
  });
});
