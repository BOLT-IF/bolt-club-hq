import { describe, expect, it } from "vitest";

import { LedgerError, planPartialReversal, planReversal } from "./index";

const charge = { id: "c1", kind: "charge", amountSek: 150 } as const;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof LedgerError) return error.code;
    throw error;
  }
  return "no error";
}

describe("planReversal", () => {
  it("returns the negated amount of the original", () => {
    expect(planReversal(charge, [])).toBe(-150);
    expect(planReversal({ id: "p1", kind: "payment", amountSek: -150 }, [])).toBe(150);
    expect(planReversal({ id: "a1", kind: "adjustment", amountSek: -20 }, [])).toBe(20);
  });

  it("refuses to reverse a reversal", () => {
    expect(codeOf(() => planReversal({ id: "r1", kind: "reversal", amountSek: -150 }, []))).toBe(
      "cannot_reverse_reversal",
    );
  });

  it("refuses to reverse the same entry twice", () => {
    expect(codeOf(() => planReversal(charge, ["r1"]))).toBe("already_reversed");
  });
});

describe("planPartialReversal (F-I2-001 / #198)", () => {
  it("reverses a chosen part of an entry", () => {
    expect(planPartialReversal(charge, [], 100)).toBe(-100);
    expect(planPartialReversal(charge, [], 150)).toBe(-150); // the whole entry is a valid part
  });

  it("refuses non-positive, non-integer, or over-amount values", () => {
    expect(codeOf(() => planPartialReversal(charge, [], 0))).toBe("invalid_amount");
    expect(codeOf(() => planPartialReversal(charge, [], -10))).toBe("invalid_amount");
    expect(codeOf(() => planPartialReversal(charge, [], 151))).toBe("invalid_amount");
    expect(codeOf(() => planPartialReversal(charge, [], 10.5))).toBe("invalid_amount");
  });

  it("keeps the same guards as a full reversal", () => {
    const rev = { id: "r1", kind: "reversal", amountSek: -150 } as const;
    expect(codeOf(() => planPartialReversal(rev, [], 100))).toBe("cannot_reverse_reversal");
    expect(codeOf(() => planPartialReversal(charge, ["r1"], 100))).toBe("already_reversed");
  });
});
