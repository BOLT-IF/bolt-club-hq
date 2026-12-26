import { describe, expect, it } from "vitest";

import { buildStatement } from "./statement";
import { ReceiptError } from "./errors";
import { assertLinesTotal } from "./lines";
import { FALL_2026, SPRING_2027, baseContext, input, makeLedger } from "./test-fixtures";

const VT27 = { kind: "term" as const, key: SPRING_2027.id };

describe("grouping into lines", () => {
  it("9×120 adhoc + 2×120 guest + 1×1200 pass in Spring 2027 → one summed term line", () => {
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
        unitPriceSek: 2520,
        quantity: 1,
        sumSek: 2520,
      },
    ]);
    expect(s.totalSek).toBe(2520);
    expect(s.periodLabel).toBe("Vårtermin 2027");
  });

  it("club fee first, then one summed line per term (including manual charges)", () => {
    const L = makeLedger();
    const m2 = L.adjust(90, "2027-03-20T10:00:00Z", "manual", "   ");
    const m1 = L.charge("manual", 250, "2027-03-01T10:00:00Z", { note: "Thursday XD" });
    L.charge("adhoc", 120, "2026-09-10T19:00:00Z", { eventId: "ev-ht26" });
    L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    const fee = L.charge("club_fee", 200, "2027-01-20T10:00:00Z");
    L.pay(1860, "2027-03-25T10:00:00Z");
    const ctx = baseContext({
      clubFees: [{ ledgerEntryId: fee.id, clubYear: 2026, season: "spring" }],
    });

    const s = buildStatement(input(L.rows, ctx), { kind: "club_year", key: "2026" });
    expect(s.lines.map((l) => [l.description, l.sumSek])).toEqual([
      ["Medlemsavgift, Vårtermin 2027", 200],
      ["Terminsavgift för badmintonspel, Hösttermin 2026", 120],
      ["Terminsavgift för badmintonspel, Vårtermin 2027", 1540],
    ]);
    expect(s.periodLabel).toBe("Verksamhetsår 2026/27");
    expect(s.entries.map((e) => e.ledgerEntryId).sort()).toContain(m1.id);
    expect(s.entries.map((e) => e.ledgerEntryId).sort()).toContain(m2.id);
  });

  it("multiple manual entries in a term merge into the single term line", () => {
    const L = makeLedger();
    L.charge("manual", 100, "2027-03-01T10:00:00Z", { note: "Bollar" });
    L.charge("manual", 100, "2027-03-02T10:00:00Z", { note: "Bollar" });
    L.pay(200, "2027-03-03T10:00:00Z");
    const s = buildStatement(input(L.rows), VT27);
    expect(s.lines).toEqual([
      {
        description: "Terminsavgift för badmintonspel, Vårtermin 2027",
        unitPriceSek: 200,
        quantity: 1,
        sumSek: 200,
      },
    ]);
  });

  it("a partly waived entry merges into the term line at its reduced cash-paid amount", () => {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    L.waive(pass, 200, "2027-01-16T10:00:00Z");
    L.charge("adhoc", 1000, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(2000, "2027-02-20T10:00:00Z");
    const s = buildStatement(input(L.rows), VT27);
    expect(s.lines).toEqual([
      {
        description: "Terminsavgift för badmintonspel, Vårtermin 2027",
        unitPriceSek: 2000,
        quantity: 1,
        sumSek: 2000,
      },
    ]);
    expect(s.totalSek).toBe(2000);
  });

  it("charges with no term (adhoc + manual) sum into 'Badmintonspel' after termed groups", () => {
    const ctx = baseContext({
      events: [{ id: "ev-summer", seriesId: null, startsAt: Date.parse("2027-07-01T15:00:00Z") }],
    });
    const L = makeLedger();
    L.charge("adhoc", 150, "2027-07-01T20:00:00Z", { eventId: "ev-summer" });
    L.charge("manual", 50, "2027-07-02T09:00:00Z", { note: "Summer shuttlecocks" });
    L.pay(200, "2027-07-02T10:00:00Z");
    const s = buildStatement(input(L.rows, ctx), { kind: "club_year", key: "2027" });
    expect(s.lines).toEqual([
      { description: "Badmintonspel", unitPriceSek: 200, quantity: 1, sumSek: 200 },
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
