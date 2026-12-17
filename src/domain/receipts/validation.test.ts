import { describe, expect, it } from "vitest";

import { ReceiptError } from "./errors";
import {
  formatReceiptNumber,
  normalizePersonnummer,
  validateAddress,
  validateLineDescription,
  validatePayerName,
} from "./validation";

function code(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof ReceiptError) return error.code;
    throw error;
  }
}

describe("personnummer (S12.1 test 8)", () => {
  // 811218-9876 is Skatteverket's well-known valid example (Luhn check digit 6).
  it("accepts the four formats and normalises to YYYYMMDD-XXXX", () => {
    expect(normalizePersonnummer("19811218-9876", 2027)).toBe("19811218-9876");
    expect(normalizePersonnummer("198112189876", 2027)).toBe("19811218-9876");
    expect(normalizePersonnummer("811218-9876", 2027)).toBe("19811218-9876");
    expect(normalizePersonnummer("  811218-9876 ", 2027)).toBe("19811218-9876");
  });

  it("rejects a bad Luhn check digit", () => {
    expect(code(() => normalizePersonnummer("19811218-9877", 2027))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("811218-9875", 2027))).toBe("personnummer_invalid");
  });

  it("rejects impossible dates and unsupported shapes", () => {
    // 2027-02-29 does not exist; check digit computed so only the date is wrong.
    expect(code(() => normalizePersonnummer("270229-0004", 2027))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("19811318-9876", 2027))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("8112189876", 2027))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("19811218+9876", 2027))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("abc", 2027))).toBe("personnummer_invalid");
  });

  it("century rule: '-' means under 100, '+' means 100 or older, against the issue year", () => {
    // 120101-xxxx with '-' in 2027 → 2012; with '+' → 1912.
    expect(normalizePersonnummer("120101-0004", 2027)).toBe("20120101-0004");
    expect(normalizePersonnummer("120101+0004", 2027)).toBe("19120101-0004");
    // 270101 in 2027 is this year; in 2026 it is a century earlier.
    expect(normalizePersonnummer("270101-0007", 2027)).toBe("20270101-0007");
    expect(normalizePersonnummer("270101-0007", 2026)).toBe("19270101-0007");
  });

  it("accepts a samordningsnummer (day + 60)", () => {
    const samordning = "701063-2391"; // 1970-10-03 with day + 60
    expect(normalizePersonnummer(samordning, 2027)).toBe("19701063-2391");
  });

  it("is optional: blank input gives null", () => {
    expect(normalizePersonnummer("", 2027)).toBeNull();
    expect(normalizePersonnummer("   ", 2027)).toBeNull();
    expect(normalizePersonnummer(null, 2027)).toBeNull();
  });
});

describe("payer and line text bounds (§4.6)", () => {
  it("payer name is 1–80 characters after trimming", () => {
    expect(validatePayerName("  Anna Andersson ")).toBe("Anna Andersson");
    expect(validatePayerName("x".repeat(80))).toHaveLength(80);
    expect(code(() => validatePayerName("   "))).toBe("invalid_payer");
    expect(code(() => validatePayerName("x".repeat(81)))).toBe("invalid_payer");
  });

  it("address is optional, at most 160 characters and 3 lines", () => {
    expect(validateAddress("")).toBeNull();
    expect(validateAddress(null)).toBeNull();
    expect(validateAddress(" Storgatan 1\n123 45 Sollentuna ")).toBe(
      "Storgatan 1\n123 45 Sollentuna",
    );
    expect(validateAddress("a\nb\nc")).toBe("a\nb\nc");
    expect(code(() => validateAddress("a\nb\nc\nd"))).toBe("invalid_payer");
    expect(code(() => validateAddress("x".repeat(161)))).toBe("invalid_payer");
  });

  it("a line description is 1–120 characters after trimming", () => {
    expect(validateLineDescription(" Medlemsavgift ")).toBe("Medlemsavgift");
    expect(code(() => validateLineDescription(" "))).toBe("invalid_lines");
    expect(code(() => validateLineDescription("x".repeat(121)))).toBe("invalid_lines");
  });
});

describe("receipt number (S12.1 test 9)", () => {
  it("is the year plus a 4-digit sequence", () => {
    expect(formatReceiptNumber(2027, 1)).toBe("20270001");
    expect(formatReceiptNumber(2027, 9999)).toBe("20279999");
  });

  it("throws receipt_sequence_exhausted past 9999", () => {
    expect(code(() => formatReceiptNumber(2027, 10000))).toBe("receipt_sequence_exhausted");
  });
});
