import { describe, expect, it } from "vitest";

import { formatCurrency, formatDateSwedish } from "./format";
import { uiPeriodLabel } from "./labels";
import { RECEIPT_STRINGS } from "./strings";

describe("ported KvittoMaker formatters (S12.1 test 12)", () => {
  it("formatCurrency uses a space as the thousands separator and a kr suffix", () => {
    expect(formatCurrency(1490)).toBe("1 490 kr");
    expect(formatCurrency(160)).toBe("160 kr");
    expect(formatCurrency(0)).toBe("0 kr");
    expect(formatCurrency(1234567)).toBe("1 234 567 kr");
  });

  it("formatDateSwedish normalises 'DD month YYYY' to a capitalised month", () => {
    expect(formatDateSwedish("06 september 2025")).toBe("06 September 2025");
    expect(formatDateSwedish("6 SEPTEMBER 2025")).toBe("06 September 2025");
  });

  it("formatDateSwedish renders a snapshot issuedOn (YYYY-MM-DD) as that calendar day in any time zone", () => {
    expect(formatDateSwedish("2027-01-01")).toBe("01 Januari 2027");
    expect(formatDateSwedish("2026-12-31")).toBe("31 December 2026");
    expect(formatDateSwedish("2027-05-09")).toBe("09 Maj 2027");
    expect(formatDateSwedish("not-a-date")).toBe("not-a-date");
  });

  it("uiPeriodLabel translates Swedish period labels and preserves custom labels", () => {
    expect(uiPeriodLabel("Vårtermin 2027")).toBe("Spring 2027");
    expect(uiPeriodLabel("Hösttermin 2026")).toBe("Fall 2026");
    expect(uiPeriodLabel("Verksamhetsår 2026/27")).toBe("Club Year 2026/27");
    expect(uiPeriodLabel("Kalenderår 2027")).toBe("2027");
    expect(uiPeriodLabel("Sommarläger 2027")).toBe("Sommarläger 2027");
  });
});

describe("receipt strings", () => {
  it("uses Swedish Datum and Avser labels and has no recipient block", () => {
    expect(RECEIPT_STRINGS.dateLabel).toBe("Datum:");
    expect(RECEIPT_STRINGS.avserLabel).toBe("Avser:");
    expect(RECEIPT_STRINGS.title).toBe("KVITTO");
    expect(RECEIPT_STRINGS.paidBadge).toBe("Betald");
    expect(Object.keys(RECEIPT_STRINGS)).not.toContain("name");
  });
});
