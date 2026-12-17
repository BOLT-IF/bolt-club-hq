import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { classifyCharges } from "./charges";
import { listPeriodOptions } from "./options";
import { buildStatement } from "./statement";
import { baseContext, input, makeLedger } from "./test-fixtures";

/**
 * S12.1 test 7: over 200 random ledgers, every statement's total equals the sum of the
 * receiptable amounts of its entries, lines are internally consistent, and the
 * calendar-year statements together cover every available receiptable kronor exactly once.
 */
type Op =
  | { t: "charge"; reason: "adhoc" | "guest" | "pass" | "club_fee" | "manual"; amount: number }
  | { t: "pay"; amount: number }
  | { t: "waive"; amount: number }
  | { t: "goodwill"; amount: number }
  | { t: "reverse"; pick: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant("charge" as const),
      reason: fc.constantFrom("adhoc", "guest", "pass", "club_fee", "manual"),
      amount: fc.constantFrom(80, 120, 120, 150, 200, 1200),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant("pay" as const),
      amount: fc.integer({ min: 1, max: 1500 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("waive" as const),
      amount: fc.integer({ min: 1, max: 300 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("goodwill" as const),
      amount: fc.integer({ min: 1, max: 300 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("reverse" as const), pick: fc.nat(1000) }) },
);

const EVENTS = ["ev-ht26", "ev-vt27", "ev-oneoff"] as const;

function replay(ops: readonly Op[]) {
  const L = makeLedger();
  const ctx = baseContext();
  const clubFees: { ledgerEntryId: string; clubYear: number; season: "fall" | "spring" }[] = [];
  // One step = 3 days from 2026-09-01, so payments straddle the 2026/2027 year boundary.
  const start = Date.parse("2026-09-01T10:00:00Z");
  ops.forEach((op, i) => {
    const iso = new Date(start + i * 3 * 86_400_000).toISOString();
    switch (op.t) {
      case "charge": {
        const extra =
          op.reason === "pass"
            ? { passId: "p-vt27" }
            : op.reason === "adhoc" || op.reason === "guest"
              ? { eventId: EVENTS[i % EVENTS.length] ?? null }
              : op.reason === "manual"
                ? { note: `Note ${String(i)}` }
                : {};
        const row = L.charge(op.reason, op.amount, iso, extra);
        if (op.reason === "club_fee") {
          clubFees.push({
            ledgerEntryId: row.id,
            clubYear: 2026,
            season: i % 2 === 0 ? "fall" : "spring",
          });
        }
        break;
      }
      case "pay":
        L.pay(op.amount, iso);
        break;
      case "waive":
        L.adjust(-op.amount, iso, "waiver");
        break;
      case "goodwill":
        L.adjust(-op.amount, iso, "manual", "Goodwill");
        break;
      case "reverse": {
        const charges = L.rows.filter((r) => r.kind === "charge");
        const target = charges[op.pick % Math.max(charges.length, 1)];
        if (target && !L.rows.some((r) => r.reversesEntryId === target.id)) {
          L.reverse(target, iso);
        }
        break;
      }
    }
  });
  return input(L.rows, { ...ctx, clubFees });
}

const ledgerArb = fc.array(opArb, { minLength: 1, maxLength: 60 }).map(replay);

describe("statement totals (S12.1 test 7, property)", () => {
  it("total = Σ receiptable for every period, and calendar years partition the available kronor", () => {
    fc.assert(
      fc.property(ledgerArb, (data) => {
        const options = listPeriodOptions(data);
        let calendarTotal = 0;
        for (const option of options) {
          const s = buildStatement(data, option.ref);
          const sumEntries = s.entries.reduce((acc, e) => acc + e.receiptableSek, 0);
          expect(s.totalSek).toBe(sumEntries);
          expect(s.totalSek).toBe(option.availableSek);
          expect(s.entries).toHaveLength(option.availableCount);
          for (const line of s.lines) {
            expect(Number.isSafeInteger(line.unitPriceSek)).toBe(true);
            expect(line.unitPriceSek).toBeGreaterThan(0);
            expect(line.sumSek).toBe(line.unitPriceSek * line.quantity);
          }
          expect(s.lines.reduce((acc, l) => acc + l.sumSek, 0)).toBe(s.totalSek);
          if (option.ref.kind === "calendar_year") calendarTotal += s.totalSek;
        }
        const available = classifyCharges(data)
          .filter((c) => c.candidate)
          .reduce((acc, c) => acc + c.receiptableSek, 0);
        expect(calendarTotal).toBe(available);
        for (const c of classifyCharges(data)) {
          expect(c.receiptableSek).toBeGreaterThanOrEqual(0);
          expect(c.receiptableSek).toBeLessThanOrEqual(c.entry.amountSek);
        }
      }),
      { numRuns: 200, seed: 20271217 },
    );
  });
});
