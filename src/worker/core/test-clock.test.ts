import { describe, expect, it } from "vitest";

import { TEST_NOW_HEADER, testNowFromRequest } from "./test-clock";

const withHeader = (value: string) =>
  new Request("https://example.test/api/v1/events", {
    headers: { [TEST_NOW_HEADER]: value },
  });

describe("test clock override", () => {
  it("is accepted when ENV is test", () => {
    expect(testNowFromRequest({ ENV: "test" }, withHeader("2027-03-28T18:59:59Z"))).toEqual(
      new Date("2027-03-28T18:59:59Z"),
    );
  });

  it("is rejected when ENV is dev", () => {
    expect(() => testNowFromRequest({ ENV: "dev" }, withHeader("2027-03-28T18:59:59Z"))).toThrow(
      /ENV=test/,
    );
  });

  it("is rejected when ENV is production", () => {
    expect(() =>
      testNowFromRequest({ ENV: "production" }, withHeader("2027-03-28T18:59:59Z")),
    ).toThrow(/ENV=test/);
  });

  it("is ignored when no header is sent", () => {
    expect(testNowFromRequest({ ENV: "dev" }, new Request("https://example.test/"))).toBeNull();
  });

  it("rejects a non-ISO value instead of falling back to real time", () => {
    expect(() => testNowFromRequest({ ENV: "test" }, withHeader("not a date"))).toThrow(/ISO-8601/);
  });
});
