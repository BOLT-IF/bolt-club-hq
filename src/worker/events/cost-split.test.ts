import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { splitTotalCost, type CostSplit } from "./cost-split";

describe("splitTotalCost — fixed cases", () => {
  it.each<{ totalSek: number; attendees: number; expected: CostSplit }>([
    {
      totalSek: 200,
      attendees: 15,
      expected: { attendees: 15, shareSek: 14, collectedSek: 210, surplusSek: 10 },
    },
    {
      totalSek: 200,
      attendees: 8,
      expected: { attendees: 8, shareSek: 25, collectedSek: 200, surplusSek: 0 },
    },
    {
      totalSek: 200,
      attendees: 1,
      expected: { attendees: 1, shareSek: 200, collectedSek: 200, surplusSek: 0 },
    },
    {
      totalSek: 200,
      attendees: 0,
      expected: { attendees: 0, shareSek: 0, collectedSek: 0, surplusSek: 0 },
    },
    {
      totalSek: 0,
      attendees: 5,
      expected: { attendees: 5, shareSek: 0, collectedSek: 0, surplusSek: 0 },
    },
    {
      totalSek: 0,
      attendees: 0,
      expected: { attendees: 0, shareSek: 0, collectedSek: 0, surplusSek: 0 },
    },
  ])("splitTotalCost($totalSek, $attendees) = $expected", ({ totalSek, attendees, expected }) => {
    expect(splitTotalCost(totalSek, attendees)).toEqual(expected);
  });
});

describe("splitTotalCost — invalid inputs", () => {
  it.each<{ label: string; totalSek: number; attendees: number }>([
    { label: "negative totalSek", totalSek: -1, attendees: 5 },
    { label: "negative attendees", totalSek: 200, attendees: -1 },
    { label: "float totalSek", totalSek: 200.5, attendees: 4 },
    { label: "float attendees", totalSek: 200, attendees: 3.2 },
    { label: "NaN totalSek", totalSek: Number.NaN, attendees: 4 },
    { label: "NaN attendees", totalSek: 200, attendees: Number.NaN },
    { label: "Infinity totalSek", totalSek: Number.POSITIVE_INFINITY, attendees: 4 },
    { label: "Infinity attendees", totalSek: 200, attendees: Number.POSITIVE_INFINITY },
    { label: "-Infinity totalSek", totalSek: Number.NEGATIVE_INFINITY, attendees: 4 },
    { label: "-Infinity attendees", totalSek: 200, attendees: Number.NEGATIVE_INFINITY },
    { label: "unsafe integer totalSek", totalSek: Number.MAX_SAFE_INTEGER + 1, attendees: 2 },
    { label: "collectedSek overflow", totalSek: Number.MAX_SAFE_INTEGER, attendees: 2 },
  ])("throws RangeError for $label", ({ totalSek, attendees }) => {
    expect(() => splitTotalCost(totalSek, attendees)).toThrow(RangeError);
  });
});

describe("splitTotalCost — property invariants", () => {
  it("satisfies exact ceiling division and surplus bounds for all attendees >= 1", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 1, max: 10_000 }),
        (totalSek, attendees) => {
          const result = splitTotalCost(totalSek, attendees);
          expect(result.attendees).toBe(attendees);
          expect(Number.isSafeInteger(result.shareSek)).toBe(true);
          expect(Number.isSafeInteger(result.collectedSek)).toBe(true);
          expect(Number.isSafeInteger(result.surplusSek)).toBe(true);
          expect(result.collectedSek).toBeGreaterThanOrEqual(totalSek);
          expect(result.surplusSek).toBeGreaterThanOrEqual(0);
          expect(result.surplusSek).toBeLessThan(attendees);
          expect(result.shareSek * attendees).toBe(result.collectedSek);
          expect(result.collectedSek - totalSek).toBe(result.surplusSek);
          if (totalSek > 0) {
            expect((result.shareSek - 1) * attendees).toBeLessThan(totalSek);
          }
        },
      ),
      { numRuns: 200, seed: 20261218 },
    );
  });

  it("charges the exact total with zero surplus when attendees === 1", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), (totalSek) => {
        const result = splitTotalCost(totalSek, 1);
        expect(result.attendees).toBe(1);
        expect(result.shareSek).toBe(totalSek);
        expect(result.collectedSek).toBe(totalSek);
        expect(result.surplusSek).toBe(0);
      }),
      { numRuns: 200, seed: 20261218 },
    );
  });
});
