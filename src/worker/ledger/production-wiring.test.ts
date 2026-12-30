import { describe, expect, it } from "vitest";

/** Ledger production code must remain independent of test support. */
const sources = import.meta.glob<string>(["./*.ts", "!./*.test.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("ledger production wiring", () => {
  it("has production sources to check", () => {
    expect(Object.keys(sources)).toEqual(expect.arrayContaining(["./service.ts", "./routes.ts"]));
  });

  it("no production source imports the test support fakes", () => {
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/test-support|FakeCharge|FakeReverse/);
    }
  });
});
