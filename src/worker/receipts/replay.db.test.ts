/**
 * Idempotent replays of receipts POSTs (review of #234, fixes 2, 3 and nit 8). Ported from the
 * reviewer's probes P-C, P-C2, P-B, P-B2, P-I, P-E and P-E2, inverted to assert the fix:
 * - a replay is rebuilt from the database through a PII-free locator, so a voided or replaced
 *   receipt replays as 410 `receipt_not_active` and never as a drawable snapshot (⚑4);
 * - 4xx answers are not cached, so the same key can retry once the problem is fixed;
 * - a retry whose HTTP record was lost returns the stored receipt (or 410), never a 500.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Hono } from "hono";

import { clubSettings, idempotencyRecord, receipt, receiptEntry } from "../../../db/schema";
import type { ReceiptSnapshot } from "../../domain/receipts/types";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { requestIdMiddleware, type LogLine } from "../ops/logging";
import type { AppEnv } from "../types";
import receiptsRoutes from "./routes";
import { createHarness, ON_ENV, PNR_LONG, type Harness } from "./test-fixtures";

const NOT_ACTIVE_KEYS = ["lines", "payer", "recipient", "totalSek", "personnummer"];

describe("idempotent replays of receipts POSTs", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const issueBody = async (
    who: Parameters<Harness["preview"]>[0],
    base?: string,
    payer: Record<string, string> = { name: "Kim Ek" },
  ) => {
    const p = await h.preview(who, base === undefined ? {} : { base });
    return {
      kind: "calendar_year",
      key: "2027",
      previewHash: p.previewHash,
      payer,
      lineDescriptions: p.lines.map((l) => l.description),
    };
  };

  it("P-C: replaying the issue POST after a void → 410 status only, never a drawable snapshot", async () => {
    const m = await h.member({ displayName: "Kim Ek" });
    await h.paid(m, [100]);
    const body = await issueBody(m, undefined, {
      name: "Kim Ek",
      address: "Gatan 1\n191 37 Sollentuna",
      personnummer: PNR_LONG,
    });
    const first = await h.post("/me/receipts", body, m, "k-issue-1");
    expect(first.status).toBe(201);
    const snap = await first.json<ReceiptSnapshot>();

    // While active, a replay is the snapshot, rebuilt fresh, marked as replayed.
    const live = await h.post("/me/receipts", body, m, "k-issue-1");
    expect(live.status).toBe(201);
    expect(live.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await live.json()).toEqual(snap);

    expect(
      (await h.post(`/admin/receipts/${snap.id}/void`, { reason: "Återbetald" }, h.admin)).status,
    ).toBe(200);
    const replay = await h.post("/me/receipts", body, m, "k-issue-1");
    expect(replay.status).toBe(410);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    const gone = await replay.json<Record<string, unknown>>();
    expect(gone).toEqual({
      error: "receipt_not_active",
      status: "voided",
      replacedById: null,
      replacedByNumber: null,
      voidReason: "Återbetald",
    });
    for (const key of NOT_ACTIVE_KEYS) expect(gone).not.toHaveProperty(key);

    // A reissue replay once the replacement is voided (admin route) → 410 as well.
    const m2 = await h.member();
    await h.paid(m2, [150]);
    const old = await h.issueOk(m2);
    const reBody = { payer: { name: "X" }, lineDescriptions: old.lines.map((l) => l.description) };
    const re = await h.post(`/admin/receipts/${old.id}/reissue`, reBody, h.admin, "k-re-1");
    expect(re.status).toBe(201);
    const fresh = await re.json<ReceiptSnapshot>();
    await h.post(`/admin/receipts/${fresh.id}/void`, { reason: "Fel" }, h.admin);
    const reReplay = await h.post(`/admin/receipts/${old.id}/reissue`, reBody, h.admin, "k-re-1");
    expect(reReplay.status).toBe(410);
    expect(await reReplay.json()).toMatchObject({ error: "receipt_not_active", status: "voided" });

    // A replaced receipt replays as 410 pointing at its replacement.
    const m3 = await h.member();
    await h.paid(m3, [90]);
    const b3 = await issueBody(m3);
    const s3 = await (await h.post("/me/receipts", b3, m3, "k-issue-3")).json<ReceiptSnapshot>();
    const r3 = await (
      await h.post(
        `/me/receipts/${s3.id}/reissue`,
        { payer: { name: "Y" }, lineDescriptions: s3.lines.map((l) => l.description) },
        m3,
      )
    ).json<ReceiptSnapshot>();
    const replay3 = await h.post("/me/receipts", b3, m3, "k-issue-3");
    expect([replay3.status, await replay3.json()]).toEqual([
      410,
      {
        error: "receipt_not_active",
        status: "replaced",
        replacedById: r3.id,
        replacedByNumber: r3.number,
        voidReason: null,
      },
    ]);
  });

  it("P-C2: a bulk re-run after a void replays as 410 under the same key; freed entries are never issued under it", async () => {
    const m = await h.member();
    await h.paid(m, [100, 200]);
    const base = `/admin/members/${m.id}/receipts`;
    const key = `bulk-receipt:calendar_year:2027:${m.id}`;
    const run1 = await h.post(base, await issueBody(h.admin, base), h.admin, key);
    expect(run1.status).toBe(201);
    const issued = await run1.json<ReceiptSnapshot>();
    await h.post(`/admin/receipts/${issued.id}/void`, { reason: "Fel adress" }, h.admin);
    const run2 = await h.post(base, await issueBody(h.admin, base), h.admin, key);
    expect(run2.status).toBe(410);
    expect(run2.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await run2.json()).toMatchObject({ error: "receipt_not_active", status: "voided" });
    expect((await h.t.db.select().from(receiptEntry)).filter((e) => e.active)).toHaveLength(0);
    expect(await h.lastSeq(2027)).toBe(1);
  });

  it("P-B: a retry whose HTTP record was lost after a void → 410, no 500, no personnummer or address in any log line", async () => {
    const logs: LogLine[] = [];
    // Same wiring as src/worker/app.ts + index.ts onError, mounted under /api/v1.
    const app = new Hono<AppEnv>();
    app.use("*", requestIdMiddleware({ sink: (l) => logs.push(l), now: () => 0 }));
    app.route("/api/v1", receiptsRoutes);
    app.onError((error, c) => {
      c.var.logger.error("request.failed", { message: String(error) });
      return c.json({ error: "internal" }, 500);
    });
    const post = (path: string, body: unknown, clerk: string, key: string) =>
      app.request(
        path,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [TEST_IDENTITY_HEADER]: clerk,
            "Idempotency-Key": key,
          },
          body: JSON.stringify(body),
        },
        ON_ENV,
      );

    const m = await h.member();
    await h.paid(m, [100]);
    const body = await issueBody(m, undefined, {
      name: "Kim Ek",
      address: "Gatan 1\n191 37 Sollentuna",
      personnummer: PNR_LONG,
    });
    const first = await post("/api/v1/me/receipts", body, m.clerkUserId, "K-lost");
    expect(first.status).toBe(201);
    const snap = await first.json<ReceiptSnapshot>();
    const records = await h.t.db
      .select()
      .from(idempotencyRecord)
      .where(eq(idempotencyRecord.key, "K-lost"));
    // Nit 8: the route label carries /api/v1 once.
    expect(records.map((r) => r.route)).toEqual(["POST /api/v1/me/receipts"]);

    await h.t.db.delete(idempotencyRecord).where(eq(idempotencyRecord.key, "K-lost"));
    await h.post(`/admin/receipts/${snap.id}/void`, { reason: "Fel" }, h.admin);
    const seqBefore = await h.lastSeq(2027);

    for (let attempt = 0; attempt < 2; attempt++) {
      const retry = await post("/api/v1/me/receipts", body, m.clerkUserId, "K-lost");
      expect([retry.status, await retry.json()]).toEqual([
        410,
        {
          error: "receipt_not_active",
          status: "voided",
          replacedById: null,
          replacedByNumber: null,
          voidReason: "Fel",
        },
      ]);
    }
    expect(logs.filter((l) => l.event === "request.failed")).toEqual([]);
    const text = JSON.stringify(logs);
    for (const needle of [PNR_LONG, "Gatan 1", "Sollentuna", "9876"]) {
      expect(text).not.toContain(needle);
    }
    expect(await h.lastSeq(2027)).toBe(seqBefore);
  });

  it("P-B2: a retry whose HTTP record was lost, receipt still active → the stored receipt (201, replayed)", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const body = await issueBody(m);
    const first = await h.post("/me/receipts", body, m, "K-lost-2");
    expect(first.status).toBe(201);
    const snap = await first.json<ReceiptSnapshot>();
    await h.t.db.delete(idempotencyRecord).where(eq(idempotencyRecord.key, "K-lost-2"));
    const retry = await h.post("/me/receipts", body, m, "K-lost-2");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    expect(retry.headers.get("X-Internal-Idempotency-Skip-Store")).toBeNull();
    expect(await retry.json()).toEqual(snap);
    expect(await h.lastSeq(2027)).toBe(1);
    expect(
      await h.t.db.select().from(idempotencyRecord).where(eq(idempotencyRecord.key, "K-lost-2")),
    ).toEqual([]);

    // Same for a reissue whose record was lost.
    const reBody = {
      payer: { name: "Kim" },
      lineDescriptions: snap.lines.map((l) => l.description),
    };
    const re = await h.post(`/me/receipts/${snap.id}/reissue`, reBody, m, "K-lost-3");
    const fresh = await re.json<ReceiptSnapshot>();
    await h.t.db.delete(idempotencyRecord).where(eq(idempotencyRecord.key, "K-lost-3"));
    const reRetry = await h.post(`/me/receipts/${snap.id}/reissue`, reBody, m, "K-lost-3");
    expect(reRetry.status).toBe(201);
    expect(reRetry.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await reRetry.json()).toEqual(fresh);
    expect(await h.lastSeq(2027)).toBe(2);
  });

  it("P-I: the replay record stores a PII-free locator, never the payer, personnummer, address or lines", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const base = `/admin/members/${m.id}/receipts`;
    const res = await h.post(
      base,
      await issueBody(h.admin, base, { name: "Kim", address: "Gatan 1", personnummer: PNR_LONG }),
      h.admin,
      "K-pii",
    );
    expect(res.status).toBe(201);
    const snap = await res.json<ReceiptSnapshot>();
    const [rec] = await h.t.db
      .select()
      .from(idempotencyRecord)
      .where(eq(idempotencyRecord.key, "K-pii"));
    expect(rec?.actorId).toBe(h.admin.id);
    expect(rec?.responseStatus).toBe(201);
    expect(JSON.parse(rec?.responseBody ?? "null")).toEqual({ receiptId: snap.id });
    for (const needle of [PNR_LONG, "Gatan 1", "Kim", "lines", "payer"]) {
      expect(rec?.responseBody).not.toContain(needle);
    }
  });

  it("P-E: a 4xx is not cached: the bulk key succeeds on retry once the settings are fixed", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    await h.t.db.insert(clubSettings).values({ id: 1, clubName: "BOLT", receiptOrgNr: " " });
    const base = `/admin/members/${m.id}/receipts`;
    const body = await issueBody(h.admin, base);
    const key = `bulk-receipt:calendar_year:2027:${m.id}`;
    const r1 = await h.post(base, body, h.admin, key);
    expect([r1.status, await r1.json()]).toEqual([409, { error: "receipt_details_missing" }]);
    expect(
      await h.t.db.select().from(idempotencyRecord).where(eq(idempotencyRecord.key, key)),
    ).toEqual([]);
    await h.t.db.update(clubSettings).set({ receiptOrgNr: "802552-8749" });
    const r2 = await h.post(base, body, h.admin, key); // "Retry Failed"
    expect(r2.status).toBe(201);
    expect(r2.headers.get("Idempotent-Replayed")).toBeNull();
    expect(await h.t.db.select().from(receipt)).toHaveLength(1);
  });

  it("P-E2: after a 409 preview_stale, a refreshed preview under the same bulk key issues", async () => {
    const m = await h.member();
    await h.charge(m, 100);
    await h.charge(m, 200);
    await h.pay(m, 100);
    h.clock.advance(60_000);
    const base = `/admin/members/${m.id}/receipts`;
    const key = `bulk-receipt:calendar_year:2027:${m.id}`;
    const stale = await issueBody(h.admin, base);
    await h.pay(m, 200); // lands between preview and issue
    const r1 = await h.post(base, stale, h.admin, key);
    expect([r1.status, await r1.json()]).toEqual([409, { error: "preview_stale" }]);
    const r2 = await h.post(base, await issueBody(h.admin, base), h.admin, key);
    expect(r2.status).toBe(201);
    expect((await r2.json<ReceiptSnapshot>()).totalSek).toBe(300);
    expect(await h.t.db.select().from(receipt)).toHaveLength(1);
  });
});
