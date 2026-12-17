import { describe, expect, it } from "vitest";

import { balanceOf, itemize, waiverCoverSek, type LedgerRow } from "./index";
import { nonCashCoverSek, paidAt } from "./itemize";

let n = 0;
function row(
  kind: LedgerRow["kind"],
  amountSek: number,
  createdAt: number,
  extra: Partial<LedgerRow> = {},
): LedgerRow {
  n += 1;
  return {
    id: `e${String(n).padStart(3, "0")}`,
    kind,
    amountSek,
    reason: kind === "payment" ? "payment" : "adhoc",
    createdAt,
    reversesEntryId: null,
    ...extra,
  };
}

function byId(result: ReturnType<typeof itemize>, id: string) {
  const item = result.items.find((i) => i.entry.id === id);
  if (!item) throw new Error(`no item ${id}`);
  return item;
}

describe("balance", () => {
  it("is the sum of the signed entries; positive means the member owes", () => {
    expect(balanceOf([])).toBe(0);
    expect(balanceOf([row("charge", 120, 1), row("charge", 80, 2), row("payment", -50, 3)])).toBe(
      150,
    );
  });
});

describe("itemize: FIFO allocation", () => {
  it("a partial payment pays the oldest charge first and splits across the next", () => {
    const c1 = row("charge", 100, 1);
    const c2 = row("charge", 200, 2);
    const c3 = row("charge", 50, 3);
    const p = row("payment", -150, 4);
    const result = itemize([c1, c2, c3, p]);

    expect(result.balanceSek).toBe(200);
    expect(result.owedSek).toBe(200);
    expect(result.creditSek).toBe(0);
    expect(byId(result, c1.id)).toMatchObject({
      allocatedSek: 100,
      outstandingSek: 0,
      status: "paid",
    });
    expect(byId(result, c2.id)).toMatchObject({
      allocatedSek: 50,
      outstandingSek: 150,
      status: "partly_paid",
    });
    expect(byId(result, c3.id)).toMatchObject({
      allocatedSek: 0,
      outstandingSek: 50,
      status: "unpaid",
    });
    expect(byId(result, p.id)).toMatchObject({ allocatedSek: 150, outstandingSek: 0 });
  });

  it("credit from an early payment is consumed by later charges", () => {
    const p = row("payment", -300, 1);
    const afterPayment = itemize([p]);
    expect(afterPayment).toMatchObject({ balanceSek: -300, owedSek: 0, creditSek: 300 });
    expect(byId(afterPayment, p.id)).toMatchObject({ allocatedSek: 0, outstandingSek: 300 });

    const c1 = row("charge", 120, 2);
    const c2 = row("charge", 120, 3);
    const c3 = row("charge", 120, 4);
    const result = itemize([p, c1, c2, c3]);
    expect(result).toMatchObject({ balanceSek: 60, owedSek: 60, creditSek: 0 });
    expect(byId(result, c1.id).status).toBe("paid");
    expect(byId(result, c2.id).status).toBe("paid");
    expect(byId(result, c3.id)).toMatchObject({ allocatedSek: 60, outstandingSek: 60 });
    expect(byId(result, p.id)).toMatchObject({ allocatedSek: 300, outstandingSek: 0 });
  });

  it("overpayment leaves credit and every charge paid", () => {
    const c = row("charge", 100, 1);
    const p = row("payment", -250, 2);
    const result = itemize([c, p]);
    expect(result).toMatchObject({ balanceSek: -150, owedSek: 0, creditSek: 150 });
    expect(byId(result, c.id).status).toBe("paid");
    expect(byId(result, p.id)).toMatchObject({ allocatedSek: 100, outstandingSek: 150 });
  });

  it("orders by time then id, not by input order", () => {
    const c1 = row("charge", 100, 1);
    const c2 = row("charge", 100, 2);
    const p = row("payment", -100, 3);
    const result = itemize([p, c2, c1]);
    expect(result.items.map((i) => i.entry.id)).toEqual([c1.id, c2.id, p.id]);
    expect(byId(result, c1.id).status).toBe("paid");
    expect(byId(result, c2.id).status).toBe("unpaid");
  });

  it("a reversed charge and its reversal drop out of the allocation", () => {
    const c1 = row("charge", 100, 1);
    const c2 = row("charge", 100, 2);
    const r1 = row("reversal", -100, 3, { reversesEntryId: c1.id });
    const p = row("payment", -100, 4);
    const result = itemize([c1, c2, r1, p]);
    expect(result).toMatchObject({ balanceSek: 0, owedSek: 0, creditSek: 0 });
    expect(byId(result, c1.id)).toMatchObject({
      status: "reversed",
      allocatedSek: 0,
      outstandingSek: 0,
    });
    expect(byId(result, r1.id)).toMatchObject({
      status: "reversal",
      allocatedSek: 0,
      outstandingSek: 0,
    });
    expect(byId(result, c2.id).status).toBe("paid");
  });

  it("a reversed payment puts the debt back", () => {
    const c = row("charge", 100, 1);
    const p = row("payment", -100, 2);
    const r = row("reversal", 100, 3, { reversesEntryId: p.id });
    const result = itemize([c, p, r]);
    expect(result).toMatchObject({ balanceSek: 100, owedSek: 100, creditSek: 0 });
    expect(byId(result, c.id)).toMatchObject({ status: "unpaid", outstandingSek: 100 });
  });

  it("adjustments join the pool by sign", () => {
    const c = row("charge", 100, 1);
    const waiver = row("adjustment", -40, 2, { reason: "waiver" });
    const opening = row("adjustment", 25, 3, { reason: "opening_balance" });
    const result = itemize([c, waiver, opening]);
    expect(result).toMatchObject({ balanceSek: 85, owedSek: 85, creditSek: 0 });
    expect(byId(result, c.id)).toMatchObject({ allocatedSek: 40, outstandingSek: 60 });
    expect(byId(result, opening.id)).toMatchObject({ allocatedSek: 0, outstandingSek: 25 });
  });

  it("an empty ledger is zero", () => {
    expect(itemize([])).toEqual({ balanceSek: 0, owedSek: 0, creditSek: 0, items: [] });
  });

  it("a reversal that does not cancel its target exactly stays a plain entry (balance is still the sum)", () => {
    const c = row("charge", 100, 1);
    const odd = row("reversal", -60, 2, { reversesEntryId: c.id });
    const result = itemize([c, odd]);
    expect(result.balanceSek).toBe(40);
    expect(byId(result, c.id).status).toBe("partly_paid");
  });
});

describe("waiverCoverSek (F-I2-001 / #198)", () => {
  it("returns 0 when no waiver touched the charge", () => {
    const fee = row("charge", 85, 1, { reason: "club_fee" });
    const pass = row("charge", 400, 2, { reason: "pass" });
    const pay = row("payment", -250, 3);
    expect(waiverCoverSek([fee, pass, pay], pass.id)).toBe(0);
  });

  it("counts only the waiver kronor that landed on the target charge (older charge takes its share first)", () => {
    const fee = row("charge", 85, 1, { reason: "club_fee" });
    const pass = row("charge", 400, 2, { reason: "pass" });
    const waiver = row("adjustment", -300, 3, { reason: "waiver" });
    // FIFO: the waiver covers the older 85 club fee, then 215 of the pass charge.
    expect(waiverCoverSek([fee, pass, waiver], pass.id)).toBe(215);
    // The 85 waiver kronor that landed on the FEE are its own cover — asking
    // about the fee returns 85, not 0 (the earlier toBe(0) here was wrong and
    // failed CI: 85 is the correct behavior).
    expect(waiverCoverSek([fee, pass, waiver], fee.id)).toBe(85);
  });

  it("payments do not count as waiver cover", () => {
    const pass = row("charge", 600, 1, { reason: "pass" });
    const pay = row("payment", -250, 2);
    const waiver = row("adjustment", -14, 3, { reason: "waiver" });
    expect(waiverCoverSek([pass, pay, waiver], pass.id)).toBe(14);
  });

  it("is capped at the target's amount and 0 for credits or unknown ids", () => {
    const pass = row("charge", 100, 1, { reason: "pass" });
    const waiver = row("adjustment", -300, 2, { reason: "waiver" });
    expect(waiverCoverSek([pass, waiver], pass.id)).toBe(100);
    expect(waiverCoverSek([pass, waiver], waiver.id)).toBe(0);
    expect(waiverCoverSek([pass], "missing")).toBe(0);
  });

  it("a non-cancelling waiver reversal counts as waiver cover; an exact one drops out", () => {
    const fee = row("charge", 120, 1, { reason: "adhoc" });
    const waivedPart = row("reversal", -50, 2, { reason: "waiver", reversesEntryId: fee.id });
    // -50 does not cancel +120 exactly, so it stays live credit and covers 50 of the fee.
    expect(waiverCoverSek([fee, waivedPart], fee.id)).toBe(50);
    const exact = row("charge", 100, 3, { reason: "adhoc" });
    const exactWaiver = row("reversal", -100, 4, { reason: "waiver", reversesEntryId: exact.id });
    // The exact pair drops out of the allocation entirely — nothing to cover.
    expect(waiverCoverSek([exact, exactWaiver], exact.id)).toBe(0);
  });
});

// S12.1 (receipts): only kind "payment" credit is cash (DECISIONS 2026-12-17).
describe("nonCashCoverSek", () => {
  it("counts waivers, partial reversals and negative adjustments, never payments", () => {
    const pass = row("charge", 1200, 1, { reason: "pass" });
    const pay = row("payment", -700, 2);
    const waiver = row("reversal", -200, 3, { reason: "waiver", reversesEntryId: pass.id });
    const goodwill = row("adjustment", -100, 4, { reason: "manual" });
    const opening = row("adjustment", -200, 5, { reason: "opening_balance" });
    expect(nonCashCoverSek([pass, pay, waiver, goodwill, opening], pass.id)).toBe(500);
  });

  it("is 0 for a charge paid in cash, an unknown id, a credit or an exactly reversed charge", () => {
    const fee = row("charge", 120, 1);
    const pay = row("payment", -120, 2);
    expect(nonCashCoverSek([fee, pay], fee.id)).toBe(0);
    expect(nonCashCoverSek([fee, pay], "missing")).toBe(0);
    expect(nonCashCoverSek([fee, pay], pay.id)).toBe(0);
    const reversal = row("reversal", -120, 3, { reversesEntryId: fee.id });
    expect(nonCashCoverSek([fee, reversal], fee.id)).toBe(0);
  });

  it("follows FIFO: older charges consume the earlier credit first", () => {
    const a = row("charge", 100, 1);
    const b = row("charge", 100, 2);
    const waiver = row("adjustment", -100, 3, { reason: "waiver" });
    const pay = row("payment", -100, 4);
    expect(nonCashCoverSek([a, b, waiver, pay], a.id)).toBe(100);
    expect(nonCashCoverSek([a, b, waiver, pay], b.id)).toBe(0);
  });
});

describe("paidAt (S12.1 test 1)", () => {
  it("one payment covering several charges dates them all to that payment", () => {
    const a = row("charge", 120, 10);
    const b = row("charge", 120, 20);
    const c = row("charge", 1200, 30, { reason: "pass" });
    const pay = row("payment", -1440, 40);
    const rows = [a, b, c, pay];
    expect(paidAt(rows, a.id)).toBe(40);
    expect(paidAt(rows, b.id)).toBe(40);
    expect(paidAt(rows, c.id)).toBe(40);
  });

  it("a partial payment followed by a top-up is dated to the top-up", () => {
    const fee = row("charge", 1200, 10, { reason: "pass" });
    const part = row("payment", -500, 20);
    const topUp = row("payment", -700, 30);
    expect(paidAt([fee, part], fee.id)).toBeNull();
    expect(paidAt([fee, part, topUp], fee.id)).toBe(30);
  });

  it("is the last CASH kronor: a later waiver settles the charge but does not move the date", () => {
    const fee = row("charge", 1200, 10, { reason: "pass" });
    const pay = row("payment", -1000, 20);
    const waiver = row("reversal", -200, 30, { reason: "waiver", reversesEntryId: fee.id });
    expect(paidAt([fee, pay, waiver], fee.id)).toBe(20);
  });

  it("is null when a waiver alone covers the charge, and for unpaid or reversed charges", () => {
    const fee = row("charge", 120, 10);
    const waiver = row("adjustment", -120, 20, { reason: "waiver" });
    expect(paidAt([fee, waiver], fee.id)).toBeNull();
    const unpaid = row("charge", 80, 30);
    expect(paidAt([unpaid], unpaid.id)).toBeNull();
    const pay = row("payment", -80, 40);
    const reversal = row("reversal", -80, 50, { reversesEntryId: unpaid.id });
    expect(paidAt([unpaid, pay, reversal], unpaid.id)).toBeNull();
    expect(paidAt([fee], "missing")).toBeNull();
  });

  it("does not depend on the order the rows are passed in", () => {
    const a = row("charge", 100, 10);
    const b = row("charge", 100, 10);
    const p1 = row("payment", -150, 20);
    const p2 = row("payment", -50, 30);
    const rows = [a, b, p1, p2];
    expect(paidAt([...rows].reverse(), a.id)).toBe(paidAt(rows, a.id));
    expect(paidAt(rows, a.id)).toBe(20);
    expect(paidAt(rows, b.id)).toBe(30);
  });

  it("prepaid credit: a charge created after the payment is paid when it is created", () => {
    const pay = row("payment", -500, 10);
    const later = row("charge", 120, 50);
    expect(paidAt([pay, later], later.id)).toBe(50);
  });
});
