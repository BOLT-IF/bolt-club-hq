/**
 * S12.5 tests first: issue (3, 4, 5, 8, 13), reissue (9), void (10), notify (12), audit (14),
 * non-active reads (17), layout version (18), and the integrator's `unprintable_text` rule.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";

import {
  auditLog,
  clubFee,
  clubSettings,
  ledgerEntry,
  member,
  notification,
  outboundPush,
  pass,
  series,
  receipt,
  receiptNumberSeq,
  term,
} from "../../../db/schema";
import { CURRENT_LAYOUT_VERSION } from "../../domain/receipts/layout-version";
import type {
  AdminReceiptView,
  ReceiptListItem,
  ReceiptSnapshot,
} from "../../domain/receipts/types";
import { drawReceiptPdf } from "../../app/lib/receipt-pdf/draw";
import { loadAssetsFromDisk } from "../../app/lib/receipt-pdf/test-support";
import { DEFAULT_SETTINGS } from "../settings/model";
import { createHarness, PNR_LONG, PNR_SHORT, type Harness } from "./test-fixtures";

describe("issue (S12.5 items 3, 4, 5, 13)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it("fee contract keeps the Spring fee with the pass despite an earlier draft", async () => {
    const m = await h.member();
    const common = {
      name: "Spring",
      endsOn: "2027-06-01",
      season: "spring" as const,
      clubYear: 2026,
    };
    await h.t.db.insert(term).values([
      { ...common, id: "draft", startsOn: "2027-01-01", status: "draft" },
      { ...common, id: "live", startsOn: "2027-01-10", status: "active" },
    ]);
    await h.t.db.insert(series).values({
      id: "s",
      termId: "live",
      name: "Thursday",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      capacity: 16,
      passPrice: 900,
      adhocFee: 120,
      shareSlug: "slug-s-abcdefgh",
      passCap: 16,
    });
    await h.t.db
      .insert(pass)
      .values({ id: "p", memberId: m.id, seriesId: "s", priceCharged: 900, eventsCovered: 20 });
    const charge = {
      memberId: m.id,
      kind: "charge" as const,
      createdBy: h.admin.id,
      createdAt: h.clock.now(),
    };
    await h.t.db.insert(ledgerEntry).values([
      { ...charge, id: "fee", reason: "club_fee", amountSek: 85, idempotencyKey: "fee" },
      {
        ...charge,
        id: "pass",
        reason: "pass",
        passId: "p",
        amountSek: 900,
        idempotencyKey: "pass",
      },
    ]);
    await h.t.db.insert(clubFee).values({
      id: "cf",
      memberId: m.id,
      clubYear: 2026,
      season: "spring",
      kind: "charged",
      amountSek: 85,
      ledgerEntryId: "fee",
    });
    await h.paid(m, [], 985);
    for (const preview of [await h.preview(m, { kind: "term", key: "live" }), await h.preview(m)]) {
      expect(preview.totalSek).toBe(985);
      expect(preview.lines.map((l) => l.description)).toContain("Medlemsavgift, Vårtermin 2027");
    }
    expect((await h.get("/me/receipts/preview?kind=term&key=draft", m)).status).toBe(400);
  });
  it.each([true, false])(
    "fee contract corrects confirmed Spring errors (issued %s)",
    async (issued) => {
      const { reviewSpringFees, correctSpringFee } =
        await import("../../../scripts/qa/spring-fees");
      const m = await h.member();
      await h.t.db.insert(ledgerEntry).values({
        id: "old",
        memberId: m.id,
        kind: "charge",
        reason: "club_fee",
        amountSek: 85,
        createdBy: h.admin.id,
        createdAt: h.clock.now(),
        idempotencyKey: "old",
      });
      await h.t.db.insert(clubFee).values({
        id: "old-fee",
        memberId: m.id,
        clubYear: 2027,
        season: "spring",
        kind: "charged",
        amountSek: 85,
        ledgerEntryId: "old",
      });
      await h.paid(m, [], 85);
      const snap = issued ? await h.issueOk(m) : null;
      const before = await h.t.db.select().from(receipt);
      expect(await reviewSpringFees(h.t.db)).toMatchObject([
        { id: "old-fee", clubYear: 2027, receiptNumber: snap?.number ?? null, checkYear: true },
      ]);
      const fix = {
        memberId: m.id,
        feeId: "old-fee",
        year: 2027,
        actorId: h.admin.id,
        evidence: "Confirmed Spring 2027 register",
      };
      await expect(correctSpringFee(h.t.db, h.clock, { ...fix, actorId: m.id })).rejects.toThrow();
      await correctSpringFee(h.t.db, h.clock, fix);
      await expect(correctSpringFee(h.t.db, h.clock, fix)).rejects.toThrow();
      expect(await h.t.db.select().from(receipt)).toEqual(before);
      if (snap) {
        expect(snap.lines[0]?.description).toContain("2028");
        const res = await h.get("/me/receipts/preview?kind=calendar_year&key=2027", m);
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "nothing_to_receipt" });
      } else {
        expect((await h.preview(m)).lines[0]?.description).toContain("2027");
      }
      expect(
        await h.t.db.select().from(auditLog).where(eq(auditLog.action, "club_fee.correct_year")),
      ).toHaveLength(1);
    },
  );
  it("3: the snapshot equals the preview; entries and total are stored; numbers start at YYYY0001", async () => {
    const m = await h.member({ displayName: "Kim Ek" });
    const [a, b, c] = await h.paid(m, [120, 120, 300]);
    const preview = await h.preview(m);
    expect(preview).toMatchObject({
      ref: { kind: "calendar_year", key: "2027" },
      periodLabel: "Kalenderår 2027",
      totalSek: 540,
      payerDefaults: { name: "Kim Ek" },
      alreadyOnReceipts: [],
    });

    const descriptions = preview.lines.map((_l, i) => `  Rad ${String(i + 1)}  `);
    const res = await h.post(
      "/me/receipts",
      {
        kind: "calendar_year",
        key: "2027",
        previewHash: preview.previewHash,
        payer: {
          name: "Someone Else",
          address: "Gatan 1\r\n191 37 Sollentuna",
          personnummer: PNR_SHORT,
        },
        lineDescriptions: descriptions,
      },
      m,
    );
    expect(res.status).toBe(201);
    const snap = await res.json<ReceiptSnapshot>();
    expect(snap.id).toMatch(/^rcp_[0-9a-f]{32}$/);
    // Member route locks payer.name to member.displayName and keeps canonical preview lines.
    expect(snap).toEqual({
      id: snap.id,
      number: "20270001",
      issuedOn: "2027-03-01",
      periodLabel: preview.periodLabel,
      payer: { name: "Kim Ek", address: "Gatan 1\n191 37 Sollentuna", personnummer: PNR_LONG },
      recipient: DEFAULT_SETTINGS.receipt,
      lines: preview.lines,
      totalSek: preview.totalSek,
      layoutVersion: CURRENT_LAYOUT_VERSION,
      status: "active",
    });

    const row = await h.receiptRow(snap.id);
    expect(row).toMatchObject({
      memberId: m.id,
      issuedBy: m.id,
      periodKind: "calendar_year",
      periodKey: "2027",
      status: "active",
      totalSek: 540,
    });
    expect(row.issuedAt.toISOString()).toBe(h.clock.now().toISOString());
    const entries = await h.entriesOf(snap.id);
    expect(entries.map((e) => [e.ledgerEntryId, e.amountSek, e.active]).sort()).toEqual(
      [
        [a, 120, true],
        [b, 120, true],
        [c, 300, true],
      ].sort(),
    );
    expect(entries.reduce((s, e) => s + e.amountSek, 0)).toBe(snap.totalSek);
    expect(await h.lastSeq(2027)).toBe(1);

    // The same snapshot is served again, and the period is now fully receipted.
    const again = await (await h.get(`/me/receipts/${snap.id}`, m)).json<ReceiptSnapshot>();
    expect(again).toEqual(snap);
    const after = await h.get("/me/receipts/preview?kind=calendar_year&key=2027", m);
    expect(after.status).toBe(409);
    expect(await after.json()).toMatchObject({ error: "nothing_to_receipt" });
  });

  it("3: settings edits after issue never change a stored receipt (frozen)", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const snap = await h.issueOk(m);
    await h.t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "X", receiptOrgName: "Nytt Namn" })
      .onConflictDoUpdate({ target: clubSettings.id, set: { receiptOrgName: "Nytt Namn" } });
    const again = await (await h.get(`/me/receipts/${snap.id}`, m)).json<ReceiptSnapshot>();
    expect(again.recipient.orgName).toBe(DEFAULT_SETTINGS.receipt.orgName);
  });

  it("4: an idempotent replay returns the same receipt with no second number", async () => {
    const m = await h.member();
    await h.paid(m, [100, 200]);
    const preview = await h.preview(m);
    const body = {
      kind: "calendar_year",
      key: "2027",
      previewHash: preview.previewHash,
      payer: { name: "Kim" },
      lineDescriptions: preview.lines.map((l) => l.description),
    };
    const first = await h.post("/me/receipts", body, m, "issue-key-1");
    expect(first.status).toBe(201);
    const replay = await h.post("/me/receipts", body, m, "issue-key-1");
    expect(replay.status).toBe(201);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await replay.json()).toEqual(await first.json());
    expect(await h.lastSeq(2027)).toBe(1);
    expect(await h.t.db.select().from(receipt)).toHaveLength(1);

    // A fresh key for the same period can't issue a second receipt for the same entries.
    const fresh = await h.post("/me/receipts", body, m, "issue-key-2");
    expect(fresh.status).toBe(409);
    expect(await h.lastSeq(2027)).toBe(1);
  });

  it("5: preview_stale when a new payment lands between preview and issue", async () => {
    const m = await h.member();
    await h.charge(m, 100);
    await h.charge(m, 200);
    await h.pay(m, 100); // only the first charge is paid
    h.clock.advance(60_000);
    const preview = await h.preview(m);
    expect(preview.totalSek).toBe(100);

    await h.pay(m, 200); // the second charge is now paid too
    const res = await h.post(
      "/me/receipts",
      {
        kind: "calendar_year",
        key: "2027",
        previewHash: preview.previewHash,
        payer: { name: "Kim" },
        lineDescriptions: preview.lines.map((l) => l.description),
      },
      m,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "preview_stale" });
    expect(await h.lastSeq(2027)).toBe(0);
    expect(await h.t.db.select().from(receipt)).toHaveLength(0);

    // A fresh preview issues both.
    const snap = await h.issueOk(m);
    expect(snap.totalSek).toBe(300);
  });

  it("13: receipt_details_missing when the org number is blank (no number burned)", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    await h.t.db.insert(clubSettings).values({ id: 1, clubName: "BOLT", receiptOrgNr: "   " });
    const { res } = await h.issue(m);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "receipt_details_missing" });
    expect(await h.lastSeq(2027)).toBe(0);
    expect(await h.t.db.select().from(receipt)).toHaveLength(0);

    await h.t.db.update(clubSettings).set({ receiptOrgNr: "802552-8749", receiptOrgName: "" });
    const again = await h.issue(m);
    expect(again.res.status).toBe(409);
    expect(await again.res.json()).toMatchObject({ error: "receipt_details_missing" });
  });

  it("maps body and domain errors to their codes (member locked vs admin editable)", async () => {
    const m = await h.member();
    await h.paid(m, [100, 300]);
    const preview = await h.preview(m);
    const base = {
      kind: "calendar_year",
      key: "2027",
      previewHash: preview.previewHash,
      payer: { name: "Kim" },
      lineDescriptions: preview.lines.map((l) => l.description),
    };
    const memberCases: [unknown, number, string][] = [
      [{ ...base, payer: { address: "a\nb\nc\nd" } }, 400, "invalid_payer"],
      [{ ...base, payer: { personnummer: "19811218-9875" } }, 400, "personnummer_invalid"],
      [{ ...base, kind: "club_year", key: "2026" }, 400, "invalid_period"],
      [{ ...base, kind: "decade" }, 400, "invalid_period"],
      [{ ...base, kind: "term", key: "t-unknown" }, 400, "invalid_period"],
      [{ ...base, previewHash: "0".repeat(64) }, 409, "preview_stale"],
      [{ ...base, payer: "Kim" }, 400, "invalid_body"],
      [{ ...base, lineDescriptions: "x" }, 400, "invalid_body"],
      [{ ...base, previewHash: 7 }, 400, "invalid_body"],
    ];
    for (const [body, status, error] of memberCases) {
      const res = await h.post("/me/receipts", body, m);
      expect([res.status, await res.json()]).toEqual([status, { error }]);
    }
    const adminCases: [unknown, number, string][] = [
      [{ ...base, payer: { name: "  " } }, 400, "invalid_payer"],
      [{ ...base, payer: { name: "x".repeat(81) } }, 400, "invalid_payer"],
      [{ ...base, lineDescriptions: [] }, 400, "invalid_lines"],
      [{ ...base, lineDescriptions: [...base.lineDescriptions, "extra"] }, 400, "invalid_lines"],
      [
        { ...base, lineDescriptions: base.lineDescriptions.map(() => "x".repeat(121)) },
        400,
        "invalid_lines",
      ],
    ];
    for (const [body, status, error] of adminCases) {
      const res = await h.post(`/admin/members/${m.id}/receipts`, body, h.admin);
      expect([res.status, await res.json()]).toEqual([status, { error }]);
    }
    expect(await h.lastSeq(2027)).toBe(0);

    // Member can omit payer.name and lineDescriptions completely; admin can customize both.
    const adminOk = await h.post(
      `/admin/members/${m.id}/receipts`,
      {
        ...base,
        payer: { name: "  Parent Pay  ", address: null, personnummer: null },
        lineDescriptions: preview.lines.map((_l, i) => `  Admin Rad ${String(i + 1)}  `),
      },
      h.admin,
    );
    expect(adminOk.status).toBe(201);
    const adminSnap = await adminOk.json<ReceiptSnapshot>();
    expect(adminSnap.payer.name).toBe("Parent Pay");
    expect(adminSnap.lines.map((l) => l.description)).toEqual(["Admin Rad 1"]);
  });
});

describe("year rollover by the Clock (S12.5 item 8)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness("2026-12-20T10:00:00Z");
  });

  afterEach(async () => {
    await h.close();
  });

  it("23:59 Stockholm on Dec 31 gives 2026xxxx; 00:01 gives 20270001", async () => {
    const a = await h.member();
    const b = await h.member();
    const c = await h.member();
    await h.paid(a, [100]);
    await h.paid(b, [100]);
    await h.paid(c, [100]);
    const opts = { kind: "calendar_year", key: "2026" };

    h.clock.set("2026-12-31T22:59:00Z"); // 23:59 Stockholm (CET, UTC+1)
    const late = await h.issueOk(a, opts);
    expect(late.number).toBe("20260001");
    expect(late.issuedOn).toBe("2026-12-31");

    h.clock.set("2026-12-31T23:01:00Z"); // 00:01 Stockholm, Jan 1 2027
    const early = await h.issueOk(b, opts);
    expect(early.number).toBe("20270001");
    expect(early.issuedOn).toBe("2027-01-01");
    const next = await h.issueOk(c, opts);
    expect(next.number).toBe("20270002");
    expect(await h.lastSeq(2026)).toBe(1);
    expect(await h.lastSeq(2027)).toBe(2);
  });
});

describe("reissue, void and non-active reads (S12.5 items 9, 10, 17, 18)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const reissueBody = (snap: ReceiptSnapshot, name = "Kim Fixed", personnummer?: string) => ({
    payer: { name, address: "Ny gata 2", personnummer },
    lineDescriptions: snap.lines.map((l) => `${l.description} (rättad)`),
  });

  it("9: reissue replaces the old receipt: same entries and amounts, new number; reissuing a replaced one → 409", async () => {
    const m = await h.member();
    await h.paid(m, [100, 200]);
    const old = await h.issueOk(m);
    const oldEntries = await h.entriesOf(old.id);

    h.clock.advance(3_600_000);
    // Member reissue locks payer.name to member.displayName and preserves frozen line descriptions.
    const res = await h.post(
      `/me/receipts/${old.id}/reissue`,
      reissueBody(old, "Someone Else", PNR_SHORT),
      m,
    );
    expect(res.status).toBe(201);
    const fresh = await res.json<ReceiptSnapshot>();
    expect(fresh.number).toBe("20270002");
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.payer).toEqual({
      name: m.displayName,
      address: "Ny gata 2",
      personnummer: PNR_LONG,
    });
    expect(fresh.lines).toEqual(old.lines);
    expect(fresh.totalSek).toBe(old.totalSek);
    expect(fresh.periodLabel).toBe(old.periodLabel);

    const oldRow = await h.receiptRow(old.id);
    expect(oldRow).toMatchObject({ status: "replaced", statusChangedBy: m.id });
    expect((await h.entriesOf(old.id)).every((e) => !e.active)).toBe(true);
    const newRow = await h.receiptRow(fresh.id);
    expect(newRow).toMatchObject({
      replacesReceiptId: old.id,
      periodKind: oldRow.periodKind,
      periodKey: oldRow.periodKey,
      memberId: m.id,
      issuedBy: m.id,
    });
    const newEntries = await h.entriesOf(fresh.id);
    expect(newEntries.map((e) => [e.ledgerEntryId, e.amountSek, e.active]).sort()).toEqual(
      oldEntries.map((e) => [e.ledgerEntryId, e.amountSek, true]).sort(),
    );

    // Reissuing the replaced receipt is refused, member or admin, and burns no number.
    const again = await h.post(`/me/receipts/${old.id}/reissue`, reissueBody(old), m);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "not_active" });
    const adminAgain = await h.post(`/admin/receipts/${old.id}/reissue`, reissueBody(old), h.admin);
    expect(adminAgain.status).toBe(409);
    expect(await h.lastSeq(2027)).toBe(2);

    // The member list: active first, then the replaced one pointing at its replacement.
    const list = await (await h.get("/me/receipts", m)).json<{ receipts: ReceiptListItem[] }>();
    expect(
      list.receipts.map((r) => [r.number, r.status, r.replacedById, r.replacedByNumber]),
    ).toEqual([
      ["20270002", "active", null, null],
      ["20270001", "replaced", fresh.id, "20270002"],
    ]);
  });

  it("9: reissue validates the new payer and line text (member vs admin)", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const old = await h.issueOk(m);
    const memberBad = await h.post(
      `/me/receipts/${old.id}/reissue`,
      { payer: { personnummer: "123" } },
      m,
    );
    expect([memberBad.status, await memberBad.json()]).toEqual([
      400,
      { error: "personnummer_invalid" },
    ]);
    const adminCases: [unknown, string][] = [
      [{ ...reissueBody(old), lineDescriptions: [] }, "invalid_lines"],
      [{ ...reissueBody(old), payer: { name: "" } }, "invalid_payer"],
      [{ ...reissueBody(old), payer: { name: "K", personnummer: "123" } }, "personnummer_invalid"],
    ];
    for (const [body, error] of adminCases) {
      const res = await h.post(`/admin/receipts/${old.id}/reissue`, body, h.admin);
      expect([res.status, await res.json()]).toEqual([400, { error }]);
    }
    expect((await h.receiptRow(old.id)).status).toBe("active");
  });

  it("9: an admin reissues anyone's receipt with custom payer name and line descriptions", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const old = await h.issueOk(m);
    const res = await h.post(`/admin/receipts/${old.id}/reissue`, reissueBody(old), h.admin);
    expect(res.status).toBe(201);
    const fresh = await res.json<ReceiptSnapshot>();
    expect(fresh.payer.name).toBe("Kim Fixed");
    expect(fresh.lines).toEqual(
      old.lines.map((l) => ({ ...l, description: `${l.description} (rättad)` })),
    );
    expect(await h.receiptRow(fresh.id)).toMatchObject({ issuedBy: h.admin.id, memberId: m.id });
    expect(await h.receiptRow(old.id)).toMatchObject({
      status: "replaced",
      statusChangedBy: h.admin.id,
    });
  });

  it("10: void frees the entries for a new statement; voiding twice → 409", async () => {
    const m = await h.member();
    const ids = await h.paid(m, [100, 200]);
    const first = await h.issueOk(m);

    const bad = await h.post(`/admin/receipts/${first.id}/void`, { reason: "   " }, h.admin);
    expect([bad.status, await bad.json()]).toEqual([400, { error: "invalid_reason" }]);
    const long = await h.post(
      `/admin/receipts/${first.id}/void`,
      { reason: "x".repeat(501) },
      h.admin,
    );
    expect(long.status).toBe(400);

    const res = await h.post(
      `/admin/receipts/${first.id}/void`,
      { reason: "  Fel person  " },
      h.admin,
    );
    expect([res.status, await res.json()]).toEqual([200, { status: "voided" }]);
    expect(await h.receiptRow(first.id)).toMatchObject({
      status: "voided",
      voidReason: "Fel person",
      statusChangedBy: h.admin.id,
    });
    expect((await h.entriesOf(first.id)).every((e) => !e.active)).toBe(true);

    const second = await h.issueOk(m);
    expect(second.number).toBe("20270002");
    expect((await h.entriesOf(second.id)).map((e) => e.ledgerEntryId).sort()).toEqual(
      [...ids].sort(),
    );

    const again = await h.post(`/admin/receipts/${first.id}/void`, { reason: "igen" }, h.admin);
    expect([again.status, await again.json()]).toEqual([409, { error: "not_active" }]);
    // A voided receipt can't be reissued either.
    const reissue = await h.post(
      `/admin/receipts/${first.id}/reissue`,
      reissueBody(first),
      h.admin,
    );
    expect(reissue.status).toBe(409);

    const list = await (await h.get("/me/receipts", m)).json<{ receipts: ReceiptListItem[] }>();
    expect(list.receipts.map((r) => [r.number, r.status, r.voidReason])).toEqual([
      ["20270002", "active", null],
      ["20270001", "voided", "Fel person"],
    ]);
  });

  it("17: a member gets 410 with status only for a replaced or voided receipt; the admin view shows everything", async () => {
    const m = await h.member({ displayName: "Kim Ek" });
    await h.paid(m, [100]);
    const old = await h.issueOk(m, { payer: { name: "Kim Ek", personnummer: PNR_LONG } });
    const fresh = await (
      await h.post(`/me/receipts/${old.id}/reissue`, reissueBody(old), m)
    ).json<ReceiptSnapshot>();
    await h.post(`/admin/receipts/${fresh.id}/void`, { reason: "Dubblett" }, h.admin);

    const replaced = await h.get(`/me/receipts/${old.id}`, m);
    expect(replaced.status).toBe(410);
    const replacedBody = await replaced.json<Record<string, unknown>>();
    expect(replacedBody).toEqual({
      error: "receipt_not_active",
      status: "replaced",
      replacedById: fresh.id,
      replacedByNumber: fresh.number,
      voidReason: null,
    });

    const voided = await h.get(`/me/receipts/${fresh.id}`, m);
    expect(voided.status).toBe(410);
    const voidedBody = await voided.json<Record<string, unknown>>();
    expect(voidedBody).toEqual({
      error: "receipt_not_active",
      status: "voided",
      replacedById: null,
      replacedByNumber: null,
      voidReason: "Dubblett",
    });
    for (const body of [replacedBody, voidedBody]) {
      for (const key of ["lines", "payer", "recipient", "totalSek", "personnummer"]) {
        expect(body).not.toHaveProperty(key);
      }
    }

    const adminOld = await (
      await h.get(`/admin/receipts/${old.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(adminOld).toMatchObject({
      id: old.id,
      number: old.number,
      status: "replaced",
      payer: old.payer,
      recipient: old.recipient,
      lines: old.lines,
      totalSek: old.totalSek,
      layoutVersion: old.layoutVersion,
      memberId: m.id,
      memberName: "Kim Ek",
      issuedByName: "Kim Ek",
      replacedById: fresh.id,
      replacedByNumber: fresh.number,
      voidReason: null,
      needsReview: false,
      stateHash: null,
      reviewDetail: [],
    });
    const adminVoided = await (
      await h.get(`/admin/receipts/${fresh.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(adminVoided).toMatchObject({
      status: "voided",
      voidReason: "Dubblett",
      lines: fresh.lines,
    });
  });

  it("18: layout_version is CURRENT_LAYOUT_VERSION at issue, and reissue stamps the current version", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const old = await h.issueOk(m);
    expect(old.layoutVersion).toBe(CURRENT_LAYOUT_VERSION);
    expect((await h.receiptRow(old.id)).layoutVersion).toBe(CURRENT_LAYOUT_VERSION);

    // Simulate a receipt issued under a different layout (CHECK requires layout_version >= 1
    // and receipt_immutable blocks direct column edits).
    await h.t.db.execute(sql`ALTER TABLE receipt DISABLE TRIGGER receipt_immutable`);
    try {
      await h.t.db
        .update(receipt)
        .set({ layoutVersion: CURRENT_LAYOUT_VERSION + 1 })
        .where(eq(receipt.id, old.id));
    } finally {
      await h.t.db.execute(sql`ALTER TABLE receipt ENABLE TRIGGER receipt_immutable`);
    }
    const fresh = await (
      await h.post(`/me/receipts/${old.id}/reissue`, reissueBody(old), m)
    ).json<ReceiptSnapshot>();
    expect(fresh.layoutVersion).toBe(CURRENT_LAYOUT_VERSION);
    expect((await h.receiptRow(fresh.id)).layoutVersion).toBe(CURRENT_LAYOUT_VERSION);
    expect((await h.receiptRow(old.id)).layoutVersion).toBe(CURRENT_LAYOUT_VERSION + 1);
  });
});

/** Public tables whose rows (as text) contain any needle, sorted. */
async function tablesContaining(h: Harness, needles: string[]): Promise<string[]> {
  const tables = await h.t.db.execute<{ name: string }>(
    sql`select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  const hits: string[] = [];
  for (const { name } of tables.rows) {
    const rows = await h.t.db.execute<{ row: string }>(
      sql`select t::text as row from ${sql.identifier(name)} t`,
    );
    const text = rows.rows
      .map((r) => r.row)
      .join("\n")
      .replaceAll("-", "");
    if (needles.some((n) => text.includes(n.replaceAll("-", "")))) hits.push(name);
  }
  return hits.sort();
}

describe("inbox notice and audit (S12.5 items 12, 14)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it("12: an admin issuing for a member writes one inbox row and zero outbound_push rows", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const base = `/admin/members/${m.id}/receipts`;
    const preview = await h.preview(h.admin, { base });
    const res = await h.post(
      base,
      {
        kind: "calendar_year",
        key: "2027",
        previewHash: preview.previewHash,
        payer: { name: preview.payerDefaults.name },
        lineDescriptions: preview.lines.map((l) => l.description),
      },
      h.admin,
    );
    expect(res.status).toBe(201);
    const snap = await res.json<ReceiptSnapshot>();
    expect(await h.receiptRow(snap.id)).toMatchObject({ memberId: m.id, issuedBy: h.admin.id });

    const inbox = await h.t.db.select().from(notification);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      memberId: m.id,
      category: "payment_status",
      title: `Receipt ${snap.number} Ready`,
      body: "Your receipt for 2027 is ready in Money.",
      link: "/money/receipts",
      idempotencyKey: `receipt-ready:${snap.id}`,
    });
    expect(await h.t.db.select().from(outboundPush)).toHaveLength(0);

    // An admin reissue for the member sends the same inbox-only notice with the new number;
    // the member's own reissue sends nothing.
    const fresh = await (
      await h.post(
        `/admin/receipts/${snap.id}/reissue`,
        { payer: { name: "Kim" }, lineDescriptions: snap.lines.map((l) => l.description) },
        h.admin,
      )
    ).json<ReceiptSnapshot>();
    await h.post(
      `/me/receipts/${fresh.id}/reissue`,
      { payer: { name: "Kim" }, lineDescriptions: fresh.lines.map((l) => l.description) },
      m,
    );
    const after = await h.t.db.select().from(notification);
    expect(after.map((n) => [n.title, n.idempotencyKey]).sort()).toEqual(
      [
        [`Receipt ${snap.number} Ready`, `receipt-ready:${snap.id}`],
        [`Receipt ${fresh.number} Ready`, `receipt-ready:${fresh.id}`],
      ].sort(),
    );
    expect(await h.t.db.select().from(outboundPush)).toHaveLength(0);
  });

  it("12: a self-issue writes no inbox row (member route, and an admin issuing for themselves)", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    await h.issueOk(m);
    await h.paid(h.admin, [100]);
    await h.issueOk(h.admin, { base: `/admin/members/${h.admin.id}/receipts` });
    expect(await h.t.db.select().from(notification)).toHaveLength(0);
    expect(await h.t.db.select().from(outboundPush)).toHaveLength(0);
  });

  it("14: an admin issuing for a member with a personnummer leaves digits in `receipt` only", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const { res } = await h.issue(h.admin, {
      base: `/admin/members/${m.id}/receipts`,
      payer: { name: "Kim", address: "Gatan 1", personnummer: PNR_SHORT },
    });
    expect(res.status).toBe(201);
    expect(await tablesContaining(h, ["8112189876", "1218-9876", "Gatan 1"])).toEqual(["receipt"]);
  });

  it("14: no personnummer appears in audit_log for issue, reissue, void or keep", async () => {
    const m = await h.member();
    const [a] = await h.paid(m, [100, 200]);
    const issued = await h.issueOk(m, { payer: { name: "Kim", personnummer: PNR_SHORT } });
    const reissued = await (
      await h.post(
        `/me/receipts/${issued.id}/reissue`,
        {
          payer: { name: "Kim", personnummer: PNR_LONG },
          lineDescriptions: issued.lines.map((l) => l.description),
        },
        m,
      )
    ).json<ReceiptSnapshot>();
    await h.reverse(a ?? "");
    const view = await (
      await h.get(`/admin/receipts/${reissued.id}`, h.admin)
    ).json<AdminReceiptView>();
    expect(view.needsReview).toBe(true);
    const keep = await h.post(
      `/admin/receipts/${reissued.id}/keep`,
      { stateHash: view.stateHash },
      h.admin,
    );
    expect(keep.status).toBe(200);
    expect(
      (await h.post(`/admin/receipts/${reissued.id}/void`, { reason: "Test" }, h.admin)).status,
    ).toBe(200);

    const rows = await h.t.db.select().from(auditLog);
    const receiptRows = rows.filter((r) => r.entity === "receipt");
    expect(receiptRows.map((r) => r.action).sort()).toEqual(
      ["receipt.issue", "receipt.keep", "receipt.reissue", "receipt.void"].sort(),
    );
    // No personnummer in any form, not even masked: full, short, digits only, last 4 or last 2.
    const text = JSON.stringify(rows);
    for (const needle of [PNR_LONG, PNR_SHORT, "198112189876", "8112189876", "9876", "••"]) {
      expect(text).not.toContain(needle);
    }
    // No personnummer-shaped digits in any audit payload value (ids and hashes are random hex,
    // so they are skipped; receipt numbers are 8 digits and don't match).
    const PNR_SHAPE = /(?<!\d)(?:\d{6}|\d{8})[-+]?\d{4}(?!\d)/;
    const SKIP = new Set(["receiptId", "replacesReceiptId", "memberId", "reviewAckHash"]);
    const leaves = (value: unknown, key = ""): [string, string][] =>
      value !== null && typeof value === "object"
        ? Object.entries(value).flatMap(([k, v]) => leaves(v, k))
        : [[key, String(value)]];
    for (const row of receiptRows) {
      for (const raw of [row.before, row.after]) {
        const parsed: unknown = JSON.parse(raw ?? "null");
        for (const [key, value] of leaves(parsed)) {
          expect(key, row.action).not.toMatch(/^personnummer$/i);
          if (!SKIP.has(key)) expect(value, `${row.action} ${key}`).not.toMatch(PNR_SHAPE);
        }
      }
    }
    // Every table in the public schema: personnummer digits may live in `receipt` only
    // (reviewer B's sweep found copies in `idempotency_record` before the locator design).
    expect(
      await tablesContaining(h, ["198112189876", "8112189876", "1218-9876", "12189876"]),
    ).toEqual(["receipt"]);
    const issueRow = receiptRows.find((r) => r.action === "receipt.issue");
    expect(JSON.parse(issueRow?.after ?? "{}")).toMatchObject({
      number: issued.number,
      payerName: m.displayName,
      hasAddress: false,
      hasPersonnummer: true,
      totalSek: 300,
    });
  });
});

describe("printable text (integrator rule: unprintable_text)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it("refuses text the PDF can't draw, naming the field, on issue and reissue", async () => {
    const m = await h.member();
    await h.t.db.insert(ledgerEntry).values({
      id: "le-unprint-cf",
      memberId: m.id,
      kind: "charge",
      amountSek: 100,
      reason: "club_fee",
      createdBy: h.admin.id,
      idempotencyKey: "t-unprint-cf",
      createdAt: h.clock.now(),
    });
    await h.t.db.insert(clubFee).values({
      id: "cf-unprint",
      memberId: m.id,
      clubYear: 2026,
      season: "spring",
      kind: "charged",
      amountSek: 100,
      ledgerEntryId: "le-unprint-cf",
    });
    await h.paid(m, [300], 400);
    const preview = await h.preview(m);
    const base = {
      kind: "calendar_year",
      key: "2027",
      previewHash: preview.previewHash,
      payer: { name: "Åsa Öberg-Ñúñez" },
      lineDescriptions: preview.lines.map((l) => l.description),
    };
    // Member address unprintable → 400
    const badAddr = await h.post("/me/receipts", { ...base, payer: { address: "Gatan → 1" } }, m);
    expect([badAddr.status, await badAddr.json()]).toEqual([
      400,
      { error: "unprintable_text", field: "payer.address" },
    ]);
    // Member with unprintable profile displayName → 409 guiding them to Profile
    const badNameMember = await h.member({ displayName: "Kim 😀" });
    await h.paid(badNameMember, [100]);
    const badPreview = await h.preview(badNameMember);
    const badProfile = await h.post(
      "/me/receipts",
      {
        kind: "calendar_year",
        key: "2027",
        previewHash: badPreview.previewHash,
        payer: {},
      },
      badNameMember,
    );
    expect([badProfile.status, await badProfile.json()]).toEqual([
      409,
      {
        error: "unprintable_text",
        field: "payer.name",
        message: "Your profile name can't be printed on a receipt. Update it in Profile first.",
      },
    ]);

    // Admin issue & reissue validate name, address and line descriptions (400).
    const adminCases: [unknown, string][] = [
      [{ ...base, payer: { name: "Kim 😀" } }, "payer.name"],
      [{ ...base, payer: { name: "Kim", address: "Gatan → 1" } }, "payer.address"],
      [
        { ...base, lineDescriptions: ["Avgift 日本", base.lineDescriptions[1]] },
        "lineDescriptions[0]",
      ],
      [
        { ...base, lineDescriptions: [base.lineDescriptions[0], "Avgift ≥ 2"] },
        "lineDescriptions[1]",
      ],
    ];
    for (const [body, field] of adminCases) {
      const res = await h.post(`/admin/members/${m.id}/receipts`, body, h.admin);
      expect([res.status, await res.json()]).toEqual([400, { error: "unprintable_text", field }]);
    }
    expect(await h.lastSeq(2027)).toBe(0);

    // Latin-1/Extended-A names, en dashes and curly quotes are fine.
    const ok = await h.post(
      `/admin/members/${m.id}/receipts`,
      { ...base, lineDescriptions: base.lineDescriptions.map((d) => `${d} – “ok”`) },
      h.admin,
    );
    expect(ok.status).toBe(201);
    const snap = await ok.json<ReceiptSnapshot>();

    const reissue = await h.post(
      `/admin/receipts/${snap.id}/reissue`,
      { payer: { name: "Kim ☃" }, lineDescriptions: snap.lines.map((l) => l.description) },
      h.admin,
    );
    expect([reissue.status, await reissue.json()]).toEqual([
      400,
      { error: "unprintable_text", field: "payer.name" },
    ]);
  });
});

describe("unprintable label, recipient and default lines (review of #234, fix 4; probe P-D)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const LABEL_MESSAGE =
    "This period's name can't be printed on a receipt. Ask an admin to rename the term.";
  const RECIPIENT_MESSAGE =
    "The club's receipt details can't be printed. An admin can fix them in Settings under Receipt Details.";
  const LINE_MESSAGE = "This line's text can't be printed. Edit it on the issue sheet.";
  const MEMBER_LINE_MESSAGE =
    "An item description can't be printed on a receipt. Ask an admin to issue it.";

  it("a term named `Sommar 🏸 2027` gives 409 at preview and issue; no number is used", async () => {
    await h.t.db.insert(term).values({
      id: "t-sommar",
      name: "Sommar 🏸 2027",
      startsOn: "2027-01-01",
      endsOn: "2027-06-30",
      season: null,
      clubYear: null,
      status: "active",
    });
    const m = await h.member();
    await h.paid(m, [100]);
    const preview = await h.get("/me/receipts/preview?kind=term&key=t-sommar", m);
    expect([preview.status, await preview.json()]).toEqual([
      409,
      { error: "unprintable_text", field: "periodLabel", message: LABEL_MESSAGE },
    ]);
    const adminPreview = await h.get(
      `/admin/members/${m.id}/receipts/preview?kind=term&key=t-sommar`,
      h.admin,
    );
    expect(adminPreview.status).toBe(409);

    // A client that skips the preview still can't issue it (hash computed the same way).
    const cal = await h.preview(m); // calendar year: printable label
    const issue = await h.post(
      "/me/receipts",
      {
        kind: "term",
        key: "t-sommar",
        previewHash: cal.previewHash,
        payer: { name: "Kim" },
        lineDescriptions: ["Avgift"],
      },
      m,
    );
    expect(issue.status).toBe(409);
    expect(await h.lastSeq(2027)).toBe(0);

    // The calendar-year statement prints, but its default line carries the term name:
    // member gets 409 asking an admin to issue; admin gets 409 "edit it" when unchanged and succeeds when edited.
    expect(cal.periodLabel).toBe("Kalenderår 2027");
    expect(cal.lines[0]?.description).toContain("🏸");
    const { res: memberDflt } = await h.issue(m);
    expect([memberDflt.status, await memberDflt.json()]).toEqual([
      409,
      { error: "unprintable_text", field: "lineDescriptions[0]", message: MEMBER_LINE_MESSAGE },
    ]);
    const { res: adminDflt } = await h.issue(h.admin, {
      base: `/admin/members/${m.id}/receipts`,
    });
    expect([adminDflt.status, await adminDflt.json()]).toEqual([
      409,
      { error: "unprintable_text", field: "lineDescriptions[0]", message: LINE_MESSAGE },
    ]);
    const snap = await h.issueOk(h.admin, {
      base: `/admin/members/${m.id}/receipts`,
      descriptions: cal.lines.map(() => "Terminsavgift"),
    });
    const pdf = await drawReceiptPdf(snap, { loadAssets: loadAssetsFromDisk });
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe("%PDF-");
  });

  it("an unprintable recipient block gives 409 at preview, issue and reissue", async () => {
    const m = await h.member();
    await h.paid(m, [100, 200]);
    const ok = await h.issueOk(m);
    await h.t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", receiptOrgName: "BOLT IF 🏸" });
    const m2 = await h.member();
    await h.paid(m2, [100]);
    const preview = await h.get("/me/receipts/preview?kind=calendar_year&key=2027", m2);
    expect([preview.status, await preview.json()]).toEqual([
      409,
      { error: "unprintable_text", field: "recipient.orgName", message: RECIPIENT_MESSAGE },
    ]);
    const issue = await h.post(
      "/me/receipts",
      {
        kind: "calendar_year",
        key: "2027",
        previewHash: "x",
        payer: { name: "Kim" },
        lineDescriptions: ["Avgift"],
      },
      m2,
    );
    expect([issue.status, await issue.json()]).toEqual([
      409,
      { error: "unprintable_text", field: "recipient.orgName", message: RECIPIENT_MESSAGE },
    ]);
    const re = await h.post(
      `/me/receipts/${ok.id}/reissue`,
      { payer: { name: "Kim" }, lineDescriptions: ok.lines.map((l) => l.description) },
      m,
    );
    expect([re.status, await re.json()]).toEqual([
      409,
      { error: "unprintable_text", field: "recipient.orgName", message: RECIPIENT_MESSAGE },
    ]);
    expect(await h.lastSeq(2027)).toBe(1);
    expect((await h.receiptRow(ok.id)).status).toBe("active");
  });

  it("a reissue can't carry an unprintable frozen label or an unchanged unprintable line", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const snap = await h.issueOk(m);
    // Simulate a receipt frozen before this check existed.
    await h.t.db.execute(sql`ALTER TABLE receipt DISABLE TRIGGER receipt_immutable`);
    try {
      await h.t.db
        .update(receipt)
        .set({
          periodLabel: "Sommar 🏸 2027",
          lines: snap.lines.map((l) => ({ ...l, description: "Avgift 🏸" })),
        })
        .where(eq(receipt.id, snap.id));
    } finally {
      await h.t.db.execute(sql`ALTER TABLE receipt ENABLE TRIGGER receipt_immutable`);
    }
    const body = { payer: { name: "Kim" }, lineDescriptions: ["Avgift 🏸"] };
    const label = await h.post(`/me/receipts/${snap.id}/reissue`, body, m);
    expect([label.status, await label.json()]).toEqual([
      409,
      {
        error: "unprintable_text",
        field: "periodLabel",
        message: "This receipt's period name can't be printed. Void it and issue a new receipt.",
      },
    ]);
    await h.t.db.execute(sql`ALTER TABLE receipt DISABLE TRIGGER receipt_immutable`);
    try {
      await h.t.db
        .update(receipt)
        .set({ periodLabel: "Kalenderår 2027" })
        .where(eq(receipt.id, snap.id));
    } finally {
      await h.t.db.execute(sql`ALTER TABLE receipt ENABLE TRIGGER receipt_immutable`);
    }
    const memberLine = await h.post(`/me/receipts/${snap.id}/reissue`, body, m);
    expect([memberLine.status, await memberLine.json()]).toEqual([
      409,
      { error: "unprintable_text", field: "lineDescriptions[0]", message: MEMBER_LINE_MESSAGE },
    ]);
    const adminLine = await h.post(`/admin/receipts/${snap.id}/reissue`, body, h.admin);
    expect([adminLine.status, await adminLine.json()]).toEqual([
      409,
      { error: "unprintable_text", field: "lineDescriptions[0]", message: LINE_MESSAGE },
    ]);
    const edited = await h.post(
      `/admin/receipts/${snap.id}/reissue`,
      { ...body, lineDescriptions: ["Avgift"] },
      h.admin,
    );
    expect(edited.status).toBe(201);
  });
});

describe("admin register (GET /admin/receipts)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it("filters by status, q (number or member name), kind and key", async () => {
    const kim = await h.member({ displayName: "Kim Ek" });
    const ola = await h.member({ displayName: "Ola Berg" });
    await h.paid(kim, [100]);
    await h.paid(ola, [200]);
    const k1 = await h.issueOk(kim);
    const o1 = await h.issueOk(ola);
    await h.post(`/admin/receipts/${o1.id}/void`, { reason: "Fel" }, h.admin);

    const list = async (query: string) =>
      (await h.get(`/admin/receipts${query}`, h.admin)).json<{
        receipts: ReceiptListItem[];
        needsReviewCount: number;
      }>();
    expect((await list("")).receipts.map((r) => r.number)).toEqual([k1.number, o1.number]);
    expect((await list("?status=active")).receipts.map((r) => r.number)).toEqual([k1.number]);
    expect((await list("?status=voided")).receipts.map((r) => r.number)).toEqual([o1.number]);
    expect((await list("?status=replaced")).receipts).toEqual([]);
    expect((await list("?q=ola")).receipts.map((r) => r.memberName)).toEqual(["Ola Berg"]);
    expect((await list(`?q=${k1.number}`)).receipts.map((r) => r.id)).toEqual([k1.id]);
    expect((await list("?kind=calendar_year&key=2027")).receipts).toHaveLength(2);
    expect((await list("?kind=calendar_year&key=2026")).receipts).toHaveLength(0);
    expect((await list("")).needsReviewCount).toBe(0);
    const bad = await h.get("/admin/receipts?status=nope", h.admin);
    expect([bad.status, await bad.json()]).toEqual([400, { error: "invalid_status" }]);
    const badKind = await h.get("/admin/receipts?kind=decade", h.admin);
    expect([badKind.status, await badKind.json()]).toEqual([400, { error: "invalid_kind" }]);
  });

  it("escapes %, _, and \\ in ?q= and rejects NUL/lone surrogates in ?q= and ?key=", async () => {
    const lit = await h.member({ displayName: "A%B_C\\D" });
    const other = await h.member({ displayName: "AXBYCZD" });
    await h.paid(lit, [100]);
    await h.paid(other, [100]);
    const rLit = await h.issueOk(lit);
    await h.issueOk(other);

    const list = async (query: string) =>
      (await h.get(`/admin/receipts${query}`, h.admin)).json<{ receipts: ReceiptListItem[] }>();
    expect((await list(`?q=${encodeURIComponent("%")}`)).receipts.map((r) => r.id)).toEqual([
      rLit.id,
    ]);
    expect((await list(`?q=${encodeURIComponent("_")}`)).receipts.map((r) => r.id)).toEqual([
      rLit.id,
    ]);
    expect((await list(`?q=${encodeURIComponent("\\")}`)).receipts.map((r) => r.id)).toEqual([
      rLit.id,
    ]);
    expect(
      (await h.get(`/admin/receipts?q=${encodeURIComponent("a\u0000b")}`, h.admin)).status,
    ).toBe(400);
    expect(
      (await h.get(`/admin/receipts?key=${encodeURIComponent("2027\u0000")}`, h.admin)).status,
    ).toBe(400);
  });

  it("refuses issuing for an erased member (409 member_erased) and skips notify on reissue", async () => {
    const m = await h.member({ displayName: "Former" });
    await h.paid(m, [100]);
    const issued = await h.issueOk(m);
    await h.paid(m, [100]);
    await h.t.db.update(member).set({ status: "erased" }).where(eq(member.id, m.id));

    const preview = await h.preview(h.admin, { base: `/admin/members/${m.id}/receipts` });
    const refused = await h.post(
      `/admin/members/${m.id}/receipts`,
      {
        kind: "calendar_year",
        key: "2027",
        previewHash: preview.previewHash,
        payer: { name: "Former" },
        lineDescriptions: preview.lines.map((l) => l.description),
      },
      h.admin,
    );
    expect([refused.status, await refused.json()]).toEqual([409, { error: "member_erased" }]);

    const re = await h.post(
      `/admin/receipts/${issued.id}/reissue`,
      { payer: { name: "Former" }, lineDescriptions: issued.lines.map((l) => l.description) },
      h.admin,
    );
    expect(re.status).toBe(201);
    const notes = await h.t.db.select().from(notification).where(eq(notification.memberId, m.id));
    expect(notes).toEqual([]);
  });

  it("returns 409 receipt_sequence_exhausted and rolls back cleanly at seq 9999", async () => {
    await h.t.db.insert(receiptNumberSeq).values({ year: 2027, lastSeq: 9999 });
    const m = await h.member();
    await h.paid(m, [100]);
    const { res } = await h.issue(m);
    expect([res.status, await res.json()]).toEqual([409, { error: "receipt_sequence_exhausted" }]);
    expect(await h.lastSeq(2027)).toBe(9999);
    expect(await h.t.db.select().from(receipt)).toEqual([]);
  });
});
