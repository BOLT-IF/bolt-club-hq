/**
 * S12.5 tests first, item 11 (needs review, Keep As Is) and the integrator's `over_cash` rule.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  AdminReceiptView,
  ReceiptListItem,
  ReceiptPeriodOption,
  ReceiptSnapshot,
} from "../../domain/receipts/types";
import { receiptEntry } from "../../../db/schema";
import { buildStatement, memberReceiptedWithinCash, statementHash } from "../../domain/receipts";
import { createLedgerService } from "../ledger/service";
import { ledgerRowsOf, loadMemberData } from "./read";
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

describe("over-cash guard (integrator rule + review of #234, fix 1)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const register = async () =>
    (await h.get("/admin/receipts", h.admin)).json<{
      receipts: ReceiptListItem[];
      needsReviewCount: number;
    }>();

  it("A and B receipted, A reversed, the freed cash pays C → C's issue is refused 409 over_cash (member and admin routes)", async () => {
    const m = await h.member();
    const [a] = await h.paid(m, [100, 100]); // A, B paid by one 200 kr payment
    const ab = await h.issueOk(m);
    expect(ab.totalSek).toBe(200);

    await h.reverse(a ?? ""); // A reversed: its 100 kr of cash is now credit
    await h.charge(m, 100); // C, paid by that credit
    h.clock.advance(60_000);
    const before = await h.lastSeq(2027);
    const ownPreview = await h.get("/me/receipts/preview?kind=calendar_year&key=2027", m);
    expect([ownPreview.status, await ownPreview.json()]).toEqual([409, { error: "over_cash" }]);
    const adminPreview = await h.get(
      `/admin/members/${m.id}/receipts/preview?kind=calendar_year&key=2027`,
      h.admin,
    );
    expect([adminPreview.status, await adminPreview.json()]).toEqual([409, { error: "over_cash" }]);

    // Even holding a valid previewHash (e.g. raced against a reversal), issue refuses too.
    const data = await loadMemberData(h.t.db, m.id);
    const stmt = buildStatement(data!.input, { kind: "calendar_year", key: "2027" });
    const issueBody = {
      kind: "calendar_year",
      key: "2027",
      previewHash: await statementHash(stmt),
      payer: { name: m.displayName },
      lineDescriptions: stmt.lines.map((l) => l.description),
    };
    const own = await h.post("/me/receipts", issueBody, m);
    expect([own.status, await own.json()]).toEqual([409, { error: "over_cash" }]);
    const admin = await h.post(`/admin/members/${m.id}/receipts`, issueBody, h.admin);
    expect([admin.status, await admin.json()]).toEqual([409, { error: "over_cash" }]);
    expect(await h.lastSeq(2027)).toBe(before);

    // Keep and reissue of the over-stated A+B are refused too; voiding it is the way out.
    const view = await (await h.get(`/admin/receipts/${ab.id}`, h.admin)).json<AdminReceiptView>();
    expect(view.needsReview).toBe(true);
    const keep = await h.post(
      `/admin/receipts/${ab.id}/keep`,
      { stateHash: view.stateHash },
      h.admin,
    );
    expect(keep.status).toBe(200); // 200 receipted, 200 paid: within cash, so Keep is allowed
    expect(
      (await h.post(`/admin/receipts/${ab.id}/void`, { reason: "A återbetald" }, h.admin)).status,
    ).toBe(200);
    const c = await h.issueOk(m); // B and C, now within cash
    expect(c.totalSek).toBe(200);
  });

  it("P-A: Keep As Is before C is issued → C's issue is still refused; receipts never exceed cash", async () => {
    const m = await h.member();
    const [a] = await h.paid(m, [100, 100]);
    const ab = await h.issueOk(m);
    await h.reverse(a ?? "");
    const view = await (await h.get(`/admin/receipts/${ab.id}`, h.admin)).json<AdminReceiptView>();
    expect(view.needsReview).toBe(true);
    const keep = await h.post(
      `/admin/receipts/${ab.id}/keep`,
      { stateHash: view.stateHash },
      h.admin,
    );
    expect(keep.status).toBe(200);

    await h.charge(m, 100); // C, paid from the freed cash
    h.clock.advance(60_000);
    const previewRes = await h.get("/me/receipts/preview?kind=calendar_year&key=2027", m);
    expect([previewRes.status, await previewRes.json()]).toEqual([409, { error: "over_cash" }]);
    const data = await loadMemberData(h.t.db, m.id);
    const stmt = buildStatement(data!.input, { kind: "calendar_year", key: "2027" });
    const res = await h.post(
      "/me/receipts",
      {
        kind: "calendar_year",
        key: "2027",
        previewHash: await statementHash(stmt),
        payer: { name: m.displayName },
        lineDescriptions: stmt.lines.map((l) => l.description),
      },
      m,
    );
    expect([res.status, await res.json()]).toEqual([409, { error: "over_cash" }]);

    const reg = await register();
    expect(reg.needsReviewCount).toBe(0);
    expect(reg.receipts.filter((r) => r.status === "active").map((r) => r.totalSek)).toEqual([200]);
    const active = (await h.t.db.select().from(receiptEntry)).filter((e) => e.active);
    const rows = (await ledgerRowsOf(h.t.db, [m.id])).get(m.id) ?? [];
    expect(memberReceiptedWithinCash(rows, active)).toEqual({
      receiptedSek: 200,
      cashSek: 200,
      ok: true,
    });
  });

  it("P-G: Keep As Is, then a cash refund → flagged, the ack can't silence it, keep and reissue refused 409 over_cash", async () => {
    const m = await h.member();
    const other = await h.member();
    await h.paid(other, [50]);
    await h.issueOk(other); // an unrelated member's receipt stays unflagged
    await h.charge(m, 100);
    const b = await h.charge(m, 100);
    h.clock.advance(60_000);
    const payment = await h.pay(m, 200);
    h.clock.advance(60_000);
    const ab = await h.issueOk(m);
    const a = (await h.entriesOf(ab.id)).map((e) => e.ledgerEntryId).find((id) => id !== b) ?? "";
    await h.reverse(a);
    const view = await (await h.get(`/admin/receipts/${ab.id}`, h.admin)).json<AdminReceiptView>();
    const keep = await h.post(
      `/admin/receipts/${ab.id}/keep`,
      { stateHash: view.stateHash },
      h.admin,
    );
    expect(keep.status).toBe(200);
    expect((await register()).needsReviewCount).toBe(0);

    // The freed 100 kr is refunded: the 200 kr payment is reversed and the 100 kr really kept
    // is recorded again (the ledger has no partial payment reversal).
    await h.reverse(payment);
    await h.pay(m, 100);
    const rows = (await ledgerRowsOf(h.t.db, [m.id])).get(m.id) ?? [];
    const active = (await h.t.db.select().from(receiptEntry)).filter(
      (e) => e.active && e.receiptId === ab.id,
    );
    expect(memberReceiptedWithinCash(rows, active)).toEqual({
      receiptedSek: 200,
      cashSek: 100,
      ok: false,
    });

    // The per-entry state is what was acknowledged, but over-cash is never silenced by an ack.
    const flagged = await (
      await h.get(`/admin/receipts/${ab.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(flagged.stateHash).toBe(view.stateHash);
    expect(flagged.needsReview).toBe(true);
    expect(flagged.reviewDetail).toContainEqual({
      entryId: "over_cash",
      label: "Receipts exceed cash paid",
      was: "200 kr receipted",
      now: "100 kr paid",
    });
    const reg = await register();
    expect(reg.needsReviewCount).toBe(1);
    expect(reg.receipts.filter((r) => r.needsReview).map((r) => r.id)).toEqual([ab.id]);
    const needs = await (
      await h.get("/admin/receipts?status=needs_review", h.admin)
    ).json<{ receipts: ReceiptListItem[] }>();
    expect(needs.receipts.map((r) => r.id)).toEqual([ab.id]);
    const mine = await (await h.get("/me/receipts", m)).json<{ receipts: ReceiptListItem[] }>();
    expect(mine.receipts.map((r) => [r.id, r.needsReview])).toEqual([[ab.id, true]]);

    // Acking again is refused, and so is a reissue into a clean number.
    const again = await h.post(
      `/admin/receipts/${ab.id}/keep`,
      { stateHash: flagged.stateHash },
      h.admin,
    );
    expect([again.status, await again.json()]).toEqual([409, { error: "over_cash" }]);
    const before = await h.lastSeq(2027);
    for (const [path, who] of [
      [`/admin/receipts/${ab.id}/reissue`, h.admin],
      [`/me/receipts/${ab.id}/reissue`, m],
    ] as const) {
      const re = await h.post(
        path,
        { payer: { name: "Kim" }, lineDescriptions: ab.lines.map((l) => l.description) },
        who,
      );
      expect([re.status, await re.json()]).toEqual([409, { error: "over_cash" }]);
    }
    expect(await h.lastSeq(2027)).toBe(before);
    expect((await h.receiptRow(ab.id)).status).toBe("active");

    // Voiding clears it.
    expect(
      (await h.post(`/admin/receipts/${ab.id}/void`, { reason: "Återbetald" }, h.admin)).status,
    ).toBe(200);
    expect((await register()).needsReviewCount).toBe(0);
  });

  it("flags all active receipts of a member when their combined total exceeds cash paid", async () => {
    const m = await h.member();
    const other = await h.member();
    await h.paid(other, [50]);
    const rOther = await h.issueOk(other);

    await h.charge(m, 100);
    const p1 = await h.pay(m, 100);
    h.clock.advance(60_000);
    const r1 = await h.issueOk(m);

    await h.charge(m, 100);
    await h.pay(m, 100);
    h.clock.advance(60_000);
    const r2 = await h.issueOk(m);

    expect((await register()).needsReviewCount).toBe(0);
    await h.reverse(p1); // 200 receipted across r1 + r2, only 100 cash remains

    const reg = await register();
    expect(reg.needsReviewCount).toBe(2);
    expect(
      reg.receipts
        .filter((r) => r.needsReview)
        .map((r) => r.id)
        .sort(),
    ).toEqual([r1.id, r2.id].sort());
    expect(reg.receipts.find((r) => r.id === rOther.id)?.needsReview).toBe(false);
  });

  it("periods() zeroes availableCount/availableSek when issuing a period would exceed cash paid", async () => {
    const m = await h.member();
    const [a] = await h.paid(m, [100, 100]);
    const ab = await h.issueOk(m);
    await h.reverse(a ?? "");
    await h.charge(m, 100); // C, paid by the freed 100 kr credit; cash=200, receipted=200
    h.clock.advance(60_000);

    const own = await (
      await h.get("/me/receipts/periods", m)
    ).json<{ periods: ReceiptPeriodOption[] }>();
    const admin = await (
      await h.get(`/admin/members/${m.id}/receipts/periods`, h.admin)
    ).json<{ periods: ReceiptPeriodOption[] }>();
    for (const list of [own.periods, admin.periods]) {
      const yr = list.find((p) => p.ref.kind === "calendar_year" && p.ref.key === "2027");
      expect(yr).toMatchObject({ availableCount: 0, availableSek: 0 });
    }

    // Once the over-stated receipt is voided, B and C are back within cash and advertised as ready.
    expect(
      (await h.post(`/admin/receipts/${ab.id}/void`, { reason: "A återbetald" }, h.admin)).status,
    ).toBe(200);
    const afterVoid = await (
      await h.get("/me/receipts/periods", m)
    ).json<{ periods: ReceiptPeriodOption[] }>();
    expect(
      afterVoid.periods.find((p) => p.ref.kind === "calendar_year" && p.ref.key === "2027"),
    ).toMatchObject({ availableCount: 2, availableSek: 200 });
  });
});
