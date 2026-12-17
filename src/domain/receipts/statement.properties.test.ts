import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { LedgerRow } from "../ledger/types";
import { classifyCharges } from "./charges";
import type { ReceiptInput } from "./context";
import { listPeriodOptions } from "./options";
import { attributeCharge } from "./period";
import { memberReceiptedWithinCash } from "./review";
import { buildStatement } from "./statement";
import { baseContext, input, makeLedger } from "./test-fixtures";

/**
 * S12.1 test 7 (strengthened after review): over 200 random ledgers that really cross the
 * 2026/2027 boundary, every statement's total equals the sum of its entries' receiptable
 * amounts, calendar years partition the available kronor, total receiptable never exceeds
 * live cash, and receiptable / paid status / paidAt agree with an independent oracle.
 */
type Op =
  | { t: "charge"; reason: "adhoc" | "guest" | "pass" | "club_fee" | "manual"; amount: number }
  | { t: "pay"; amount: number }
  | { t: "waive"; amount: number }
  | { t: "goodwill"; amount: number }
  | { t: "opening"; amount: number }
  | { t: "reverse"; pick: number }
  | { t: "reversePayment"; pick: number }
  | { t: "partial"; pick: number; amount: number; reason: "waiver" | "revocation" | "manual" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      t: fc.constant("charge" as const),
      reason: fc.constantFrom("adhoc", "guest", "pass", "club_fee", "manual"),
      amount: fc.constantFrom(80, 120, 120, 150, 200, 1200),
    }),
  },
  {
    weight: 5,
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
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("opening" as const),
      amount: fc.integer({ min: -400, max: 400 }).filter((v) => v !== 0),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("reverse" as const), pick: fc.nat(1000) }) },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("reversePayment" as const), pick: fc.nat(1000) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("partial" as const),
      pick: fc.nat(1000),
      amount: fc.integer({ min: 1, max: 1200 }),
      reason: fc.constantFrom("waiver" as const, "revocation" as const, "manual" as const),
    }),
  },
);

const EVENTS = ["ev-ht26", "ev-vt27", "ev-oneoff"] as const;
const START = Date.parse("2026-09-01T10:00:00Z");
const DAY = 86_400_000;

function replay(ops: readonly Op[]): ReceiptInput {
  const L = makeLedger();
  const ctx = baseContext();
  const clubFees: { ledgerEntryId: string; clubYear: number; season: "fall" | "spring" }[] = [];
  const reversed = new Set<string>();
  const pickOpen = <R extends LedgerRow>(rows: readonly R[], pick: number): R | undefined => {
    const open = rows.filter((r) => !reversed.has(r.id));
    return open[pick % Math.max(open.length, 1)];
  };
  ops.forEach((op, i) => {
    // 3 days per step from 2026-09-01: step 41 is in January 2027.
    const iso = new Date(START + i * 3 * DAY).toISOString();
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
      case "opening":
        L.adjust(op.amount, iso, "opening_balance");
        break;
      case "reverse":
      case "reversePayment": {
        const kind = op.t === "reverse" ? "charge" : "payment";
        const target = pickOpen(
          L.rows.filter((r) => r.kind === kind),
          op.pick,
        );
        if (target) {
          reversed.add(target.id);
          L.reverse(target, iso);
        }
        break;
      }
      case "partial": {
        const target = pickOpen(
          L.rows.filter((r) => r.kind === "charge"),
          op.pick,
        );
        if (target && op.amount < target.amountSek) {
          reversed.add(target.id);
          L.partialReverse(target, op.amount, iso, op.reason);
        }
        break;
      }
    }
  });
  return input(L.rows, { ...ctx, clubFees });
}

interface OracleCover {
  allocated: number;
  nonCash: number;
  lastCash: number | null;
}

/**
 * Independent oracle (no shared code with itemize): cancel exact reversal pairs, expand every
 * live row into single kronor, and pair the k-th owed krona with the k-th credit krona, both
 * sides in (createdAt, id) order.
 */
function oracle(rows: readonly LedgerRow[]): {
  covers: Map<string, OracleCover>;
  liveCash: number;
} {
  const sorted = [...rows].sort((a, b) =>
    a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id < b.id ? -1 : 1,
  );
  const byId = new Map(sorted.map((r) => [r.id, r]));
  const cancelled = new Set<string>();
  for (const r of sorted) {
    if (r.kind !== "reversal" || r.reversesEntryId === null || cancelled.has(r.id)) continue;
    const target = byId.get(r.reversesEntryId);
    if (!target || target.kind === "reversal" || cancelled.has(target.id)) continue;
    if (target.amountSek !== -r.amountSek) continue;
    cancelled.add(target.id);
    cancelled.add(r.id);
  }
  const live = sorted.filter((r) => !cancelled.has(r.id));
  const owed: LedgerRow[] = [];
  const credit: LedgerRow[] = [];
  for (const r of live) {
    const side = r.amountSek > 0 ? owed : credit;
    for (let k = 0; k < Math.abs(r.amountSek); k += 1) side.push(r);
  }
  const covers = new Map<string, OracleCover>();
  for (const r of live) {
    if (r.amountSek > 0) covers.set(r.id, { allocated: 0, nonCash: 0, lastCash: null });
  }
  const pairs = Math.min(owed.length, credit.length);
  for (let k = 0; k < pairs; k += 1) {
    const cover = covers.get(owed[k]!.id)!;
    const cred = credit[k]!;
    cover.allocated += 1;
    if (cred.kind === "payment") cover.lastCash = cred.createdAt;
    else cover.nonCash += 1;
  }
  const liveCash = live
    .filter((r) => r.kind === "payment")
    .reduce((sum, r) => sum - r.amountSek, 0);
  return { covers, liveCash };
}

const ledgerArb = fc.array(opArb, { minLength: 30, maxLength: 160, size: "max" }).map(replay);

describe("statement totals (S12.1 test 7, property)", () => {
  it("totals, partitions, cash bound and oracle agreement over 200 ledgers crossing 2026→2027", () => {
    let runs = 0;
    let reaching2027 = 0;
    fc.assert(
      fc.property(ledgerArb, (data) => {
        runs += 1;
        const charges = classifyCharges(data);
        const { covers, liveCash } = oracle(data.rows);

        for (const c of charges) {
          const o = covers.get(c.entry.id);
          if (c.status === "reversed") {
            expect(o).toBeUndefined();
            expect(c.receiptableSek).toBe(0);
            continue;
          }
          expect(o).toBeDefined();
          const paid = o!.allocated === c.entry.amountSek;
          expect(c.status === "paid").toBe(paid);
          expect(c.receiptableSek).toBe(paid ? c.entry.amountSek - o!.nonCash : 0);
          const expectedPaidAt =
            paid && o!.lastCash !== null && c.receiptableSek > 0
              ? Math.max(c.entry.createdAt, o!.lastCash)
              : null;
          expect(c.paidAt).toBe(expectedPaidAt);
          expect(c.receiptableSek).toBeGreaterThanOrEqual(0);
          expect(c.receiptableSek).toBeLessThanOrEqual(c.entry.amountSek);
        }

        const candidates = charges.filter((c) => c.candidate);
        const available = candidates.reduce((acc, c) => acc + c.receiptableSek, 0);
        expect(available).toBeLessThanOrEqual(Math.max(liveCash, 0));
        expect(
          memberReceiptedWithinCash(
            data.rows,
            candidates.map((c) => ({ amountSek: c.receiptableSek })),
          ).ok,
        ).toBe(true);

        let calendarTotal = 0;
        for (const option of listPeriodOptions(data)) {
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
          if (option.ref.kind === "calendar_year") calendarTotal += s.totalSek;
        }
        expect(calendarTotal).toBe(available);

        if (candidates.some((c) => attributeCharge(c, data.context).paidYear === 2027)) {
          reaching2027 += 1;
        }
      }),
      { numRuns: 200, seed: 20271217 },
    );
    expect(runs).toBe(200);
    // The generator must really exercise the year boundary, not just 2026.
    expect(reaching2027).toBeGreaterThanOrEqual(100);
    console.info(`receipts property: ${String(reaching2027)}/200 runs have items paid in 2027`);
  });
});
