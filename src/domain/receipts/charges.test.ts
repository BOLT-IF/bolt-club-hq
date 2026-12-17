import { describe, expect, it } from "vitest";

import { classifyCharges } from "./charges";
import { at, input, makeLedger } from "./test-fixtures";

function find(rows: ReturnType<typeof classifyCharges>, id: string) {
  const charge = rows.find((c) => c.entry.id === id);
  if (!charge) throw new Error(`no classified charge ${id}`);
  return charge;
}

describe("receiptable amount (S12.1 tests 1–3)", () => {
  it("a fully cash-paid charge is a candidate at its full amount, dated to the payment", () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(120, "2027-02-12T08:00:00Z");
    const c = find(classifyCharges(input(L.rows)), fee.id);
    expect(c).toMatchObject({
      status: "paid",
      receiptableSek: 120,
      candidate: true,
      exclusion: null,
      paidAt: at("2027-02-12T08:00:00Z"),
    });
  });

  it("test 1: a charge covered only by a waiver has receiptable 0 and is excluded as waived", () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.waive(fee, 120, "2027-02-11T08:00:00Z");
    // An exact waiver cancels the charge outright, so use an adjustment waiver too.
    const fee2 = L.charge("adhoc", 120, "2027-02-17T19:00:00Z", { eventId: "ev-vt27" });
    L.adjust(-120, "2027-02-18T08:00:00Z", "waiver");
    const out = classifyCharges(input(L.rows));
    expect(find(out, fee.id)).toMatchObject({ candidate: false, exclusion: "reversed" });
    expect(find(out, fee2.id)).toMatchObject({
      status: "paid",
      receiptableSek: 0,
      candidate: false,
      exclusion: "waived",
      paidAt: null,
    });
  });

  it("test 2: receiptable = amount − waiver cover for a partly waived charge", () => {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    L.waive(pass, 200, "2027-01-16T10:00:00Z");
    L.pay(1000, "2027-01-20T10:00:00Z");
    expect(find(classifyCharges(input(L.rows)), pass.id)).toMatchObject({
      status: "paid",
      receiptableSek: 1000,
      candidate: true,
    });
  });

  it("only cash counts: a goodwill credit or a negative opening balance reduces the receiptable amount", () => {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    L.adjust(-300, "2027-01-16T10:00:00Z", "manual", "Goodwill");
    L.adjust(-100, "2027-01-16T11:00:00Z", "opening_balance");
    L.pay(800, "2027-01-20T10:00:00Z");
    expect(find(classifyCharges(input(L.rows)), pass.id)).toMatchObject({
      status: "paid",
      receiptableSek: 800,
      candidate: true,
    });
  });

  it("revoked pass: a waiver plus a revocation partial reversal settle it but nothing is receiptable", () => {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    L.partialReverse(pass, 200, "2027-01-16T10:00:00Z", "waiver");
    L.partialReverse(pass, 1000, "2027-02-01T10:00:00Z", "revocation");
    expect(find(classifyCharges(input(L.rows)), pass.id)).toMatchObject({
      status: "paid",
      receiptableSek: 0,
      candidate: false,
      exclusion: "waived",
    });
  });

  it("test 3: reversed entries are excluded and opening_balance entries are never considered", () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(120, "2027-02-11T08:00:00Z");
    L.reverse(fee, "2027-02-12T08:00:00Z");
    const opening = L.adjust(500, "2027-01-01T00:00:00Z", "opening_balance");
    L.pay(500, "2027-01-02T00:00:00Z");
    const out = classifyCharges(input(L.rows));
    expect(find(out, fee.id)).toMatchObject({
      status: "reversed",
      candidate: false,
      exclusion: "reversed",
      receiptableSek: 0,
    });
    expect(out.find((c) => c.entry.id === opening.id)).toBeUndefined();
  });

  it("unpaid and partly paid charges are excluded with their status", () => {
    const L = makeLedger();
    const a = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    const b = L.charge("adhoc", 120, "2027-02-17T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(60, "2027-02-11T08:00:00Z");
    const out = classifyCharges(input(L.rows));
    expect(find(out, a.id)).toMatchObject({
      exclusion: "partly_paid",
      outstandingSek: 60,
      candidate: false,
    });
    expect(find(out, b.id)).toMatchObject({ exclusion: "unpaid", outstandingSek: 120 });
  });

  it("payments, waivers, credits and positive manual adjustments: only charge-like debits are listed", () => {
    const L = makeLedger();
    const manualAdj = L.adjust(50, "2027-02-01T10:00:00Z", "manual", "Racket string");
    const pay = L.pay(50, "2027-02-02T10:00:00Z");
    const out = classifyCharges(input(L.rows));
    expect(out.map((c) => c.entry.id)).toEqual([manualAdj.id]);
    expect(out.find((c) => c.entry.id === pay.id)).toBeUndefined();
    expect(find(out, manualAdj.id)).toMatchObject({ candidate: true, receiptableSek: 50 });
  });

  it("marks candidates that are already on an active receipt", () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(120, "2027-02-11T08:00:00Z");
    const out = classifyCharges(
      input(L.rows, undefined, [{ ledgerEntryId: fee.id, receiptNumber: "20270004" }]),
    );
    expect(find(out, fee.id)).toMatchObject({ candidate: true, receiptNumber: "20270004" });
  });
});
