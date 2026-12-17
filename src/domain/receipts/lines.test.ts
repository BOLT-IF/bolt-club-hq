import { describe, expect, it } from "vitest";

import { buildStatement } from "./statement";
import { ReceiptError } from "./errors";
import { assertLinesTotal } from "./lines";
import { FALL_2026, SPRING_2027, baseContext, input, makeLedger } from "./test-fixtures";

const VT27 = { kind: "term" as const, key: SPRING_2027.id };

describe("grouping into lines (S12.1 test 6)", () => {
  it("9×120 adhoc + 2×120 guest + 1×1200 pass in Spring 2027 → two term lines", () => {
    const L = makeLedger();
    for (let i = 0; i < 9; i += 1) {
      L.charge("adhoc", 120, `2027-02-${String(10 + i)}T19:00:00Z`, { eventId: "ev-vt27" });
    }
    L.charge("guest", 120, "2027-03-01T19:00:00Z", { eventId: "ev-vt27" });
    L.charge("guest", 120, "2027-03-02T19:00:00Z", { eventId: "ev-oneoff" });
    L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    L.pay(2520, "2027-03-10T10:00:00Z");

    const s = buildStatement(input(L.rows), VT27);
    expect(s.lines).toEqual([
      {
        description: "Terminsavgift för badmintonspel, Vårtermin 2027",
        unitPriceSek: 1200,
        quantity: 1,
        sumSek: 1200,
      },
      {
        description: "Terminsavgift för badmintonspel, Vårtermin 2027",
        unitPriceSek: 120,
        quantity: 11,
        sumSek: 1320,
      },
    ]);
    expect(s.totalSek).toBe(2520);
    expect(s.periodLabel).toBe("Vårtermin 2027");
  });

  it("club fee first, then term groups by start date, then manual entries by createdAt", () => {
    const L = makeLedger();
    const longNote = `  ${"Lån av racket och nya bollar till träningen. ".repeat(4)}  `;
    const m2 = L.adjust(90, "2027-03-20T10:00:00Z", "manual", "   ");
    const m1 = L.charge("manual", 250, "2027-03-01T10:00:00Z", { note: longNote });
    L.charge("adhoc", 120, "2026-09-10T19:00:00Z", { eventId: "ev-ht26" });
    L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    const fee = L.charge("club_fee", 200, "2027-01-20T10:00:00Z");
    L.pay(1860, "2027-03-25T10:00:00Z");
    const ctx = baseContext({
      clubFees: [{ ledgerEntryId: fee.id, clubYear: 2026, season: "spring" }],
    });

    const s = buildStatement(input(L.rows, ctx), { kind: "club_year", key: "2026" });
    const truncated = longNote.trim().slice(0, 120).trimEnd();
    expect(truncated.length).toBeGreaterThan(110);
    expect(truncated.length).toBeLessThanOrEqual(120);
    expect(s.lines.map((l) => [l.description, l.sumSek])).toEqual([
      ["Medlemsavgift, Vårtermin 2027", 200],
      ["Terminsavgift för badmintonspel, Hösttermin 2026", 120],
      ["Terminsavgift för badmintonspel, Vårtermin 2027", 1200],
      [truncated, 250],
      ["Övrig avgift", 90],
    ]);
    expect(s.periodLabel).toBe("Verksamhetsår 2026/27");
    expect(s.entries.map((e) => e.ledgerEntryId).sort()).toContain(m1.id);
    expect(s.entries.map((e) => e.ledgerEntryId).sort()).toContain(m2.id);
  });

  it("manual entries are never merged, even with equal amounts and notes", () => {
    const L = makeLedger();
    L.charge("manual", 100, "2027-03-01T10:00:00Z", { note: "Bollar" });
    L.charge("manual", 100, "2027-03-02T10:00:00Z", { note: "Bollar" });
    L.pay(200, "2027-03-03T10:00:00Z");
    const s = buildStatement(input(L.rows), VT27);
    expect(s.lines).toHaveLength(2);
    expect(s.lines.every((l) => l.quantity === 1)).toBe(true);
  });

  it("a partly waived entry gets its own line at the reduced amount", () => {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    L.waive(pass, 200, "2027-01-16T10:00:00Z");
    L.charge("adhoc", 1000, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(2000, "2027-02-20T10:00:00Z");
    const s = buildStatement(input(L.rows), VT27);
    expect(s.lines.map((l) => [l.unitPriceSek, l.quantity])).toEqual([
      [1000, 1],
      [1000, 1],
    ]);
    expect(s.totalSek).toBe(2000);
  });

  it("charges with no term are 'Badmintonspel' on club-year statements, after the termed groups", () => {
    const ctx = baseContext({
      events: [{ id: "ev-summer", seriesId: null, startsAt: Date.parse("2027-07-01T15:00:00Z") }],
    });
    const L = makeLedger();
    L.charge("adhoc", 150, "2027-07-01T20:00:00Z", { eventId: "ev-summer" });
    L.pay(150, "2027-07-02T10:00:00Z");
    const s = buildStatement(input(L.rows, ctx), { kind: "club_year", key: "2027" });
    expect(s.lines).toEqual([
      { description: "Badmintonspel", unitPriceSek: 150, quantity: 1, sumSek: 150 },
    ]);
  });

  it("a term without a season uses term.name", () => {
    const ctx = baseContext({
      terms: [{ ...FALL_2026, season: null }, SPRING_2027],
    });
    const L = makeLedger();
    L.charge("adhoc", 120, "2026-09-10T19:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2026-09-11T10:00:00Z");
    const s = buildStatement(input(L.rows, ctx), { kind: "term", key: FALL_2026.id });
    expect(s.lines[0]?.description).toBe("Terminsavgift för badmintonspel, HT 2026");
    expect(s.periodLabel).toBe("HT 2026");
  });

  it("assertLinesTotal throws receipt_total_mismatch when the lines do not add up", () => {
    const lines = [{ description: "x", unitPriceSek: 120, quantity: 2, sumSek: 240 }];
    expect(() => {
      assertLinesTotal(lines, 240);
    }).not.toThrow();
    expect(() => {
      assertLinesTotal(lines, 239);
    }).toThrow(ReceiptError);
    expect(() => {
      assertLinesTotal(lines, 239);
    }).toThrow(/receipt_total_mismatch/);
  });
});
