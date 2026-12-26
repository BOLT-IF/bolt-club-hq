import { describe, expect, it } from "vitest";

import { lineCalculation, lineKeys, singleLine } from "./LineEditor";

describe("singleLine", () => {
  it("turns any newline run into one space", () => {
    expect(singleLine("a\nb")).toBe("a b");
    expect(singleLine("a\r\n\r\nb")).toBe("a b");
    expect(singleLine("a \n b")).toBe("a b");
    expect(singleLine("no newline")).toBe("no newline");
  });
});

describe("lineCalculation", () => {
  it("shows just the sum when quantity is 1, and full equation otherwise", () => {
    expect(
      lineCalculation({
        description: "Terminsavgift",
        unitPriceSek: 1181,
        quantity: 1,
        sumSek: 1181,
      }),
    ).toBe("1\u00a0181\u00a0kr");
    expect(
      lineCalculation({
        description: "Terminsavgift",
        unitPriceSek: 120,
        quantity: 9,
        sumSek: 1080,
      }),
    ).toBe("120\u00a0kr × 9 = 1\u00a0080\u00a0kr");
  });
});

describe("lineKeys", () => {
  it("keeps the same key when a term line's amount changes on refresh, and disambiguates duplicates", () => {
    const before = lineKeys([
      { description: "Terminsavgift", unitPriceSek: 850, quantity: 1, sumSek: 850 },
      { description: "Terminsavgift", unitPriceSek: 120, quantity: 2, sumSek: 240 },
    ]);
    const after = lineKeys([
      { description: "Terminsavgift", unitPriceSek: 1181, quantity: 1, sumSek: 1181 },
      { description: "Terminsavgift", unitPriceSek: 240, quantity: 1, sumSek: 240 },
    ]);
    expect(before).toEqual(["Terminsavgift#0", "Terminsavgift#1"]);
    expect(after).toEqual(before);
  });
});
