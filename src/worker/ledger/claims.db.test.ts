import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import {
  auditLog,
  idempotencyRecord,
  ledgerEntry,
  notification,
  paymentClaim,
} from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import claimsRoutes from "./claims";
import routes from "./routes";
import { createLedgerService } from "./service";

const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

interface ClaimBody {
  id: string;
  memberId: string;
  amountSek: number;
  paidOn: string;
  note: string | null;
  status: "pending" | "confirmed" | "rejected";
  rejectReason: string | null;
}

interface AdminClaimBody extends ClaimBody {
  displayName: string;
  paymentRef: string;
  balanceSek: number;
  isOwn: boolean;
}

describe("payment claims", () => {
  let t: TestDatabase;
  let clock: FixedClock;

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock("2027-03-01T10:00:00Z");
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
  });

  afterEach(async () => {
    configureRequestDeps({});
    await t.close();
  });

  const headers = (clerkUserId: string | undefined, key?: string) => ({
    "Content-Type": "application/json",
    ...(clerkUserId === undefined ? {} : { [TEST_IDENTITY_HEADER]: clerkUserId }),
    ...(key === undefined ? {} : { "Idempotency-Key": key }),
  });

  const get = async (path: string, clerkUserId?: string): Promise<Response> =>
    claimsRoutes.request(path, { headers: headers(clerkUserId) }, testEnv);

  const post = async (
    path: string,
    body: unknown,
    clerkUserId?: string,
    key?: string,
  ): Promise<Response> =>
    claimsRoutes.request(
      path,
      { method: "POST", headers: headers(clerkUserId, key), body: JSON.stringify(body) },
      testEnv,
    );

  const myClaims = async (clerkUserId: string) =>
    (await get("/me/payment-claims", clerkUserId)).json<{ claims: ClaimBody[] }>();

  const ledgerRows = (memberId: string) =>
    t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, memberId));

  async function owing(memberId: string, amountSek: number) {
    await createLedgerService({ db: t.db, clock }).charge({
      memberId,
      amountSek,
      reason: "adhoc",
      idempotencyKey: `charge-${memberId}`,
    });
  }

  async function claim(clerkUserId: string, amountSek = 500, key = crypto.randomUUID()) {
    const res = await post(
      "/me/payment-claims",
      { amountSek, paidOn: "2027-02-27", note: "Swish" },
      clerkUserId,
      key,
    );
    expect(res.status).toBe(201);
    return res.json<ClaimBody>();
  }

  describe("member claims", () => {
    it("a pending claim doesn't change the balance", async () => {
      const m = await makeMember(t.db);
      await owing(m.id, 500);
      const created = await claim(m.clerkUserId);

      expect(created).toMatchObject({
        memberId: m.id,
        amountSek: 500,
        paidOn: "2027-02-27",
        note: "Swish",
        status: "pending",
      });
      expect(await createLedgerService({ db: t.db, clock }).balance(m.id)).toBe(500);
      expect(await ledgerRows(m.id)).toHaveLength(1);

      const mine = await myClaims(m.clerkUserId);
      expect(mine.claims.map((c) => c.id)).toEqual([created.id]);
    });

    it("a double-tapped claim creates one claim", async () => {
      const m = await makeMember(t.db);
      const [a, b] = await Promise.all([
        post("/me/payment-claims", { amountSek: 100, paidOn: "2027-02-27" }, m.clerkUserId, "k"),
        post("/me/payment-claims", { amountSek: 100, paidOn: "2027-02-27" }, m.clerkUserId, "k"),
      ]);
      expect([a.status, b.status].sort()).toContain(201);
      expect(await t.db.select().from(paymentClaim)).toHaveLength(1);
    });

    it("a re-submitted claim with a fresh key is refused as a duplicate (F-I1-011)", async () => {
      const m = await makeMember(t.db);
      const first = await post(
        "/me/payment-claims",
        { amountSek: 100, paidOn: "2027-02-27" },
        m.clerkUserId,
        "key-a",
      );
      expect(first.status).toBe(201);
      const again = await post(
        "/me/payment-claims",
        { amountSek: 100, paidOn: "2027-02-27" },
        m.clerkUserId,
        "key-b",
      );
      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({ error: "duplicate_claim" });
      expect(await t.db.select().from(paymentClaim)).toHaveLength(1);

      // After the first claim is decided, an identical new claim is allowed again:
      // the guard exists to stop double-submits of one payment, not re-claims.
      const admin = await makeMember(t.db, { role: "admin" });
      const decided = await post(
        `/admin/payment-claims/${(await first.json<{ id: string }>()).id}/reject`,
        { reason: "not in the bank statement" },
        admin.clerkUserId,
        "r1",
      );
      expect(decided.status).toBe(200);
      const fresh = await post(
        "/me/payment-claims",
        { amountSek: 100, paidOn: "2027-02-27" },
        m.clerkUserId,
        "key-c",
      );
      expect(fresh.status).toBe(201);
      expect(await t.db.select().from(paymentClaim)).toHaveLength(2);
    });

    it("hashes Idempotency-Key into a URL-safe claim id so slashes never break confirm routes", async () => {
      const m = await makeMember(t.db);
      const admin = await makeMember(t.db, { role: "admin" });
      await owing(m.id, 150);

      const created = await post(
        "/me/payment-claims",
        { amountSek: 150, paidOn: "2027-02-27", note: "Swish" },
        m.clerkUserId,
        "ios/2027/claim+1",
      );
      expect(created.status).toBe(201);
      const body = await created.json<ClaimBody>();
      expect(body.id).toMatch(/^clm_[0-9a-f]{24}$/);

      const confirm = await post(
        `/admin/payment-claims/${body.id}/confirm`,
        {},
        admin.clerkUserId,
        "confirm-slash",
      );
      expect(confirm.status).toBe(200);
    });

    it("concurrent pending duplicate claims with distinct keys settle on one row and 409 duplicate_claim", async () => {
      const m = await makeMember(t.db);
      const [a, b] = await Promise.all([
        post(
          "/me/payment-claims",
          { amountSek: 200, paidOn: "2027-02-27" },
          m.clerkUserId,
          "race-key-1",
        ),
        post(
          "/me/payment-claims",
          { amountSek: 200, paidOn: "2027-02-27" },
          m.clerkUserId,
          "race-key-2",
        ),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      const loser = a.status === 409 ? a : b;
      expect(await loser.json()).toMatchObject({ error: "duplicate_claim" });
      expect(await t.db.select().from(paymentClaim)).toHaveLength(1);
    });

    it("lost idempotency_record replay returns 201 for matching payload and 409 on payload mismatch", async () => {
      const m = await makeMember(t.db);
      const first = await post(
        "/me/payment-claims",
        { amountSek: 250, paidOn: "2027-02-27" },
        m.clerkUserId,
        "lost-rec-key",
      );
      expect(first.status).toBe(201);
      const firstBody = await first.json<ClaimBody>();

      await t.db.delete(idempotencyRecord).where(eq(idempotencyRecord.key, "lost-rec-key"));

      const same = await post(
        "/me/payment-claims",
        { amountSek: 250, paidOn: "2027-02-27" },
        m.clerkUserId,
        "lost-rec-key",
      );
      expect(same.status).toBe(201);
      expect((await same.json<ClaimBody>()).id).toBe(firstBody.id);

      await t.db.delete(idempotencyRecord).where(eq(idempotencyRecord.key, "lost-rec-key"));

      const mismatchAmount = await post(
        "/me/payment-claims",
        { amountSek: 300, paidOn: "2027-02-27" },
        m.clerkUserId,
        "lost-rec-key",
      );
      expect(mismatchAmount.status).toBe(409);
      expect(await mismatchAmount.json()).toEqual({ error: "idempotency_key_payload_mismatch" });

      await t.db.delete(idempotencyRecord).where(eq(idempotencyRecord.key, "lost-rec-key"));

      const mismatchDate = await post(
        "/me/payment-claims",
        { amountSek: 250, paidOn: "2027-02-26" },
        m.clerkUserId,
        "lost-rec-key",
      );
      expect(mismatchDate.status).toBe(409);
      expect(await mismatchDate.json()).toEqual({ error: "idempotency_key_payload_mismatch" });
    });

    it("needs an Idempotency-Key, whole kronor above 0 and a paid-on date not in the future", async () => {
      const m = await makeMember(t.db);
      const at = (body: unknown, key: string | undefined = crypto.randomUUID()) =>
        post("/me/payment-claims", body, m.clerkUserId, key).then((r) => r.status);

      // at(…, undefined) would fall back to the default key, so post without one directly.
      const noKey = await post(
        "/me/payment-claims",
        { amountSek: 100, paidOn: "2027-02-27" },
        m.clerkUserId,
      );
      expect(noKey.status).toBe(400);
      expect(await at({ amountSek: 0, paidOn: "2027-02-27" })).toBe(400);
      expect(await at({ amountSek: 12.5, paidOn: "2027-02-27" })).toBe(400);
      expect(await at({ amountSek: "100", paidOn: "2027-02-27" })).toBe(400);
      expect(await at({ amountSek: 100, paidOn: "27/02/2027" })).toBe(400);
      expect(await at({ amountSek: 100, paidOn: "2027-02-30" })).toBe(400);
      expect(await at({ amountSek: 100, paidOn: "2027-03-02" })).toBe(400);
      expect(await at({ amountSek: 100, paidOn: "2027-03-01" })).toBe(201);
      expect(await t.db.select().from(paymentClaim)).toHaveLength(1);
    });

    it("lets an exited member claim; refuses anonymous and pending callers", async () => {
      const exited = await makeMember(t.db, { status: "inactive" });
      const pending = await makeMember(t.db, { status: "pending" });
      await claim(exited.clerkUserId);
      expect((await get("/me/payment-claims")).status).toBe(401);
      expect(
        (
          await post(
            "/me/payment-claims",
            { amountSek: 1, paidOn: "2027-02-27" },
            pending.clerkUserId,
            "x",
          )
        ).status,
      ).toBe(403);
    });

    it("members only see their own claims", async () => {
      const a = await makeMember(t.db);
      const b = await makeMember(t.db);
      await claim(a.clerkUserId);
      const seen = await myClaims(b.clerkUserId);
      expect(seen.claims).toEqual([]);
    });
  });

  describe("admin queue", () => {
    it("lists pending claims with member, balance and isOwn; members get 403", async () => {
      const admin = await makeMember(t.db, { role: "admin", displayName: "Ada" });
      await makeMember(t.db, { role: "admin" });
      const m = await makeMember(t.db, { displayName: "Bo" });
      await owing(m.id, 300);
      const mine = await claim(admin.clerkUserId, 50);
      const theirs = await claim(m.clerkUserId, 300);

      expect((await get("/admin/payment-claims", m.clerkUserId)).status).toBe(403);
      const res = await get("/admin/payment-claims", admin.clerkUserId);
      expect(res.status).toBe(200);
      const { claims } = await res.json<{ claims: AdminClaimBody[] }>();
      const byId = new Map(claims.map((c) => [c.id, c]));
      expect(byId.get(theirs.id)).toMatchObject({
        displayName: "Bo",
        balanceSek: 300,
        isOwn: false,
      });
      expect(byId.get(mine.id)).toMatchObject({ isOwn: true });

      await post(`/admin/payment-claims/${theirs.id}/confirm`, {}, admin.clerkUserId, "hist1");
      const after = await get("/admin/payment-claims", admin.clerkUserId);
      const afterBody = await after.json<{ claims: AdminClaimBody[]; history: AdminClaimBody[] }>();
      expect(afterBody.claims.map((c) => c.id)).toEqual([mine.id]);
      expect(afterBody.history.map((c) => c.id)).toEqual([theirs.id]);
      expect(afterBody.history[0]?.status).toBe("confirmed");
    });
  });

  describe("confirm", () => {
    it("confirming an over-limit claim proceeds with an explicit warning (F-I1-011)", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const m = await makeMember(t.db);
      await owing(m.id, 100);
      const c = await claim(m.clerkUserId, 500);

      const res = await post(`/admin/payment-claims/${c.id}/confirm`, {}, admin.clerkUserId, "k");
      // Decided behavior (2026-12-03): a 500 claim against 100 owed is a legitimate
      // prepayment — confirm succeeds, but the warning makes the credit explicit.
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        warning: "claim_exceeds_balance",
        balanceBeforeSek: 100,
      });
      expect(await createLedgerService({ db: t.db, clock }).balance(m.id)).toBe(-400);
    });

    it("creates exactly one linked payment, even when double-tapped", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const admin2 = await makeMember(t.db, { role: "admin" });
      const m = await makeMember(t.db);
      await owing(m.id, 500);
      const c = await claim(m.clerkUserId, 500);
      const path = `/admin/payment-claims/${c.id}/confirm`;

      // Same key twice at once, plus a second key and a second admin: one payment.
      const results = await Promise.all([
        post(path, {}, admin.clerkUserId, "tap"),
        post(path, {}, admin.clerkUserId, "tap"),
        post(path, {}, admin.clerkUserId, "tap-2"),
        post(path, {}, admin2.clerkUserId, "other"),
      ]);
      expect(results.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
      for (const r of results) expect([200, 409]).toContain(r.status);

      const payments = (await ledgerRows(m.id)).filter((r) => r.kind === "payment");
      expect(payments).toHaveLength(1);
      expect(payments[0]).toMatchObject({
        amountSek: -500,
        paymentClaimId: c.id,
        idempotencyKey: `claim:${c.id}`,
      });
      expect(await createLedgerService({ db: t.db, clock }).balance(m.id)).toBe(0);

      const [row] = await t.db.select().from(paymentClaim).where(eq(paymentClaim.id, c.id));
      expect(row?.status).toBe("confirmed");
      expect([admin.id, admin2.id]).toContain(row?.decidedBy);
      expect(row?.decidedAt?.toISOString()).toBe("2027-03-01T10:00:00.000Z");

      // A later confirm answers with the same payment and writes nothing.
      const again = await post(path, {}, admin2.clerkUserId, "later");
      expect(again.status).toBe(200);
      expect((await again.json<{ entryId: string }>()).entryId).toBe(payments[0]?.id);
      expect((await ledgerRows(m.id)).filter((r) => r.kind === "payment")).toHaveLength(1);

      const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, c.id));
      expect(audits.map((a) => a.action)).toEqual(["payment_claim.confirm"]);
      const notes = await t.db.select().from(notification).where(eq(notification.memberId, m.id));
      expect(notes).toHaveLength(1);
      expect(notes[0]?.category).toBe("payment_status");
    });

    it("an admin can't confirm their own claim, even as the only admin", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const c = await claim(admin.clerkUserId, 200);
      const res = await post(`/admin/payment-claims/${c.id}/confirm`, {}, admin.clerkUserId, "k");
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "own_claim" });
      expect(await ledgerRows(admin.id)).toHaveLength(0);
      const [row] = await t.db.select().from(paymentClaim).where(eq(paymentClaim.id, c.id));
      expect(row?.status).toBe("pending");
    });

    it("refuses members, unknown claims and rejected claims", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const m = await makeMember(t.db);
      const c = await claim(m.clerkUserId, 100);
      expect(
        (await post(`/admin/payment-claims/${c.id}/confirm`, {}, m.clerkUserId, "a")).status,
      ).toBe(403);
      expect(
        (await post("/admin/payment-claims/nope/confirm", {}, admin.clerkUserId, "b")).status,
      ).toBe(404);
      await post(
        `/admin/payment-claims/${c.id}/reject`,
        { reason: "Not received" },
        admin.clerkUserId,
        "c",
      );
      const res = await post(`/admin/payment-claims/${c.id}/confirm`, {}, admin.clerkUserId, "d");
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "claim_decided" });
      expect(await ledgerRows(m.id)).toHaveLength(0);
    });
  });

  describe("reject", () => {
    it("rejecting notifies the member with the reason and writes no money", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const m = await makeMember(t.db);
      await owing(m.id, 500);
      const c = await claim(m.clerkUserId, 500);

      const res = await post(
        `/admin/payment-claims/${c.id}/reject`,
        { reason: "  No transfer with your reference  " },
        admin.clerkUserId,
        "r1",
      );
      expect(res.status).toBe(200);

      const [row] = await t.db.select().from(paymentClaim).where(eq(paymentClaim.id, c.id));
      expect(row).toMatchObject({
        status: "rejected",
        rejectReason: "No transfer with your reference",
        decidedBy: admin.id,
      });
      expect(await createLedgerService({ db: t.db, clock }).balance(m.id)).toBe(500);

      const notes = await t.db.select().from(notification).where(eq(notification.memberId, m.id));
      expect(notes).toHaveLength(1);
      expect(notes[0]?.category).toBe("payment_status");
      expect(notes[0]?.body).toContain("No transfer with your reference");
      expect(notes[0]?.link).toBe("/money/claims");

      const mine = await myClaims(m.clerkUserId);
      expect(mine.claims[0]).toMatchObject({
        status: "rejected",
        rejectReason: "No transfer with your reference",
      });

      // A second reject (another key) changes nothing and notifies once.
      const again = await post(
        `/admin/payment-claims/${c.id}/reject`,
        { reason: "x" },
        admin.clerkUserId,
        "r2",
      );
      expect(again.status).toBe(200);
      expect(
        await t.db.select().from(notification).where(eq(notification.memberId, m.id)),
      ).toHaveLength(1);
      const [still] = await t.db.select().from(paymentClaim).where(eq(paymentClaim.id, c.id));
      expect(still?.rejectReason).toBe("No transfer with your reference");
    });

    it("needs a reason, refuses own claims and confirmed claims", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      await makeMember(t.db, { role: "admin" });
      const m = await makeMember(t.db);
      const c = await claim(m.clerkUserId, 100);
      const own = await claim(admin.clerkUserId, 100);

      expect(
        (await post(`/admin/payment-claims/${c.id}/reject`, {}, admin.clerkUserId, "a")).status,
      ).toBe(400);
      expect(
        (
          await post(
            `/admin/payment-claims/${c.id}/reject`,
            { reason: "  " },
            admin.clerkUserId,
            "b",
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await post(
            `/admin/payment-claims/${own.id}/reject`,
            { reason: "x" },
            admin.clerkUserId,
            "c",
          )
        ).status,
      ).toBe(403);

      expect(
        (await post(`/admin/payment-claims/${c.id}/confirm`, {}, admin.clerkUserId, "d")).status,
      ).toBe(200);
      const res = await post(
        `/admin/payment-claims/${c.id}/reject`,
        { reason: "x" },
        admin.clerkUserId,
        "e",
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "claim_decided" });
    });
  });

  it("the ledger area mounts the claim routes", async () => {
    expect((await routes.request("/me/payment-claims", {}, testEnv)).status).toBe(401);
    expect((await routes.request("/admin/payment-claims", {}, testEnv)).status).toBe(401);
  });
});
