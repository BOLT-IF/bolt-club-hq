import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { auditLog, clubSettings } from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import configRoutes from "../config/routes";
import settingsRoutes from "./routes";

const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

const IBAN = "SE4550000000058398257466";
const body = {
  clubName: "BOLT IF Badminton",
  bank: {
    accountHolder: "BOLT IF",
    bankName: "Swedbank",
    accountNumber: "8327-9 123 456 789-0",
    iban: IBAN,
    bankgiro: "5402-9681",
  },
  paymentInstructions: "Use your payment reference.",
  quietHours: { start: "21:30", end: "07:30" },
  autoPromoteCutoffMin: 120,
  clubFeeFallSek: 180,
  clubFeeSpringSek: 95,
  defaults: { capacity: 14, passPrice: 1200, adhocFee: 120 },
  accountCodes: { pass: "3010", adhoc: "3011" },
  rosterAppUrl: "https://roster.example.se/",
};

describe("club settings routes", () => {
  let t: TestDatabase;

  beforeEach(async () => {
    t = await createTestDatabase();
    configureRequestDeps({
      db: () => Promise.resolve(t.db),
      clock: new FixedClock("2027-01-01T10:00:00Z"),
    });
  });

  afterEach(async () => {
    configureRequestDeps({});
    await t.close();
  });

  const as = (clerkUserId?: string): Record<string, string> =>
    clerkUserId ? { [TEST_IDENTITY_HEADER]: clerkUserId } : {};

  const get = (path: string, who?: string) =>
    settingsRoutes.request(path, { headers: as(who) }, testEnv);

  const put = (payload: unknown, who?: string) =>
    settingsRoutes.request(
      "/admin/settings",
      {
        method: "PUT",
        headers: { ...as(who), "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      testEnv,
    );

  it("is admin only: 401 signed out, 403 for members and pending members", async () => {
    const member = await makeMember(t.db, { role: "member" });
    const pending = await makeMember(t.db, { role: "admin", status: "pending" });

    expect((await get("/admin/settings")).status).toBe(401);
    expect((await get("/admin/settings", member.clerkUserId)).status).toBe(403);
    expect((await get("/admin/settings", pending.clerkUserId)).status).toBe(403);
    expect((await put(body)).status).toBe(401);
    expect((await put(body, member.clerkUserId)).status).toBe(403);
    expect(await t.db.select().from(clubSettings)).toEqual([]);
  });

  it("returns the defaults before anything is saved", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const res = await get("/admin/settings", admin.clerkUserId);
    expect(res.status).toBe(200);
    const settings = await res.json<Record<string, unknown>>();
    expect(settings).toMatchObject({
      autoPromoteCutoffMin: 180,
      clubFeeFallSek: 160,
      clubFeeSpringSek: 85,
      quietHours: { start: "22:00", end: "08:00" },
      bank: null,
      rosterAppUrl: null,
    });
  });

  it("saves normalised settings, serves them back and audits the change", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const res = await put(body, admin.clerkUserId);
    expect(res.status).toBe(200);

    const saved = await (
      await get("/admin/settings", admin.clerkUserId)
    ).json<typeof body & { rosterAppUrl: string }>();
    expect(saved).toMatchObject({
      clubName: "BOLT IF Badminton",
      autoPromoteCutoffMin: 120,
      clubFeeFallSek: 180,
      clubFeeSpringSek: 95,
      rosterAppUrl: "https://roster.example.se",
      accountCodes: { pass: "3010", adhoc: "3011" },
      defaults: { capacity: 14, passPrice: 1200, adhocFee: 120 },
    });

    // A second save updates the singleton row, it never adds one.
    expect((await put({ ...body, clubName: "Renamed" }, admin.clerkUserId)).status).toBe(200);
    const rows = await t.db.select().from(clubSettings);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(1);
    expect(rows[0]?.clubName).toBe("Renamed");

    const audits = await t.db.select().from(auditLog).where(eq(auditLog.entity, "club_settings"));
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      actorId: admin.id,
      action: "settings.update",
      entityId: "1",
    });
    expect(audits[0]?.at.toISOString()).toBe("2027-01-01T10:00:00.000Z");
    expect(audits[1]?.before).toContain("BOLT IF Badminton");
  });

  it.each([
    [
      "bank name",
      { bank: { bankName: "x".repeat(81), accountNumber: "8327-9 123 456" } },
      "bank.bankName",
    ],
    ["account number", { bank: { accountNumber: "abc" } }, "bank.accountNumber"],
    ["IBAN", { bank: { iban: "SE4550000000058398257467" } }, "bank.iban"],
    ["bankgiro", { bank: { bankgiro: "5402-9682" } }, "bank.bankgiro"],
    ["roster URL", { rosterAppUrl: "javascript:alert(1)" }, "rosterAppUrl"],
    ["http roster URL", { rosterAppUrl: "http://roster.example.se" }, "rosterAppUrl"],
  ])("rejects an invalid %s with 400 and saves nothing", async (_name, patch, field) => {
    const admin = await makeMember(t.db, { role: "admin" });
    const res = await put({ ...body, ...patch }, admin.clerkUserId);
    expect(res.status).toBe(400);
    const error = await res.json<{ error: string; fields: Record<string, string> }>();
    expect(error.error).toBe("validation");
    expect(Object.keys(error.fields)).toContain(field);
    expect(await t.db.select().from(clubSettings)).toEqual([]);
    expect(await t.db.select().from(auditLog)).toEqual([]);
  });

  it("rejects malformed JSON with 400", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const res = await settingsRoutes.request(
      "/admin/settings",
      {
        method: "PUT",
        headers: { ...as(admin.clerkUserId), "content-type": "application/json" },
        body: "{nope",
      },
      testEnv,
    );
    expect(res.status).toBe(400);
  });

  it("saves bank name and account number without IBAN or bankgiro and serves them publicly", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const member = await makeMember(t.db, { role: "member" });
    const res = await put(
      {
        ...body,
        bank: {
          accountHolder: "BOLT IF",
          bankName: "Swedbank",
          accountNumber: "8327-9   123 456 789-0",
        },
      },
      admin.clerkUserId,
    );
    expect(res.status).toBe(200);

    const pub = await (
      await get("/settings/public", member.clerkUserId)
    ).json<{
      bank: Record<string, string>;
    }>();
    expect(pub.bank).toEqual({
      accountHolder: "BOLT IF",
      bankName: "Swedbank",
      accountNumber: "8327-9 123 456 789-0",
    });
  });

  it("serves the public subset to active and inactive members, never pending or the private fields", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const member = await makeMember(t.db, { role: "member" });
    const inactive = await makeMember(t.db, { status: "inactive" });
    const pending = await makeMember(t.db, { status: "pending" });
    await put(body, admin.clerkUserId);

    expect((await get("/settings/public")).status).toBe(401);
    expect((await get("/settings/public", pending.clerkUserId)).status).toBe(403);
    expect((await get("/settings/public", inactive.clerkUserId)).status).toBe(200);

    const res = await get("/settings/public", member.clerkUserId);
    expect(res.status).toBe(200);
    const pub = await res.json<Record<string, unknown>>();
    expect(Object.keys(pub).sort()).toEqual(
      ["bank", "clubName", "paymentInstructions", "quietHours", "rosterAppUrl"].sort(),
    );
    expect(pub).toMatchObject({
      clubName: "BOLT IF Badminton",
      bank: {
        bankName: "Swedbank",
        accountNumber: "8327-9 123 456 789-0",
        iban: IBAN,
        bankgiro: "5402-9681",
      },
      rosterAppUrl: "https://roster.example.se",
    });
    const text = JSON.stringify(pub);
    for (const secret of ["3010", "accountCodes", "autoPromoteCutoffMin", "defaults"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("/config stays anonymous and never leaks settings, bank details included", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    await put(body, admin.clerkUserId);

    const res = await configRoutes.request("/config", {}, testEnv);
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    for (const secret of [
      IBAN,
      "5402-9681",
      "8327-9 123 456 789-0",
      "Swedbank",
      "3010",
      "BOLT IF",
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("club settings receipt block (S12.2)", () => {
  let t: TestDatabase;
  const SEEDED = {
    orgName: "BOLT Idrottsförening",
    orgNr: "802552-8749",
    addressLine1: "Krögers Promenad 1",
    addressLine2: "Sollentuna 191 37",
    email: "styrelsen.boltif@gmail.com",
    reference: "Ashok Bommisetti",
  };
  const base = {
    clubName: "BOLT IF",
    bank: null,
    paymentInstructions: null,
    quietHours: null,
    autoPromoteCutoffMin: 180,
  };

  beforeEach(async () => {
    t = await createTestDatabase();
    configureRequestDeps({
      db: () => Promise.resolve(t.db),
      clock: new FixedClock("2027-01-01T10:00:00Z"),
    });
  });
  afterEach(async () => {
    configureRequestDeps({});
    await t.close();
  });

  const as = (id?: string): Record<string, string> => (id ? { [TEST_IDENTITY_HEADER]: id } : {});
  const get = (path: string, who?: string) =>
    settingsRoutes.request(path, { headers: as(who) }, testEnv);
  const put = (payload: unknown, who?: string) =>
    settingsRoutes.request(
      "/admin/settings",
      {
        method: "PUT",
        headers: { ...as(who), "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      testEnv,
    );

  it("returns the seeded receipt block before anything is saved", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const settings = await (
      await get("/admin/settings", admin.clerkUserId)
    ).json<{ receipt: unknown }>();
    expect(settings.receipt).toEqual(SEEDED);
  });

  it("saves a full receipt block, trimmed, and serves it back", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const receipt = { ...SEEDED, orgName: "  Nya Klubben  ", reference: " Kim Ek " };
    const res = await put({ ...base, receipt }, admin.clerkUserId);
    expect(res.status).toBe(200);
    const saved = await (
      await get("/admin/settings", admin.clerkUserId)
    ).json<{ receipt: unknown }>();
    expect(saved.receipt).toEqual({ ...SEEDED, orgName: "Nya Klubben", reference: "Kim Ek" });
    const [row] = await t.db.select().from(clubSettings);
    expect(row?.receiptOrgName).toBe("Nya Klubben");
    expect(row?.receiptReference).toBe("Kim Ek");
  });

  it("merges a partial receipt block and keeps the rest", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    expect((await put({ ...base, receipt: { email: "a@b.se" } }, admin.clerkUserId)).status).toBe(
      200,
    );
    const saved = await (
      await get("/admin/settings", admin.clerkUserId)
    ).json<{ receipt: unknown }>();
    expect(saved.receipt).toEqual({ ...SEEDED, email: "a@b.se" });
  });

  it("keeps the saved receipt when a PUT omits the block", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    await put({ ...base, receipt: { orgName: "Kept" } }, admin.clerkUserId);
    await put({ ...base, clubName: "Other" }, admin.clerkUserId);
    const saved = await (
      await get("/admin/settings", admin.clerkUserId)
    ).json<{ receipt: { orgName: string } }>();
    expect(saved.receipt.orgName).toBe("Kept");
  });

  it.each([
    ["empty orgName", { orgName: "  " }, "receipt.orgName"],
    ["long orgName", { orgName: "x".repeat(81) }, "receipt.orgName"],
    ["bad orgNr", { orgNr: "8025528749" }, "receipt.orgNr"],
    ["short orgNr", { orgNr: "80255-8749" }, "receipt.orgNr"],
    ["empty address 1", { addressLine1: "" }, "receipt.addressLine1"],
    ["long address 2", { addressLine2: "x".repeat(81) }, "receipt.addressLine2"],
    ["bad email", { email: "not-an-email" }, "receipt.email"],
    ["empty reference", { reference: "" }, "receipt.reference"],
    ["non-string", { reference: 5 }, "receipt.reference"],
  ])("rejects %s with 400 and saves nothing", async (_n, patch, field) => {
    const admin = await makeMember(t.db, { role: "admin" });
    const res = await put({ ...base, receipt: patch }, admin.clerkUserId);
    expect(res.status).toBe(400);
    const err = await res.json<{ error: string; fields: Record<string, string> }>();
    expect(err.error).toBe("validation");
    expect(Object.keys(err.fields)).toEqual([field]);
    expect(await t.db.select().from(clubSettings)).toEqual([]);
  });

  it("rejects a non-object receipt block", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const res = await put({ ...base, receipt: "x" }, admin.clerkUserId);
    expect(res.status).toBe(400);
  });

  it("is 403 for a non-admin on GET and PUT", async () => {
    const member = await makeMember(t.db, { role: "member" });
    expect((await get("/admin/settings", member.clerkUserId)).status).toBe(403);
    expect((await put({ ...base, receipt: SEEDED }, member.clerkUserId)).status).toBe(403);
  });

  it("merges concurrent partial receipt updates without overwriting either field", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    await put({ ...base, receipt: SEEDED }, admin.clerkUserId);
    const [r1, r2] = await Promise.all([
      put({ ...base, receipt: { email: "new@bolt.se" } }, admin.clerkUserId),
      put({ ...base, receipt: { reference: "New Ref" } }, admin.clerkUserId),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const saved = await (
      await get("/admin/settings", admin.clerkUserId)
    ).json<{ receipt: typeof SEEDED }>();
    expect(saved.receipt).toEqual({ ...SEEDED, email: "new@bolt.se", reference: "New Ref" });
  });

  it("never exposes the receipt block on /settings/public", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const member = await makeMember(t.db, { role: "member" });
    await put({ ...base, receipt: { orgName: "SecretOrgXyz" } }, admin.clerkUserId);
    const res = await get("/settings/public", member.clerkUserId);
    const pub = await res.json<Record<string, unknown>>();
    expect(pub).not.toHaveProperty("receipt");
    expect(JSON.stringify(pub)).not.toContain("SecretOrgXyz");
    expect(JSON.stringify(pub)).not.toContain("802552-8749");
  });
});
