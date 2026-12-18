import { describe, expect, it } from "vitest";

import { receiptFilename } from "./filename";
import { ONE_LINE_FIXTURE } from "./golden/fixtures";

const named = (name: string) => ({
  ...ONE_LINE_FIXTURE,
  payer: { ...ONE_LINE_FIXTURE.payer, name },
});

describe("receiptFilename", () => {
  it("sanitises the payer name (test 5)", () => {
    expect(receiptFilename(named("Åsa Ö/Berg"))).toBe("kvitto-20270001-Åsa-ÖBerg.pdf");
  });

  it("collapses whitespace, strips reserved characters and caps the name at 80 characters", () => {
    expect(receiptFilename(named('  Anna   "A": <B>*?|\\ '))).toBe("kvitto-20270001-Anna-A-B.pdf");
    expect(receiptFilename(named("x".repeat(200)))).toBe(`kvitto-20270001-${"x".repeat(80)}.pdf`);
  });

  it("falls back to `payer` when nothing is left", () => {
    expect(receiptFilename(named("///"))).toBe("kvitto-20270001-payer.pdf");
  });
});
