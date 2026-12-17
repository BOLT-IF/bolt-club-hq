import { describe, expect, it } from "vitest";

import { ReceiptError } from "./errors";
import {
  clampCodePoints,
  formatReceiptNumber,
  normalizePersonnummer,
  receiptIssueDate,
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

const ISSUED = "2027-06-15";

describe("personnummer (S12.1 test 8)", () => {
  // 811218-9876 is Skatteverket's well-known valid example (Luhn check digit 6).
  it("accepts the four formats and normalises to YYYYMMDD-XXXX", () => {
    expect(normalizePersonnummer("19811218-9876", ISSUED)).toBe("19811218-9876");
    expect(normalizePersonnummer("198112189876", ISSUED)).toBe("19811218-9876");
    expect(normalizePersonnummer("811218-9876", ISSUED)).toBe("19811218-9876");
    expect(normalizePersonnummer("  811218-9876 ", ISSUED)).toBe("19811218-9876");
  });

  it("rejects a bad Luhn check digit", () => {
    expect(code(() => normalizePersonnummer("19811218-9877", ISSUED))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("811218-9875", ISSUED))).toBe("personnummer_invalid");
  });

  it("rejects impossible dates and unsupported shapes", () => {
    // 2027-02-29 does not exist; check digit computed so only the date is wrong.
    expect(code(() => normalizePersonnummer("270229-0004", ISSUED))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("19811318-9876", ISSUED))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("8112189876", ISSUED))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("19811218+9876", ISSUED))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("abc", ISSUED))).toBe("personnummer_invalid");
  });

  it("century rule: '-' means under 100, '+' means 100 or older, against the issue date", () => {
    // 120101-xxxx with '-' in 2027 → 2012; with '+' → 1912.
    expect(normalizePersonnummer("120101-0004", ISSUED)).toBe("20120101-0004");
    expect(normalizePersonnummer("120101+0004", ISSUED)).toBe("19120101-0004");
    // 270101 on 2027-06-15 is earlier this year; in 2026 it is a century earlier.
    expect(normalizePersonnummer("270101-0007", ISSUED)).toBe("20270101-0007");
    expect(normalizePersonnummer("270101-0007", "2026-06-15")).toBe("19270101-0007");
  });

  it("'-' picks the most recent century that is not in the future", () => {
    // 2027-12-24 is after the issue date, so the short form means 1927.
    expect(normalizePersonnummer("271224-0007", ISSUED)).toBe("19271224-0007");
    expect(normalizePersonnummer("271224+0007", ISSUED)).toBe("18271224-0007");
    // Born on the issue day itself is fine.
    expect(normalizePersonnummer("270615-0006", ISSUED)).toBe("20270615-0006");
  });

  it("rejects a long-form birth date after the issue date", () => {
    expect(code(() => normalizePersonnummer("20271224-0007", ISSUED))).toBe("personnummer_invalid");
    expect(code(() => normalizePersonnummer("202712240007", ISSUED))).toBe("personnummer_invalid");
  });

  it("accepts a samordningsnummer (day + 60)", () => {
    const samordning = "701063-2391"; // 1970-10-03 with day + 60
    expect(normalizePersonnummer(samordning, ISSUED)).toBe("19701063-2391");
  });

  it("is optional: blank input gives null", () => {
    expect(normalizePersonnummer("", ISSUED)).toBeNull();
    expect(normalizePersonnummer("   ", ISSUED)).toBeNull();
    expect(normalizePersonnummer(null, ISSUED)).toBeNull();
  });
});

describe("payer and line text bounds (§4.6)", () => {
  it("payer name is 1–80 characters after trimming", () => {
    expect(validatePayerName("  Anna Andersson ")).toBe("Anna Andersson");
    expect(validatePayerName("x".repeat(80))).toHaveLength(80);
    expect(code(() => validatePayerName("   "))).toBe("invalid_payer");
    expect(code(() => validatePayerName("x".repeat(81)))).toBe("invalid_payer");
  });

  it("payer name rejects control characters and lone surrogates", () => {
    expect(code(() => validatePayerName("Anna\nAndersson"))).toBe("invalid_payer");
    expect(code(() => validatePayerName("Anna\u0000"))).toBe("invalid_payer");
    expect(code(() => validatePayerName("Anna\u0085B"))).toBe("invalid_payer");
    expect(code(() => validatePayerName("Anna \uD83D"))).toBe("invalid_payer");
    expect(validatePayerName("Åsa Öberg 🏸")).toBe("Åsa Öberg 🏸");
  });

  it("address is optional, at most 160 characters and 3 lines", () => {
    expect(validateAddress("")).toBeNull();
    expect(validateAddress(null)).toBeNull();
    expect(validateAddress(" Storgatan 1\n123 45 Sollentuna ")).toBe(
      "Storgatan 1\n123 45 Sollentuna",
    );
    expect(validateAddress("a\r\nb\rc")).toBe("a\nb\nc");
    expect(code(() => validateAddress("a\nb\nc\nd"))).toBe("invalid_payer");
    expect(code(() => validateAddress("x".repeat(161)))).toBe("invalid_payer");
  });

  it("address allows newlines only: other control characters are rejected", () => {
    expect(code(() => validateAddress("Storgatan 1\t2"))).toBe("invalid_payer");
    expect(code(() => validateAddress("Storgatan\u000B1"))).toBe("invalid_payer");
    expect(code(() => validateAddress("Storgatan\u20281"))).toBe("invalid_payer");
  });

  it("a line description is 1–120 code points after trimming", () => {
    expect(validateLineDescription(" Medlemsavgift ")).toBe("Medlemsavgift");
    expect(code(() => validateLineDescription(" "))).toBe("invalid_lines");
    expect(code(() => validateLineDescription("x".repeat(121)))).toBe("invalid_lines");
    // 120 emoji are 240 UTF-16 units but 120 code points.
    expect(validateLineDescription("🏸".repeat(120))).toHaveLength(240);
  });

  it("a line description must be well-formed and free of control characters", () => {
    expect(code(() => validateLineDescription("Avgift \uD83D"))).toBe("invalid_lines");
    expect(code(() => validateLineDescription("\uDC00Avgift"))).toBe("invalid_lines");
    expect(code(() => validateLineDescription("Avgift\nrad 2"))).toBe("invalid_lines");
  });

  it("clampCodePoints never splits a surrogate pair", () => {
    const text = `${"a".repeat(119)}🏸🏸`;
    const clamped = clampCodePoints(text, 120);
    expect(clamped).toBe(`${"a".repeat(119)}🏸`);
    expect(validateLineDescription(clamped)).toBe(clamped);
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

describe("receiptIssueDate", () => {
  it("gives the Stockholm date and year of the issue instant", () => {
    expect(receiptIssueDate(new Date("2026-12-31T22:59:00Z"))).toEqual({
      issuedOn: "2026-12-31",
      year: 2026,
    });
    expect(receiptIssueDate(new Date("2026-12-31T23:01:00Z"))).toEqual({
      issuedOn: "2027-01-01",
      year: 2027,
    });
    expect(receiptIssueDate(new Date("2027-06-30T22:30:00Z")).issuedOn).toBe("2027-07-01");
  });
});
