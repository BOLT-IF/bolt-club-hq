import { describe, expect, it } from "vitest";

import { memberReceiptedWithinCash, reviewState } from "./review";
import { makeLedger } from "./test-fixtures";

describe("reviewState (S12.1 test 11)", () => {
  function issued() {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    const fee = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    const pay = L.pay(1320, "2027-02-11T10:00:00Z");
    const entries = [
      { ledgerEntryId: pass.id, amountSek: 1200 },
      { ledgerEntryId: fee.id, amountSek: 120 },
    ];
    return { L, pass, fee, pay, entries };
  }

  it("is not flagged while every entry is still paid in full", async () => {
    const { L, entries } = issued();
    const state = await reviewState({ rows: L.rows, entries, reviewAckHash: null });
    expect(state.needsReview).toBe(false);
    expect(state.changed).toBe(false);
    expect(state.stateHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("flags after a reversal, clears with a matching ack hash, and flags again on a further change", async () => {
    const { L, fee, pay, entries } = issued();
    L.reverse(fee, "2027-03-01T10:00:00Z");
    const flagged = await reviewState({ rows: L.rows, entries, reviewAckHash: null });
    expect(flagged.needsReview).toBe(true);
    expect(flagged.detail.find((d) => d.ledgerEntryId === fee.id)).toMatchObject({
      status: "reversed",
      wasSek: 120,
      nowSek: 0,
      changed: true,
    });

    const acked = await reviewState({ rows: L.rows, entries, reviewAckHash: flagged.stateHash });
    expect(acked).toMatchObject({ needsReview: false, changed: true, acknowledged: true });
    expect(acked.stateHash).toBe(flagged.stateHash);

    L.reverse(pay, "2027-03-05T10:00:00Z");
    const again = await reviewState({ rows: L.rows, entries, reviewAckHash: flagged.stateHash });
    expect(again.needsReview).toBe(true);
    expect(again.acknowledged).toBe(false);
    expect(again.stateHash).not.toBe(flagged.stateHash);
  });

  it("flags when cash cover turns into non-cash cover (payment reversed, goodwill credit applied)", async () => {
    const { L, pass, pay, entries } = issued();
    L.reverse(pay, "2027-03-01T10:00:00Z");
    L.adjust(-1320, "2027-03-02T10:00:00Z", "manual", "Goodwill");
    const state = await reviewState({ rows: L.rows, entries, reviewAckHash: null });
    expect(state.needsReview).toBe(true);
    expect(state.detail.find((d) => d.ledgerEntryId === pass.id)).toMatchObject({
      status: "paid",
      wasSek: 1200,
      nowSek: 0,
      changed: true,
    });
  });

  it("an unrelated new charge or payment does not flag the receipt", async () => {
    const { L, entries } = issued();
    L.charge("adhoc", 120, "2027-03-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(50, "2027-03-11T10:00:00Z");
    const state = await reviewState({ rows: L.rows, entries, reviewAckHash: null });
    expect(state.needsReview).toBe(false);
  });

  it("flags in both directions: a receiptable amount that GREW since issue also needs review", async () => {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    const waiver = L.adjust(-200, "2027-01-16T10:00:00Z", "waiver");
    L.pay(1000, "2027-01-20T10:00:00Z");
    const entries = [{ ledgerEntryId: pass.id, amountSek: 1000 }];
    expect((await reviewState({ rows: L.rows, entries, reviewAckHash: null })).needsReview).toBe(
      false,
    );

    // The waiver is undone and the member pays the 200 kr in cash: 1200 kr is now receiptable.
    L.reverse(waiver, "2027-02-01T10:00:00Z");
    L.pay(200, "2027-02-02T10:00:00Z");
    const state = await reviewState({ rows: L.rows, entries, reviewAckHash: null });
    expect(state.needsReview).toBe(true);
    expect(state.detail[0]).toMatchObject({ status: "paid", wasSek: 1000, nowSek: 1200 });
  });

  it("a period move alone (paidAt crossing into another year) is not flagged", async () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2026-12-10T19:00:00Z", { eventId: "ev-ht26" });
    const december = L.pay(120, "2026-12-20T10:00:00Z");
    const entries = [{ ledgerEntryId: fee.id, amountSek: 120 }];
    const before = await reviewState({ rows: L.rows, entries, reviewAckHash: null });

    // The December payment bounces and is paid again in January: paidAt is now 2027.
    L.reverse(december, "2027-01-03T10:00:00Z");
    L.pay(120, "2027-01-04T10:00:00Z");
    const after = await reviewState({ rows: L.rows, entries, reviewAckHash: null });
    expect(after.needsReview).toBe(false);
    expect(after.stateHash).toBe(before.stateHash);
  });

  it("throws duplicate_row_id when ledger ids repeat", async () => {
    const { L, entries } = issued();
    await expect(
      reviewState({ rows: [...L.rows, L.rows[0]!], entries, reviewAckHash: null }),
    ).rejects.toThrow(/duplicate_row_id/);
  });

  it("the state hash does not depend on the order of entries or rows", async () => {
    const { L, entries } = issued();
    const a = await reviewState({ rows: L.rows, entries, reviewAckHash: null });
    const b = await reviewState({
      rows: [...L.rows].reverse(),
      entries: [...entries].reverse(),
      reviewAckHash: null,
    });
    expect(b.stateHash).toBe(a.stateHash);
  });
});

describe("memberReceiptedWithinCash (over-receipt guard for Keep As Is)", () => {
  it("A+B receipted, A reversed, the freed cash pays C and C is receipted → not ok", () => {
    const L = makeLedger();
    const a = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    const b = L.charge("adhoc", 120, "2027-02-17T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(240, "2027-02-18T10:00:00Z");
    const first = [
      { ledgerEntryId: a.id, amountSek: 120 },
      { ledgerEntryId: b.id, amountSek: 120 },
    ];
    expect(memberReceiptedWithinCash(L.rows, first)).toEqual({
      receiptedSek: 240,
      cashSek: 240,
      ok: true,
    });

    L.reverse(a, "2027-03-01T10:00:00Z");
    const c = L.charge("adhoc", 120, "2027-03-03T19:00:00Z", { eventId: "ev-vt27" });
    const all = [...first, { ledgerEntryId: c.id, amountSek: 120 }];
    expect(memberReceiptedWithinCash(L.rows, all)).toEqual({
      receiptedSek: 360,
      cashSek: 240,
      ok: false,
    });
  });

  it("cash is live payments only: reversed payments and partial refunds do not count", () => {
    const L = makeLedger();
    L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    const bounced = L.pay(500, "2027-01-16T10:00:00Z");
    L.reverse(bounced, "2027-01-17T10:00:00Z");
    const paid = L.pay(1200, "2027-01-18T10:00:00Z");
    L.partialReverse(paid, 100, "2027-01-19T10:00:00Z", "manual");
    L.adjust(-300, "2027-01-20T10:00:00Z", "manual", "Goodwill");
    L.adjust(-50, "2027-01-20T11:00:00Z", "opening_balance");
    expect(memberReceiptedWithinCash(L.rows, [{ amountSek: 1100 }])).toEqual({
      receiptedSek: 1100,
      cashSek: 1100,
      ok: true,
    });
    expect(memberReceiptedWithinCash(L.rows, [{ amountSek: 1101 }]).ok).toBe(false);
  });
});
