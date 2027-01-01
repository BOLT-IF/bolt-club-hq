/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- response bodies are asserted field by field; typing every shape adds nothing. */
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLog,
  event,
  member,
  pass,
  rsvp,
  series,
  seriesCaptain,
  seriesInvitedMember,
  term,
} from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { NEXT_DUE_KEY } from "../scheduler/schedule";
import {
  createTestDatabase,
  waitForBlockedTransaction,
  type TestDatabase,
} from "../test-support/database";
import { makeMember } from "../test-support/factories";
import routes from "./routes";

const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

type Member = Awaited<ReturnType<typeof makeMember>>;

const seriesBody = {
  termId: "t1",
  name: "Thursday XD",
  format: "Mixed Doubles",
  weekday: 4,
  startTime: "19:00",
  durationMin: 90,
  capacity: 16,
  passPrice: 1800,
  adhocFee: 120,
};

describe("terms, series, captains, clone (S3.1)", () => {
  let t: TestDatabase;
  let admin: Member;
  let captain: Member;
  let plain: Member;

  beforeEach(async () => {
    t = await createTestDatabase();
    configureRequestDeps({
      db: () => Promise.resolve(t.db),
      clock: new FixedClock("2027-01-04T09:00:00Z"),
    });
    admin = await makeMember(t.db, { role: "admin" });
    captain = await makeMember(t.db);
    plain = await makeMember(t.db);
  });

  afterEach(async () => {
    configureRequestDeps({});
    await t.close();
  });

  async function call(
    as: Member | null,
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ) {
    const headers: Record<string, string> = { ...extraHeaders };
    if (as) headers[TEST_IDENTITY_HEADER] = as.clerkUserId;
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await routes.request(path, init, testEnv);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, res };
  }

  async function seedTerm(
    id = "t1",
    status: "draft" | "open_for_passes" | "active" | "closed" = "draft",
  ) {
    await t.db
      .insert(term)
      .values({ id, name: `Term ${id}`, startsOn: "2027-01-11", endsOn: "2027-06-24", status });
  }

  async function seedSeries(
    id: string,
    termId = "t1",
    overrides: Partial<typeof series.$inferInsert> = {},
  ) {
    await t.db.insert(series).values({
      id,
      termId,
      name: `Series ${id}`,
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      capacity: 16,
      passPrice: 1800,
      adhocFee: 120,
      shareSlug: `slug-${id}-abcdefgh`,
      passCap: 16,
      ...overrides,
    });
  }

  async function seedEvent(
    seriesId: string,
    id: string,
    capacity: number,
    status: "scheduled" | "cancelled" = "scheduled",
  ) {
    await t.db.insert(event).values({
      id,
      seriesId,
      kind: "series",
      createdBy: admin.id,
      title: id,
      format: "Mixed Doubles",
      startsAt: new Date("2027-02-04T18:00:00Z"),
      endsAt: new Date("2027-02-04T19:30:00Z"),
      capacity,
      adhocFee: 120,
      rsvpCloseAt: new Date("2027-02-03T18:00:00Z"),
      allocationMode: "tiered",
      status,
      shareSlug: `ev-${id}-abcdefgh`,
    });
  }

  async function seedPass(seriesId: string, id: string) {
    const buyer = await makeMember(t.db);
    await t.db.insert(pass).values({
      id,
      memberId: buyer.id,
      seriesId,
      priceCharged: 1800,
      eventsCovered: 20,
    });
  }

  describe("permissions", () => {
    it("signed-out is 401, a plain member is 403, an admin passes", async () => {
      expect((await call(null, "GET", "/terms")).status).toBe(401);
      expect((await call(plain, "GET", "/terms")).status).toBe(403);
      expect((await call(plain, "POST", "/terms", {})).status).toBe(403);
      expect((await call(admin, "GET", "/terms")).status).toBe(200);
    });
  });

  describe("terms and the status machine", () => {
    it("creates a draft term and audits it", async () => {
      const res = await call(admin, "POST", "/terms", {
        startsOn: "2027-01-11",
        endsOn: "2027-06-24",
      });
      expect(res.status).toBe(201);
      expect(res.body.term).toMatchObject({
        name: "Spring 2027",
        season: "spring",
        clubYear: 2026,
        status: "draft",
        clonedFromTermId: null,
      });
      const rows = await t.db.select().from(auditLog).where(eq(auditLog.entity, "term"));
      expect(rows.map((r) => r.action)).toEqual(["term.create"]);
      expect(rows[0]?.actorId).toBe(admin.id);
    });

    it("rejects bad input with 422", async () => {
      const res = await call(admin, "POST", "/terms", {
        name: "x",
        startsOn: "2027-06-24",
        endsOn: "2027-01-11",
      });
      expect(res.status).toBe(422);
    });

    it("fee contract derives a legacy draft period at opening and blocks invalid years", async () => {
      await seedTerm();
      await t.db.update(term).set({ season: "fall", clubYear: 2027, startsOn: "2000-01-01" });
      const open = () => call(admin, "PATCH", "/terms/t1", { status: "open_for_passes" });
      expect((await open()).status).toBe(422);
      await t.db.update(term).set({ startsOn: "2027-01-11" });
      expect((await open()).body.term).toMatchObject({
        season: "spring",
        clubYear: 2026,
        status: "open_for_passes",
      });
    });
    it("season publication allows one concurrent winner and preserves the other draft", async () => {
      await seedTerm("a");
      await seedTerm("b");
      const open = (id: string) =>
        call(admin, "PATCH", "/terms/" + id, { status: "open_for_passes" });
      const results = await Promise.all([open("a"), open("b")]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)?.body.detail).toContain("Spring 2027");
      const rows = await t.db.select().from(term);
      expect(rows.find((r) => r.status === "open_for_passes")?.name).toBe("Spring 2027");
      expect(rows.filter((r) => r.status === "draft")).toHaveLength(1);
    });
    it("season publication respects closed history and allows the other half of the same fee year", async () => {
      await seedTerm("old", "closed");
      await seedTerm();
      const open = { status: "open_for_passes" };
      expect((await call(admin, "PATCH", "/terms/t1", open)).status).toBe(409);
      const fall = await call(admin, "PATCH", "/terms/t1", {
        ...open,
        startsOn: "2026-07-01",
        endsOn: "2026-12-01",
      });
      expect(fall.body.term).toMatchObject({ name: "Fall 2026", clubYear: 2026 });
      expect((await call(admin, "GET", "/terms/old")).body.term.name).toBe("Term old");
    });

    it("walks draft → open_for_passes → active → closed", async () => {
      await seedTerm();
      for (const status of ["open_for_passes", "active", "closed"]) {
        const res = await call(admin, "PATCH", "/terms/t1", { status });
        expect(res.status).toBe(200);
        expect(res.body.term.status).toBe(status);
      }
    });

    it.each([
      ["draft", "active"],
      ["draft", "closed"],
      ["open_for_passes", "draft"],
      ["open_for_passes", "closed"],
      ["active", "open_for_passes"],
      ["closed", "active"],
      ["draft", "draft"],
    ] as const)("rejects %s → %s with 409 and changes nothing", async (from, to) => {
      await seedTerm("t1", from);
      const res = await call(admin, "PATCH", "/terms/t1", { status: to });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("invalid_transition");
      const [row] = await t.db.select().from(term).where(eq(term.id, "t1"));
      expect(row?.status).toBe(from);
      const audits = await t.db.select().from(auditLog).where(eq(auditLog.entity, "term"));
      expect(audits).toHaveLength(0);
    });

    it("opening for passes locks skip-dates on every series of the term, not other terms", async () => {
      await seedTerm("t1");
      await seedTerm("t2");
      await seedSeries("s1", "t1");
      await seedSeries("s2", "t1");
      await seedSeries("s3", "t2");
      await call(admin, "PATCH", "/terms/t1", { status: "open_for_passes" });
      const rows = await t.db.select().from(series);
      const locked = Object.fromEntries(rows.map((r) => [r.id, r.skipDatesLocked]));
      expect(locked).toEqual({ s1: true, s2: true, s3: false });
    });

    it("opening for passes marks KV scheduler due with the earliest unclosed scheduled event", async () => {
      await seedTerm("t1");
      await seedSeries("s1", "t1");
      await seedEvent("s1", "e1", 16, "scheduled");

      const store = new Map<string, string>();
      const kv = {
        get: (k: string) => Promise.resolve(store.get(k) ?? null),
        put: (k: string, v: string) => {
          store.set(k, v);
          return Promise.resolve();
        },
      } as unknown as KVNamespace;

      const res = await routes.request(
        "/terms/t1",
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            [TEST_IDENTITY_HEADER]: admin.clerkUserId,
          },
          body: JSON.stringify({ status: "open_for_passes" }),
        },
        { ENV: "test", KV: kv },
      );
      expect(res.status).toBe(200);
      expect(store.get(NEXT_DUE_KEY)).toBe(String(new Date("2027-02-03T18:00:00Z").getTime()));
    });

    it("dates can change only while the term is a draft; seasonless legacy records retain name repairs", async () => {
      await seedTerm("t1", "open_for_passes");
      expect((await call(admin, "PATCH", "/terms/t1", { endsOn: "2027-07-01" })).status).toBe(409);
      expect((await call(admin, "PATCH", "/terms/t1", { name: "Renamed" })).status).toBe(200);
    });

    it("recalculates the fee period when a draft moves across July and locks it at opening", async () => {
      const created = await call(admin, "POST", "/terms", {
        name: "Training",
        startsOn: "2027-06-30",
        endsOn: "2027-09-10",
      });
      const path = `/terms/${String(created.body.term.id)}`;
      expect(created.body.term).toMatchObject({
        name: "Spring 2027",
        season: "spring",
        clubYear: 2026,
      });
      expect((await call(admin, "PATCH", path, { name: "Manual" })).status).toBe(422);
      const moved = await call(admin, "PATCH", path, { startsOn: "2027-07-01" });
      expect(moved.body.term).toMatchObject({ name: "Fall 2027", season: "fall", clubYear: 2027 });
      const opened = await call(admin, "PATCH", path, { status: "open_for_passes" });
      expect(opened.status).toBe(200);
      expect((await call(admin, "PATCH", path, { startsOn: "2027-06-30" })).status).toBe(409);
    });

    it("lists terms with their series count; unknown id is 404", async () => {
      await seedTerm("t1");
      await seedSeries("s1");
      const list = await call(admin, "GET", "/terms");
      expect(list.body.terms).toEqual([expect.objectContaining({ id: "t1", seriesCount: 1 })]);
      expect((await call(admin, "GET", "/terms/nope")).status).toBe(404);
    });

    it("deletes an empty draft term, but not one with series or one past draft", async () => {
      await seedTerm("t1");
      await seedSeries("s1");
      await seedTerm("t2", "active");
      await seedTerm("t3");
      expect((await call(admin, "DELETE", "/terms/t1")).status).toBe(409);
      expect((await call(admin, "DELETE", "/terms/t2")).status).toBe(409);
      expect((await call(admin, "DELETE", "/terms/t3")).status).toBe(204);
    });

    it("rejects fee overrides on drafts and uses the new start date when cloning", async () => {
      const created = await call(admin, "POST", "/terms", {
        name: "Fall 2026",
        startsOn: "2026-08-25",
        endsOn: "2026-12-15",
      });
      expect(created.status).toBe(201);
      expect(created.body.term).toMatchObject({ season: "fall", clubYear: 2026 });

      const patched = await call(admin, "PATCH", `/terms/${String(created.body.term.id)}`, {
        season: "spring",
        clubYear: 2025,
      });
      expect(patched.status).toBe(422);
      const source = await call(admin, "GET", `/terms/${String(created.body.term.id)}`);
      expect(source.body.term).toMatchObject({ season: "fall", clubYear: 2026 });

      const cloned = await call(
        admin,
        "POST",
        `/terms/${String(created.body.term.id)}/clone`,
        { startsOn: "2027-01-11", endsOn: "2027-06-24" },
        { "Idempotency-Key": "clone-season-1" },
      );
      expect(cloned.status).toBe(201);
      expect(cloned.body.term).toMatchObject({ season: "spring", clubYear: 2026 });
    });
  });

  describe("series CRUD and pass_cap", () => {
    it("creates a series with a random slug, defaults and pass_cap = capacity", async () => {
      await seedTerm();
      const res = await call(admin, "POST", "/series", seriesBody);
      expect(res.status).toBe(201);
      const s = res.body.series;
      expect(s.shareSlug).toMatch(/^[a-z0-9]{8,}$/);
      expect(s).toMatchObject({
        passCap: 16,
        maxGuestsDefault: 1,
        rsvpCloseOffsetMin: 1440,
        skipDates: [],
        skipDatesLocked: false,
        captains: [],
      });
      const other = await call(admin, "POST", "/series", seriesBody);
      expect(other.body.series.shareSlug).not.toBe(s.shareSlug);
    });

    it("a series added after sales open starts with skip-dates locked", async () => {
      await seedTerm("t1", "open_for_passes");
      const res = await call(admin, "POST", "/series", seriesBody);
      expect(res.body.series.skipDatesLocked).toBe(true);
    });

    it("rejects an unknown term (404) and a closed term (409)", async () => {
      expect((await call(admin, "POST", "/series", seriesBody)).status).toBe(404);
      await seedTerm("t1", "closed");
      expect((await call(admin, "POST", "/series", seriesBody)).status).toBe(409);
    });

    it("pass_cap is the minimum capacity across non-cancelled events (A8)", async () => {
      await seedTerm();
      await seedSeries("s1");
      await seedEvent("s1", "e1", 14);
      await seedEvent("s1", "e2", 9);
      await seedEvent("s1", "e3", 5, "cancelled");
      const res = await call(admin, "PATCH", "/series/s1", { name: "Renamed" });
      expect(res.body.series.passCap).toBe(9);
    });

    it("lowering capacity lowers pass_cap while there are no events", async () => {
      await seedTerm();
      await seedSeries("s1");
      const res = await call(admin, "PATCH", "/series/s1", { capacity: 10 });
      expect(res.status).toBe(200);
      expect(res.body.series).toMatchObject({ capacity: 10, passCap: 10 });
    });

    it("blocks a capacity that puts the cap below passes sold unless overridden", async () => {
      await seedTerm();
      await seedSeries("s1");
      for (const id of ["p1", "p2", "p3"]) await seedPass("s1", id);

      const blocked = await call(admin, "PATCH", "/series/s1", { capacity: 2 });
      expect(blocked.status).toBe(409);
      expect(blocked.body).toMatchObject({
        error: "cap_below_passes_sold",
        passCap: 2,
        passesSold: 3,
      });
      const [unchanged] = await t.db.select().from(series).where(eq(series.id, "s1"));
      expect(unchanged?.capacity).toBe(16);

      const forced = await call(admin, "PATCH", "/series/s1", {
        capacity: 2,
        overrideCapBelowSold: true,
      });
      expect(forced.status).toBe(200);
      expect(forced.body.series.passCap).toBe(2);
      const audits = await t.db.select().from(auditLog).where(eq(auditLog.action, "series.update"));
      expect(audits.some((a) => (a.after ?? "").includes("overrideCapBelowSold"))).toBe(true);
    });

    it("revoked passes do not count as sold", async () => {
      await seedTerm();
      await seedSeries("s1");
      await seedPass("s1", "p1");
      await t.db.update(pass).set({ status: "revoked" }).where(eq(pass.id, "p1"));
      expect((await call(admin, "PATCH", "/series/s1", { capacity: 1 })).status).toBe(200);
    });

    it("cannot edit a series of a closed term", async () => {
      await seedTerm("t1", "closed");
      await seedSeries("s1");
      expect((await call(admin, "PATCH", "/series/s1", { name: "x" })).status).toBe(409);
    });

    it("deletes a draft series and its generated events and records the deletion", async () => {
      await seedTerm();
      await seedSeries("s1");
      await seedSeries("s2");
      await seedEvent("s1", "e1", 10);
      await seedEvent("s1", "e2", 10, "cancelled");
      await seedEvent("s2", "e3", 10);
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });

      expect((await call(admin, "GET", "/series/s1")).body.series.termStatus).toBe("draft");
      const key = { "Idempotency-Key": "delete-draft-series-s1" };
      expect((await call(admin, "DELETE", "/series/s1", undefined, key)).status).toBe(204);
      const retry = await call(admin, "DELETE", "/series/s1", undefined, key);
      expect(retry.status).toBe(204);
      expect(retry.res.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await t.db.select({ id: event.id }).from(event)).toEqual([{ id: "e3" }]);
      expect(await t.db.select().from(seriesCaptain)).toHaveLength(0);
      expect(await t.db.select({ id: series.id }).from(series)).toEqual([{ id: "s2" }]);
      const audits = await t.db.select().from(auditLog).where(eq(auditLog.action, "series.delete"));
      expect(audits).toMatchObject([{ entityId: "s1", actorId: admin.id }]);
    });

    it("protects booked draft events and rolls back cleanup when a draft has a pass", async () => {
      await seedTerm();
      await seedSeries("s1");
      await seedSeries("s2");
      await seedEvent("s1", "booked", 10);
      await seedEvent("s2", "has-pass", 10);
      await seedPass("s2", "p1");
      await t.db.insert(rsvp).values({
        id: "r1",
        eventId: "booked",
        memberId: plain.id,
        status: "confirmed",
        tier: 1,
        requestedAt: new Date("2027-01-04T09:00:00Z"),
      });

      for (const id of ["s1", "s2"]) {
        const result = await call(admin, "DELETE", `/series/${id}`);
        expect(result).toMatchObject({ status: 409, body: { error: "series_in_use" } });
      }
      expect(await t.db.select().from(event)).toHaveLength(2);
      expect(await t.db.select().from(series)).toHaveLength(2);
      expect(
        await t.db.select().from(auditLog).where(eq(auditLog.action, "series.delete")),
      ).toEqual([]);
    });

    it.each(["open_for_passes", "active", "closed"] as const)(
      "protects a series with no events or passes when its term is %s",
      async (status) => {
        await seedTerm("t1", status);
        await seedSeries("s1");
        expect(await call(admin, "DELETE", "/series/s1")).toMatchObject({
          status: 409,
          body: { error: "series_not_deletable" },
        });
      },
    );

    it("checks the term status after a concurrent opening commits", async () => {
      await seedTerm();
      await seedSeries("s1");
      let deleting!: ReturnType<typeof call>;
      await t.db.transaction(async (tx) => {
        await tx.update(term).set({ status: "open_for_passes" }).where(eq(term.id, "t1"));
        deleting = call(admin, "DELETE", "/series/s1");
        await waitForBlockedTransaction(tx);
      });
      expect(await deleting).toMatchObject({
        status: 409,
        body: { error: "series_not_deletable" },
      });
    });
  });

  describe("captains", () => {
    beforeEach(async () => {
      await seedTerm();
      await seedSeries("s1");
      await seedSeries("s2");
    });

    it("an admin sets the captains of a series; the set is replaced, not appended", async () => {
      const first = await call(admin, "PUT", "/series/s1/captains", {
        memberIds: [captain.id, plain.id],
      });
      expect(first.status).toBe(200);
      expect(first.body.series.captains.map((c: { id: string }) => c.id).sort()).toEqual(
        [captain.id, plain.id].sort(),
      );
      const second = await call(admin, "PUT", "/series/s1/captains", { memberIds: [plain.id] });
      expect(second.body.series.captains.map((c: { id: string }) => c.id)).toEqual([plain.id]);
      expect(
        await t.db.select().from(seriesCaptain).where(eq(seriesCaptain.seriesId, "s2")),
      ).toHaveLength(0);
    });

    it("only active members can be captains (422), and nothing changes on failure", async () => {
      const pending = await makeMember(t.db, { status: "pending" });
      const res = await call(admin, "PUT", "/series/s1/captains", {
        memberIds: [captain.id, pending.id],
      });
      expect(res.status).toBe(422);
      expect(await t.db.select().from(seriesCaptain)).toHaveLength(0);
      expect(
        (await call(admin, "PUT", "/series/s1/captains", { memberIds: ["ghost"] })).status,
      ).toBe(422);
    });

    it("a captain cannot set captains, not even for their own series", async () => {
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
      const res = await call(captain, "PUT", "/series/s1/captains", { memberIds: [plain.id] });
      expect(res.status).toBe(403);
    });

    it("captain permissions apply only to their own series", async () => {
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
      expect((await call(captain, "GET", "/series/s1")).status).toBe(200);
      expect((await call(captain, "GET", "/series/s2")).status).toBe(403);
      expect((await call(captain, "PATCH", "/series/s1", { location: "Hall B" })).status).toBe(200);
      expect((await call(captain, "PATCH", "/series/s2", { location: "Hall B" })).status).toBe(403);
      const [other] = await t.db.select().from(series).where(eq(series.id, "s2"));
      expect(other?.location).toBeNull();
    });

    it("a captain may change operational fields only, never money or capacity", async () => {
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
      const ok = await call(captain, "PATCH", "/series/s1", {
        location: "Hall B",
        maxGuestsDefault: 2,
        rsvpCloseOffsetMin: 720,
      });
      expect(ok.status).toBe(200);
      for (const patch of [
        { capacity: 30 },
        { passPrice: 1 },
        { adhocFee: 0 },
        { name: "Mine" },
        { overrideCapBelowSold: true },
      ]) {
        const res = await call(captain, "PATCH", "/series/s1", patch);
        expect(res.status, JSON.stringify(patch)).toBe(403);
        expect(res.body.error).toBe("forbidden_field");
      }
      const [row] = await t.db.select().from(series).where(eq(series.id, "s1"));
      expect(row).toMatchObject({
        capacity: 16,
        passPrice: 1800,
        name: "Series s1",
        location: "Hall B",
      });
    });

    it("a captain cannot create or delete series, or touch terms", async () => {
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
      expect((await call(captain, "POST", "/series", seriesBody)).status).toBe(403);
      expect((await call(captain, "DELETE", "/series/s1")).status).toBe(403);
      expect((await call(captain, "GET", "/terms")).status).toBe(403);
      expect((await call(captain, "PATCH", "/terms/t1", { name: "x" })).status).toBe(403);
    });

    it("GET /series lists everything for an admin and only captained series for a captain", async () => {
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
      const ids = (r: { body: { series: Array<{ id: string }> } }) =>
        r.body.series.map((s) => s.id).sort();
      expect(ids(await call(admin, "GET", "/series"))).toEqual(["s1", "s2"]);
      expect(ids(await call(captain, "GET", "/series"))).toEqual(["s1"]);
      expect(ids(await call(plain, "GET", "/series"))).toEqual([]);
    });

    it("lists the active members an admin can pick as captains", async () => {
      await makeMember(t.db, { status: "pending", displayName: "Pending Pat" });
      const res = await call(admin, "GET", "/series/captain-candidates");
      expect(res.status).toBe(200);
      const names = res.body.members.map((m: { displayName: string }) => m.displayName);
      expect(names).not.toContain("Pending Pat");
      expect(res.body.members).toHaveLength(3);
      expect((await call(captain, "GET", "/series/captain-candidates")).status).toBe(403);
    });
  });

  describe("clone term", () => {
    const cloneBody = { name: "Autumn 2027", startsOn: "2027-07-05", endsOn: "2027-12-20" };

    async function seedSource() {
      await seedTerm("t1", "active");
      await seedSeries("s1", "t1", {
        skipDates: ["2027-02-18"],
        skipDatesLocked: true,
        location: "Hall A",
        passCap: 9,
        level: "intermediate",
        discountedPassPrice: 1400,
      });
      await seedSeries("s2", "t1");
      await seedEvent("s1", "e1", 9);
      await seedPass("s1", "p1");
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
    }

    it("retries share slugs already in the database or reserved for another copy", async () => {
      await seedTerm("t1", "active");
      await seedSeries("s1", "t1", { shareSlug: "2222222222" });
      await seedSeries("s2", "t1");
      const random = vi
        .spyOn(crypto, "getRandomValues")
        .mockReturnValueOnce(new Uint8Array(10).fill(0))
        .mockReturnValueOnce(new Uint8Array(10).fill(1))
        .mockReturnValueOnce(new Uint8Array(10).fill(1))
        .mockReturnValueOnce(new Uint8Array(10).fill(2));
      try {
        const res = await call(admin, "POST", "/terms/t1/clone", cloneBody, {
          "Idempotency-Key": "repeat-slug",
        });
        expect(res.status).toBe(201);
        const copied = await t.db.select().from(series).where(eq(series.termId, res.body.term.id));
        expect(copied.map((entry) => entry.shareSlug).sort()).toEqual(["3333333333", "4444444444"]);
      } finally {
        random.mockRestore();
      }
    });

    it("copies the series into a new draft term, without events, passes or skip-dates", async () => {
      await seedSource();
      const res = await call(admin, "POST", "/terms/t1/clone", cloneBody, {
        "Idempotency-Key": "k1",
      });
      expect(res.status).toBe(201);
      expect(res.body.term).toMatchObject({
        name: "Fall 2027",
        status: "draft",
        startsOn: "2027-07-05",
        endsOn: "2027-12-20",
        clonedFromTermId: "t1",
      });
      expect(res.body.series).toHaveLength(2);

      const copied = await t.db.select().from(series).where(eq(series.termId, res.body.term.id));
      expect(copied).toHaveLength(2);
      const copyOfS1 = copied.find((s) => s.name === "Series s1");
      expect(copyOfS1).toMatchObject({
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        location: "Hall A",
        level: "intermediate",
        capacity: 16,
        passPrice: 1800,
        discountedPassPrice: 1400,
        adhocFee: 120,
        skipDates: [],
        skipDatesLocked: false,
        passCap: 16,
      });
      expect(copyOfS1?.id).not.toBe("s1");
      expect(copyOfS1?.shareSlug).not.toBe("slug-s1-abcdefgh");
      expect(new Set(copied.map((s) => s.shareSlug)).size).toBe(2);

      // Nothing hangs off the new series.
      const newIds = copied.map((s) => s.id);
      const events = await t.db.select().from(event);
      const passes = await t.db.select().from(pass);
      expect(events.filter((e) => e.seriesId && newIds.includes(e.seriesId))).toHaveLength(0);
      expect(passes.filter((p) => newIds.includes(p.seriesId))).toHaveLength(0);
      expect(events).toHaveLength(1);
      expect(passes).toHaveLength(1);
    });

    it("leaves the source term and its series untouched and does not copy captains", async () => {
      await seedSource();
      await call(admin, "POST", "/terms/t1/clone", cloneBody, { "Idempotency-Key": "k1" });
      const [source] = await t.db.select().from(term).where(eq(term.id, "t1"));
      expect(source?.status).toBe("active");
      const [s1] = await t.db.select().from(series).where(eq(series.id, "s1"));
      expect(s1).toMatchObject({ skipDatesLocked: true, passCap: 9 });
      expect(s1?.skipDates).toEqual(["2027-02-18"]);
      const captains = await t.db.select().from(seriesCaptain);
      expect(captains).toEqual([{ seriesId: "s1", memberId: captain.id }]);
    });

    it("uses the automatic name on a dates-only clone", async () => {
      await seedSource();
      const res = await call(
        admin,
        "POST",
        "/terms/t1/clone",
        { startsOn: "2027-07-05", endsOn: "2027-12-20" },
        { "Idempotency-Key": "k1" },
      );
      expect(res.body.term.name).toBe("Fall 2027");
    });

    it("allows corrected clone dates after a 422 and still replays the success", async () => {
      await seedTerm();
      const clone = (startsOn: string) =>
        call(
          admin,
          "POST",
          "/terms/t1/clone",
          { startsOn, endsOn: "2000-12-01" },
          { "Idempotency-Key": "retry-dates" },
        );
      expect((await clone("2000-06-30")).status).toBe(422);
      const corrected = await clone("2000-07-01");
      expect(corrected.status).toBe(201);
      expect((await clone("2000-07-01")).body.term.id).toBe(corrected.body.term.id);
      expect((await clone("2000-07-02")).status).toBe(409);
    });

    it("a replayed Idempotency-Key makes one clone; a missing key is 400", async () => {
      await seedSource();
      const first = await call(admin, "POST", "/terms/t1/clone", cloneBody, {
        "Idempotency-Key": "k1",
      });
      const again = await call(admin, "POST", "/terms/t1/clone", cloneBody, {
        "Idempotency-Key": "k1",
      });
      expect(again.status).toBe(201);
      expect(again.body.term.id).toBe(first.body.term.id);
      expect(await t.db.select().from(term)).toHaveLength(2);
      expect((await call(admin, "POST", "/terms/t1/clone", cloneBody)).status).toBe(400);
    });

    it("404 for an unknown source, 403 for a member, 422 for bad dates", async () => {
      await seedSource();
      expect(
        (await call(admin, "POST", "/terms/nope/clone", cloneBody, { "Idempotency-Key": "a" }))
          .status,
      ).toBe(404);
      expect(
        (await call(plain, "POST", "/terms/t1/clone", cloneBody, { "Idempotency-Key": "b" }))
          .status,
      ).toBe(403);
      expect(
        (await call(admin, "POST", "/terms/t1/clone", { name: "x" }, { "Idempotency-Key": "c" }))
          .status,
      ).toBe(422);
      expect(
        await t.db
          .select()
          .from(term)
          .where(and(eq(term.clonedFromTermId, "t1"))),
      ).toHaveLength(0);
    });

    it("audits the clone", async () => {
      await seedSource();
      await call(admin, "POST", "/terms/t1/clone", cloneBody, { "Idempotency-Key": "k1" });
      const rows = await t.db.select().from(auditLog).where(eq(auditLog.action, "term.clone"));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.entityId).not.toBe("t1");
    });
  });

  it("uses the injected clock for audit timestamps", async () => {
    await call(admin, "POST", "/terms", {
      name: "A",
      startsOn: "2027-01-11",
      endsOn: "2027-06-24",
    });
    const [row] = await t.db.select().from(auditLog);
    expect(row?.at.toISOString()).toBe("2027-01-04T09:00:00.000Z");
    expect((await t.db.select().from(member)).length).toBeGreaterThan(0);
  });

  describe("discounted pass rate", () => {
    it("creates a series with discountedPassPrice and discountEligibleIds, and updates eligibility", async () => {
      const m1 = await makeMember(t.db, { displayName: "Returning Ada" });
      const m2 = await makeMember(t.db, { displayName: "New Bo" });
      await call(admin, "POST", "/terms", {
        name: "Spring",
        startsOn: "2027-01-11",
        endsOn: "2027-06-24",
      });
      const termsRes = await call(admin, "GET", "/terms");
      const { terms } = termsRes.body as { terms: Array<{ id: string }> };
      const termId = terms[0]!.id;

      const tooHigh = await call(admin, "POST", "/series", {
        termId,
        name: "Sunday",
        format: "Open",
        weekday: 7,
        startTime: "18:00",
        durationMin: 120,
        capacity: 16,
        passPrice: 1000,
        discountedPassPrice: 1100,
        adhocFee: 100,
      });
      expect(tooHigh.status).toBe(422);

      const created = await call(admin, "POST", "/series", {
        termId,
        name: "Sunday",
        format: "Open",
        weekday: 7,
        startTime: "18:00",
        durationMin: 120,
        capacity: 16,
        passPrice: 1000,
        discountedPassPrice: 750,
        adhocFee: 100,
        discountEligibleIds: [m1.id],
      });
      expect(created.status).toBe(201);
      const { series: s } = created.body as {
        series: {
          id: string;
          discountedPassPrice: number | null;
          discountEligible: Array<{ id: string }>;
        };
      };
      expect(s.discountedPassPrice).toBe(750);
      expect(s.discountEligible.map((m) => m.id)).toEqual([m1.id]);

      const updated = await call(admin, "PUT", `/series/${s.id}/discount-eligible`, {
        memberIds: [m2.id],
      });
      expect(updated.status).toBe(200);
      const body = updated.body as {
        series: { discountEligible: Array<{ id: string }> };
      };
      expect(body.series.discountEligible.map((m) => m.id)).toEqual([m2.id]);
    });
  });

  describe("invited players and series access metadata (S15.2)", () => {
    it("enforces admin/assigned-captain access on GET and PATCH /series/:id/invitations", async () => {
      await seedTerm("t1", "active");
      await seedSeries("s1", "t1", { accessMode: "restricted", maxGuestsDefault: 0 });
      await seedSeries("s2", "t1", { accessMode: "restricted", maxGuestsDefault: 0 });
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });

      expect((await call(null, "GET", "/series/s1/invitations")).status).toBe(401);
      expect((await call(plain, "GET", "/series/s1/invitations")).status).toBe(403);
      expect((await call(captain, "GET", "/series/s2/invitations")).status).toBe(403);
      expect((await call(captain, "GET", "/series/s1/invitations")).status).toBe(200);
      expect((await call(admin, "GET", "/series/s1/invitations")).status).toBe(200);

      expect(
        (await call(plain, "PATCH", "/series/s1/invitations", { add: [plain.id] })).status,
      ).toBe(403);
      expect(
        (await call(captain, "PATCH", "/series/s2/invitations", { add: [plain.id] })).status,
      ).toBe(403);
    });

    it("supports discrete add/remove, preserves inactive invites, active passes, upcoming bookings, and concurrent edits", async () => {
      const inactive = await makeMember(t.db, { status: "inactive", displayName: "Inactive Ian" });
      const pending = await makeMember(t.db, { status: "pending", displayName: "Pending Pia" });
      const passHolder = await makeMember(t.db, { displayName: "PassHolder Pat" });
      const bookedInvitee = await makeMember(t.db, { displayName: "Booked Bea" });
      const extra1 = await makeMember(t.db, { displayName: "Captain Pick 1" });
      const extra2 = await makeMember(t.db, { displayName: "Captain Pick 2" });
      const captain2 = await makeMember(t.db, { displayName: "Captain Two" });

      await seedTerm("t1", "active");
      await seedSeries("s1", "t1", { accessMode: "restricted", maxGuestsDefault: 0 });
      await t.db.insert(seriesCaptain).values([
        { seriesId: "s1", memberId: captain.id },
        { seriesId: "s1", memberId: captain2.id },
      ]);
      // Upcoming non-cancelled session in s1 (endsAt > clock 2027-01-04)
      await seedEvent("s1", "e_up", 12, "scheduled");
      await t.db.insert(pass).values({
        id: "p_active",
        memberId: passHolder.id,
        seriesId: "s1",
        priceCharged: 1800,
        eventsCovered: 10,
        status: "active",
      });
      await t.db.insert(rsvp).values({
        id: "r_booked",
        eventId: "e_up",
        memberId: bookedInvitee.id,
        status: "confirmed",
        tier: 2,
        requestedAt: new Date("2027-01-04T08:00:00Z"),
        confirmedAt: new Date("2027-01-04T08:00:00Z"),
      });
      await t.db.insert(seriesInvitedMember).values([
        { seriesId: "s1", memberId: inactive.id, invitedBy: admin.id },
        { seriesId: "s1", memberId: passHolder.id, invitedBy: admin.id },
        { seriesId: "s1", memberId: bookedInvitee.id, invitedBy: admin.id },
      ]);

      // Adding pending/inactive member fails 422 without touching existing rows.
      const badAdd = await call(captain, "PATCH", "/series/s1/invitations", { add: [pending.id] });
      expect(badAdd.status).toBe(422);
      expect(badAdd.body.error).toBe("invalid_invited_members");

      // Discrete add succeeds even when an inactive invite already exists in series_invited_member.
      const addRes = await call(captain, "PATCH", "/series/s1/invitations", { add: [plain.id] });
      expect(addRes.status).toBe(200);
      expect(addRes.body.invited).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            memberId: passHolder.id,
            hasActivePass: true,
            upcomingBookingCount: 0,
          }),
          expect.objectContaining({
            memberId: bookedInvitee.id,
            hasActivePass: false,
            upcomingBookingCount: 1,
          }),
          expect.objectContaining({ memberId: plain.id, status: "active" }),
          expect.objectContaining({ memberId: inactive.id, status: "inactive" }),
        ]),
      );
      expect(addRes.body.automaticAccess.passHolders).toEqual([
        { memberId: passHolder.id, displayName: "PassHolder Pat", alsoInvited: true },
      ]);
      expect(
        addRes.body.automaticAccess.captains.map((c: { memberId: string }) => c.memberId).sort(),
      ).toEqual([captain.id, captain2.id].sort());
      expect(addRes.body.candidates.map((c: { id: string }) => c.id)).not.toContain(plain.id);
      expect(addRes.body.candidates.map((c: { id: string }) => c.id)).not.toContain(pending.id);

      // Remove invite while passHolder has active pass & bookedInvitee has upcoming booking -> both retained!
      const remRes = await call(captain, "PATCH", "/series/s1/invitations", {
        remove: [passHolder.id, bookedInvitee.id],
      });
      expect(remRes.status).toBe(200);
      expect(remRes.body.automaticAccess.passHolders).toEqual([
        { memberId: passHolder.id, displayName: "PassHolder Pat", alsoInvited: false },
      ]);
      const [stillBooked] = await t.db.select().from(rsvp).where(eq(rsvp.id, "r_booked"));
      expect(stillBooked?.status).toBe("confirmed");
      const [stillPass] = await t.db.select().from(pass).where(eq(pass.id, "p_active"));
      expect(stillPass?.status).toBe("active");

      // Concurrent edits by two captains lose neither change.
      const [c1Res, c2Res] = await Promise.all([
        call(captain, "PATCH", "/series/s1/invitations", { add: [extra1.id] }),
        call(captain2, "PATCH", "/series/s1/invitations", { add: [extra2.id] }),
      ]);
      expect(c1Res.status).toBe(200);
      expect(c2Res.status).toBe(200);

      const finalView = await call(admin, "GET", "/series/s1/invitations");
      const finalIds = (finalView.body.invited as Array<{ memberId: string }>).map(
        (r) => r.memberId,
      );
      expect(finalIds).toEqual(
        expect.arrayContaining([plain.id, inactive.id, extra1.id, extra2.id]),
      );

      // Audit entries contain IDs only, never display names.
      const audits = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "series.invitations_update"));
      expect(audits.length).toBeGreaterThanOrEqual(4);
      for (const a of audits) {
        expect(a.after ?? "").not.toContain("Captain Pick");
        expect(a.after ?? "").not.toContain("PassHolder Pat");
      }

      // Closed term blocks PATCH /series/:id/invitations with 409 term_closed.
      await t.db.update(term).set({ status: "closed" }).where(eq(term.id, "t1"));
      const closedPatch = await call(admin, "PATCH", "/series/s1/invitations", {
        remove: [plain.id],
      });
      expect(closedPatch.status).toBe(409);
      expect(closedPatch.body.error).toBe("term_closed");
    });

    it("enriches GET /series/:id and GET /series with invitedCount, canEditAdminFields, upcomingGuestLimits, termName, and termStatus", async () => {
      await seedTerm("t1", "active");
      await seedSeries("s1", "t1", { accessMode: "open", maxGuestsDefault: 2 });
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
      await t.db.insert(seriesInvitedMember).values({ seriesId: "s1", memberId: plain.id });
      await t.db.insert(event).values([
        {
          id: "e_g1",
          seriesId: "s1",
          kind: "series",
          createdBy: admin.id,
          title: "With Guests",
          format: "Mixed Doubles",
          startsAt: new Date("2027-02-04T18:00:00Z"),
          endsAt: new Date("2027-02-04T19:30:00Z"),
          capacity: 12,
          adhocFee: 100,
          maxGuestsPerMember: 2,
          rsvpCloseAt: new Date("2027-02-03T18:00:00Z"),
          allocationMode: "tiered",
          status: "scheduled",
          shareSlug: "ev-g1-abcdefgh",
        },
        {
          id: "e_g0",
          seriesId: "s1",
          kind: "series",
          createdBy: admin.id,
          title: "Zero Guests",
          format: "Mixed Doubles",
          startsAt: new Date("2027-02-11T18:00:00Z"),
          endsAt: new Date("2027-02-11T19:30:00Z"),
          capacity: 12,
          adhocFee: 100,
          maxGuestsPerMember: 0,
          rsvpCloseAt: new Date("2027-02-10T18:00:00Z"),
          allocationMode: "tiered",
          status: "scheduled",
          shareSlug: "ev-g0-abcdefgh",
        },
      ]);

      const capDetail = await call(captain, "GET", "/series/s1");
      expect(capDetail.status).toBe(200);
      expect(capDetail.body.series).toMatchObject({
        invitedCount: 1,
        canEditAdminFields: false,
        upcomingGuestLimits: { eventsWithGuests: 1, maxGuestLimit: 2 },
      });

      const adminDetail = await call(admin, "GET", "/series/s1");
      expect(adminDetail.body.series.canEditAdminFields).toBe(true);

      const listRes = await call(captain, "GET", "/series");
      expect(listRes.status).toBe(200);
      expect(listRes.body.series[0]).toMatchObject({
        id: "s1",
        termName: "Term t1",
        termStatus: "active",
      });

      // Switching live Open series to restricted preserves occurrence maxGuestsPerMember.
      const switchRes = await call(admin, "PATCH", "/series/s1", { accessMode: "restricted" });
      expect(switchRes.status).toBe(200);
      const [evAfter] = await t.db.select().from(event).where(eq(event.id, "e_g1"));
      expect(evAfter?.maxGuestsPerMember).toBe(2);
    });

    it("clones accessMode and active invitees while dropping inactive/pending invitees and captains", async () => {
      const inactive = await makeMember(t.db, { status: "inactive", displayName: "Inactive Ian" });
      const pending = await makeMember(t.db, { status: "pending", displayName: "Pending Pia" });
      await seedTerm("t1", "active");
      await seedSeries("s1", "t1", { accessMode: "restricted", maxGuestsDefault: 0 });
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
      await t.db.insert(seriesInvitedMember).values([
        { seriesId: "s1", memberId: plain.id, invitedBy: captain.id },
        { seriesId: "s1", memberId: inactive.id, invitedBy: admin.id },
        { seriesId: "s1", memberId: pending.id, invitedBy: admin.id },
      ]);

      const cloned = await call(
        admin,
        "POST",
        "/terms/t1/clone",
        { name: "Next Term", startsOn: "2027-07-05", endsOn: "2027-12-20" },
        { "Idempotency-Key": "clone-invites-1" },
      );
      expect(cloned.status).toBe(201);
      const clonedSeriesId = cloned.body.series[0].id as string;
      expect(cloned.body.series[0]).toMatchObject({ accessMode: "restricted", captains: [] });

      const clonedInvites = await t.db
        .select()
        .from(seriesInvitedMember)
        .where(eq(seriesInvitedMember.seriesId, clonedSeriesId));
      expect(clonedInvites.map((r) => r.memberId)).toEqual([plain.id]);
      expect(clonedInvites[0]?.invitedBy).toBe(admin.id);
      expect(clonedInvites[0]?.createdAt.toISOString()).toBe("2027-01-04T09:00:00.000Z");

      const [cloneAudit] = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "term.clone"));
      expect(JSON.parse(cloneAudit?.after ?? "{}")).toMatchObject({
        clonedInvitationsCount: 1,
      });
    });

    it("excludes inactive pass holders from automaticAccess.passHolders and skips audit on no-op PATCH /series/:id/invitations", async () => {
      const inactiveHolder = await makeMember(t.db, {
        status: "inactive",
        displayName: "Inactive Holder",
      });
      const activeHolder = await makeMember(t.db, {
        status: "active",
        displayName: "Active Holder",
      });
      await seedTerm("t1", "active");
      await seedSeries("s1", "t1", { accessMode: "restricted", maxGuestsDefault: 0 });
      await t.db.insert(seriesInvitedMember).values({
        seriesId: "s1",
        memberId: plain.id,
        invitedBy: admin.id,
      });
      await t.db.insert(pass).values([
        {
          id: "p_inact_holder",
          memberId: inactiveHolder.id,
          seriesId: "s1",
          priceCharged: 1800,
          eventsCovered: 10,
          status: "active",
        },
        {
          id: "p_act_holder",
          memberId: activeHolder.id,
          seriesId: "s1",
          priceCharged: 1800,
          eventsCovered: 10,
          status: "active",
        },
      ]);

      const viewRes = await call(admin, "GET", "/series/s1/invitations");
      expect(viewRes.status).toBe(200);
      expect(viewRes.body.automaticAccess.passHolders).toEqual([
        { memberId: activeHolder.id, displayName: "Active Holder", alsoInvited: false },
      ]);

      // No-op add (already invited) and no-op remove (not invited) write zero audit rows.
      const beforeAudits = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "series.invitations_update"));
      expect(beforeAudits).toHaveLength(0);

      const noopAdd = await call(admin, "PATCH", "/series/s1/invitations", { add: [plain.id] });
      expect(noopAdd.status).toBe(200);
      const noopRemove = await call(admin, "PATCH", "/series/s1/invitations", {
        remove: [activeHolder.id],
      });
      expect(noopRemove.status).toBe(200);

      const afterAudits = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "series.invitations_update"));
      expect(afterAudits).toHaveLength(0);
    });

    it("rejects removed captain even with stale actor.seriesIds and serializes concurrent PUT /series/:id/captains race", async () => {
      await seedTerm("t1", "active");
      await seedSeries("s1", "t1", { accessMode: "restricted", maxGuestsDefault: 0 });
      await seedEvent("s1", "e1", 12, "scheduled");
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });

      // Remove captain in DB while forcing stale actor.seriesIds: ["s1"] from memberLookup.
      await t.db.delete(seriesCaptain).where(eq(seriesCaptain.seriesId, "s1"));
      configureRequestDeps({
        db: () => Promise.resolve(t.db),
        clock: new FixedClock("2027-01-04T09:00:00Z"),
        currentMember: () => ({
          currentMember: () =>
            Promise.resolve({
              id: captain.id,
              role: "member",
              status: "active",
              seriesIds: ["s1"],
            }),
        }),
      });

      expect(
        (await call(captain, "PATCH", "/series/s1/invitations", { add: [plain.id] })).status,
      ).toBe(403);
      expect((await call(captain, "PATCH", "/series/s1", { location: "Stale" })).status).toBe(403);
      expect(
        (await call(captain, "PATCH", "/series/s1/occurrences/e1", { location: "Stale" })).status,
      ).toBe(403);
      expect(await t.db.select().from(seriesInvitedMember)).toHaveLength(0);

      // Re-add captain and run a real concurrent PUT /series/:id/captains removal race.
      await t.db.insert(seriesCaptain).values({ seriesId: "s1", memberId: captain.id });
      let captainPatchPromise!: ReturnType<typeof call>;
      await t.db.transaction(async (tx) => {
        // Hold series FOR UPDATE (as PUT /series/:id/captains does) and delete captain row.
        await tx.select({ id: series.id }).from(series).where(eq(series.id, "s1")).for("update");
        await tx.delete(seriesCaptain).where(eq(seriesCaptain.seriesId, "s1"));

        captainPatchPromise = call(captain, "PATCH", "/series/s1/invitations", {
          add: [plain.id],
        });
        await waitForBlockedTransaction(tx);
      });
      const patchResult = await captainPatchPromise;
      expect(patchResult.status).toBe(403);
      expect(await t.db.select().from(seriesInvitedMember)).toHaveLength(0);
    });
  });
});
