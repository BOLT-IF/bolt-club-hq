/**
 * S12.5 tests first, item 11 (needs review, Keep As Is) and the integrator's `over_cash` rule.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  AdminReceiptView,
  ReceiptListItem,
  ReceiptSnapshot,
} from "../../domain/receipts/types";
import { createLedgerService } from "../ledger/service";
import { actorOf, createHarness, type Harness } from "./test-fixtures";

describe("needs review (S12.5 item 11)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const adminList = async (query = "") =>
    (await h.get(`/admin/receipts${query}`, h.admin)).json<{
      receipts: ReceiptListItem[];
      needsReviewCount: number;
    }>();

  it("reverse a covered charge → flagged in member and admin lists; stale keep → 409; current keep → cleared", async () => {
    const m = await h.member();
    const [a, b] = await h.paid(m, [100, 200]);
    const snap = await h.issueOk(m);
    const other = await h.member();
    await h.paid(other, [50]);
    await h.issueOk(other);

    expect((await adminList()).needsReviewCount).toBe(0);
    await h.reverse(a ?? "");

    const mine = await (await h.get("/me/receipts", m)).json<{ receipts: ReceiptListItem[] }>();
    expect(mine.receipts.map((r) => [r.id, r.needsReview])).toEqual([[snap.id, true]]);
    const admin = await adminList();
    expect(admin.needsReviewCount).toBe(1);
    expect(admin.receipts[0]).toMatchObject({ id: snap.id, needsReview: true });
    expect((await adminList("?status=needs_review")).receipts.map((r) => r.id)).toEqual([snap.id]);

    const view = await (
      await h.get(`/admin/receipts/${snap.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(view.needsReview).toBe(true);
    expect(view.stateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(view.reviewDetail).toEqual([
      { entryId: a, label: "Drop-in", was: "100 kr paid", now: "reversed" },
    ]);

    // Stale: the ledger changes again after the admin opened the sheet.
    await h.reverse(b ?? "");
    const stale = await h.post(
      `/admin/receipts/${snap.id}/keep`,
      { stateHash: view.stateHash },
      h.admin,
    );
    expect([stale.status, await stale.json()]).toEqual([409, { error: "review_state_changed" }]);
    const garbage = await h.post(`/admin/receipts/${snap.id}/keep`, { stateHash: "x" }, h.admin);
    expect(garbage.status).toBe(409);

    const current = await (
      await h.get(`/admin/receipts/${snap.id}`, h.admin)
    ).json<AdminReceiptView>();
    const keep = await h.post(
      `/admin/receipts/${snap.id}/keep`,
      { stateHash: current.stateHash },
      h.admin,
    );
    expect([keep.status, await keep.json()]).toEqual([200, { needsReview: false }]);
    expect(await h.receiptRow(snap.id)).toMatchObject({
      reviewAckHash: current.stateHash,
      reviewAckBy: h.admin.id,
    });

    const after = await (await h.get("/me/receipts", m)).json<{ receipts: ReceiptListItem[] }>();
    expect(after.receipts[0]?.needsReview).toBe(false);
    expect((await adminList()).needsReviewCount).toBe(0);
    expect((await adminList("?status=needs_review")).receipts).toEqual([]);

    // Unrelated ledger activity leaves the linked entries (and so the ack) untouched.
    await h.charge(m, 70);
    await h.pay(m, 70);
    const still = await (
      await h.get(`/admin/receipts/${snap.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(still.stateHash).toBe(current.stateHash);
    expect(still.needsReview).toBe(false);
  });

  it("flags any change, including a receiptable amount that went up (DECISIONS: either direction)", async () => {
    const m = await h.member();
    const ledger = createLedgerService({ db: h.t.db, clock: h.clock });
    await h.charge(m, 100);
    h.clock.advance(1000);
    const waiver = await ledger.adjust({
      memberId: m.id,
      amountSek: -40,
      reason: "waiver",
      note: "goodwill",
      actor: actorOf(h.admin),
      idempotencyKey: "t-waiver",
    });
    h.clock.advance(1000);
    await h.pay(m, 60);
    h.clock.advance(1000);
    const snap = await h.issueOk(m);
    expect(snap.totalSek).toBe(60); // cash only

    await h.reverse(waiver.entryId); // waiver undone…
    await h.pay(m, 40); // …and the rest paid in cash: now worth 100 on a receipt
    const view = await (
      await h.get(`/admin/receipts/${snap.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(view.needsReview).toBe(true);
    expect(view.reviewDetail).toEqual([
      expect.objectContaining({ was: "60 kr paid", now: "100 kr paid" }),
    ]);
  });

  it("a flagged receipt within cash can be reissued: it carries the ack (hash, at, by) and stays flagged after a new change", async () => {
    const m = await h.member();
    const [a, b] = await h.paid(m, [100, 200]);
    const snap = await h.issueOk(m);
    await h.reverse(a ?? ""); // flagged; the freed 100 kr stays as credit, so within cash
    const view = await (
      await h.get(`/admin/receipts/${snap.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(view.needsReview).toBe(true);
    // A flagged (not over-cash) receipt can be reissued before any ack…
    const first = await h.post(
      `/me/receipts/${snap.id}/reissue`,
      { payer: { name: "Kim" }, lineDescriptions: snap.lines.map((l) => l.description) },
      m,
    );
    expect(first.status).toBe(201);
    const second = await first.json<ReceiptSnapshot>();
    const flagged = await (
      await h.get(`/admin/receipts/${second.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(flagged.needsReview).toBe(true); // stale amounts stay flagged

    // …and after Keep As Is the ack is copied verbatim onto the replacement.
    h.clock.advance(60_000);
    expect(
      (await h.post(`/admin/receipts/${second.id}/keep`, { stateHash: flagged.stateHash }, h.admin))
        .status,
    ).toBe(200);
    const kept = await h.receiptRow(second.id);
    h.clock.advance(60_000);
    const third = await (
      await h.post(
        `/me/receipts/${second.id}/reissue`,
        { payer: { name: "Kim Ek" }, lineDescriptions: second.lines.map((l) => l.description) },
        m,
      )
    ).json<ReceiptSnapshot>();
    const copied = await h.receiptRow(third.id);
    expect(copied.reviewAckHash).toBe(kept.reviewAckHash);
    expect(copied.reviewAckAt?.toISOString()).toBe(kept.reviewAckAt?.toISOString());
    expect(copied.reviewAckBy).toBe(h.admin.id);
    const quiet = await (
      await h.get(`/admin/receipts/${third.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(quiet.needsReview).toBe(false);

    // The ack only silences that state: a further change to a linked entry flags it again.
    await h.reverse(b ?? "");
    const reflagged = await (
      await h.get(`/admin/receipts/${third.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(reflagged.stateHash).not.toBe(quiet.stateHash);
    expect(reflagged.needsReview).toBe(true);
  });

  it("keep on a non-active receipt → 409 not_active", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const snap = await h.issueOk(m);
    await h.post(`/admin/receipts/${snap.id}/void`, { reason: "Fel" }, h.admin);
    const res = await h.post(`/admin/receipts/${snap.id}/keep`, { stateHash: "x" }, h.admin);
    expect([res.status, await res.json()]).toEqual([409, { error: "not_active" }]);
  });
});

describe("Keep As Is over-cash guard (integrator rule: over_cash)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it("A and B receipted, A reversed, the freed cash pays C, C receipted → keep on A+B gives 409 over_cash", async () => {
    const m = await h.member();
    const [a] = await h.paid(m, [100, 100]); // A, B paid by one 200 kr payment
    const ab = await h.issueOk(m);
    expect(ab.totalSek).toBe(200);

    await h.reverse(a ?? ""); // A reversed: its 100 kr of cash is now credit
    await h.charge(m, 100); // C, paid by that credit
    h.clock.advance(60_000);
    const c = await h.issueOk(m);
    expect(c.totalSek).toBe(100);

    const view = await (await h.get(`/admin/receipts/${ab.id}`, h.admin)).json<AdminReceiptView>();
    expect(view.needsReview).toBe(true);
    const keep = await h.post(
      `/admin/receipts/${ab.id}/keep`,
      { stateHash: view.stateHash },
      h.admin,
    );
    expect([keep.status, await keep.json()]).toEqual([409, { error: "over_cash" }]);
    expect((await h.receiptRow(ab.id)).reviewAckHash).toBeNull();

    // Reissuing can't refresh an over-stated receipt into a clean new number (integrator Q3).
    const before = await h.lastSeq(2027);
    const reissue = await h.post(
      `/admin/receipts/${ab.id}/reissue`,
      { payer: { name: "Kim" }, lineDescriptions: ab.lines.map((l) => l.description) },
      h.admin,
    );
    expect([reissue.status, await reissue.json()]).toEqual([409, { error: "over_cash" }]);
    const ownReissue = await h.post(
      `/me/receipts/${c.id}/reissue`,
      { payer: { name: "Kim" }, lineDescriptions: c.lines.map((l) => l.description) },
      m,
    );
    expect([ownReissue.status, await ownReissue.json()]).toEqual([409, { error: "over_cash" }]);
    expect(await h.lastSeq(2027)).toBe(before);
    expect((await h.receiptRow(ab.id)).status).toBe("active");

    // Voiding the over-stated receipt is the way out; the C receipt stays.
    expect(
      (await h.post(`/admin/receipts/${ab.id}/void`, { reason: "A återbetald" }, h.admin)).status,
    ).toBe(200);
    expect((await h.receiptRow(c.id)).status).toBe("active");
  });
});
