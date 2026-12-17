import { describe, expect, it } from "vitest";

import { reviewState } from "./review";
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
