import { describe, expect, it } from "vitest";

import { zonedTimeToUtc } from "../../../../domain/recurrence";
import { stockholmInputToUtc, stockholmToUtc, utcToStockholmInput } from "./stockholm";

describe("stockholm client helpers agree with server zonedTimeToUtc (#190)", () => {
  it("resolves the repeated autumn fall-back hour (02:30) to the first occurrence, matching series generation", () => {
    expect(stockholmToUtc("2027-10-31", "02:30")).toBe(
      zonedTimeToUtc("2027-10-31", "02:30").toISOString(),
    );
    expect(stockholmToUtc("2026-10-25", "02:30")).toBe(
      zonedTimeToUtc("2026-10-25", "02:30").toISOString(),
    );
    expect(stockholmInputToUtc("2027-10-31T02:30")).toBe("2027-10-31T00:30:00.000Z");
    expect(stockholmInputToUtc("2026-10-25T02:30")).toBe("2026-10-25T00:30:00.000Z");
  });

  it("moves the skipped spring-forward hour (02:30) forward, matching server", () => {
    expect(stockholmToUtc("2027-03-28", "02:30")).toBe(
      zonedTimeToUtc("2027-03-28", "02:30").toISOString(),
    );
    expect(stockholmToUtc("2027-03-28", "02:30")).toBe("2027-03-28T01:30:00.000Z");
  });

  it("formats UTC instants to datetime-local Stockholm strings", () => {
    expect(utcToStockholmInput("2027-01-14T18:00:00.000Z")).toBe("2027-01-14T19:00");
    expect(utcToStockholmInput("2027-06-17T17:00:00.000Z")).toBe("2027-06-17T19:00");
    expect(utcToStockholmInput("invalid")).toBe("");
  });
});
