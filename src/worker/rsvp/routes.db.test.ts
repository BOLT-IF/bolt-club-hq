import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { and, asc, eq } from "drizzle-orm";

import {
  domainEventOutbox,
  event,
  guest,
  ledgerEntry,
  rsvp,
  series,
  term,
} from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { createEvent } from "../events/model";
import { requestIdMiddleware } from "../ops/logging";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { cancelMemberRsvps } from "./cancel";
import { configureRsvpDeps } from "./deps";
import rsvpRoutes from "./routes";

const NOW = "2027-03-10T12:00:00Z";
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(new Date(NOW).getTime() + hours * HOUR);

interface RsvpDto {
  id: string;
  status: string;
  tier: number;
  guests: Array<{ id: string; name: string; status: string }>;
}

describe("rsvp routes (S4.2)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => new Date(NOW).getTime() }))
      .route("/", rsvpRoutes);

  const send = async (
    method: "GET" | "PUT" | "DELETE",
    eventId: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string | null } = {},
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (method !== "GET" && opts.key !== null) {
      headers["Idempotency-Key"] = opts.key ?? `k${String(++keySeq)}`;
    }
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return await app().request(`/events/${eventId}/rsvp`, init, testEnv);
  };
  const put = (eventId: string, clerk: string, body: unknown = {}, key?: string) =>
    send("PUT", eventId, clerk, key === undefined ? { body } : { body, key });
  const del = (eventId: string, clerk: string, key?: string) =>
    send("DELETE", eventId, clerk, key === undefined ? {} : { key });
  const json = (res: Response) => res.json<{ rsvp: RsvpDto | null }>();

  async function addEvent(over: Partial<Parameters<typeof createEvent>[1]> = {}) {
    const admin = await makeMember(t.db, { role: "admin" });
    return createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_1",
        kind: "series",
        createdBy: admin.id,
        title: "Thu",
        format: "Open",
        startsAt: at(48),
        endsAt: at(49.5),
        location: "Hall",
        capacity: 4,
        adhocFee: 120,
        maxGuestsPerMember: 2,
        rsvpCloseAt: at(24),
        allocationMode: "tiered",
        ...over,
      },
    );
  }
  const instantEvent = (capacity: number, maxGuests = 1) =>
    addEvent({
      kind: "member_oneoff",
      seriesId: null,
      allocationMode: "instant",
      adhocFee: 0,
      capacity,
      maxGuestsPerMember: maxGuests,
    });

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
    prepaid = new FakePrepaid();
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureRsvpDeps({ prepaid: () => prepaid });
    await t.db.insert(term).values({
      id: "t1",
      name: "Spring",
      startsOn: "2027-01-01",
      endsOn: "2027-06-01",
      status: "active",
    });
    await t.db.insert(series).values({
      id: "ser_1",
      termId: "t1",
      name: "Thu",
      format: "Open",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      capacity: 4,
      passPrice: 1200,
      adhocFee: 120,
      shareSlug: "series-slug-1",
      passCap: 4,
    });
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  describe("tiered, before close", () => {
    it("a non-prepaid member is Requested at tier 2; a prepaid one is Confirmed at tier 1", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      const b = await makeMember(t.db);
      prepaid.markPrepaid(b.id, e.id);

      const ra = await put(e.id, a.clerkUserId);
      expect(ra.status).toBe(200);
      expect((await json(ra)).rsvp).toMatchObject({ status: "requested", tier: 2 });

      const rb = await put(e.id, b.clerkUserId);
      expect((await json(rb)).rsvp).toMatchObject({ status: "confirmed", tier: 1 });

      const got = await send("GET", e.id, a.clerkUserId);
      expect((await json(got)).rsvp).toMatchObject({ status: "requested" });
    });

    it("an admin one-off never gives tier 1, even to a pass holder", async () => {
      const e = await addEvent({ kind: "admin_oneoff", seriesId: null });
      const a = await makeMember(t.db);
      prepaid.markPrepaid(a.id, e.id);
      const res = await put(e.id, a.clerkUserId);
      expect((await json(res)).rsvp).toMatchObject({ status: "requested", tier: 2 });
    });

    it("GET returns null when the member has not RSVPed", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      const res = await send("GET", e.id, a.clerkUserId);
      expect(res.status).toBe(200);
      expect((await json(res)).rsvp).toBeNull();
    });
  });

  describe("one RSVP per member", () => {
    it("a second PUT updates the same RSVP instead of adding one", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      const first = (await json(await put(e.id, a.clerkUserId))).rsvp!;
      clock.advance(60_000);
      const second = (await json(await put(e.id, a.clerkUserId, { guests: ["Kim"] }))).rsvp!;
      expect(second.id).toBe(first.id);
      const rows = await t.db.select().from(rsvp).where(eq(rsvp.memberId, a.id));
      expect(rows).toHaveLength(1);
    });

    it("concurrent PUTs with different keys still leave exactly one RSVP", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => put(e.id, a.clerkUserId, {}, `race-${String(i)}`)),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      const rows = await t.db.select().from(rsvp).where(eq(rsvp.memberId, a.id));
      expect(rows).toHaveLength(1);
    });

    it("re-RSVPing after a cancel reuses the row and takes a new place in the queue", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      const first = (await json(await put(e.id, a.clerkUserId))).rsvp!;
      await del(e.id, a.clerkUserId);
      clock.advance(5 * 60_000);
      const again = (await json(await put(e.id, a.clerkUserId))).rsvp!;
      expect(again.id).toBe(first.id);
      expect(again.status).toBe("requested");
      const [row] = await t.db.select().from(rsvp).where(eq(rsvp.id, first.id));
      expect(row!.requestedAt.toISOString()).toBe(clock.now().toISOString());
      expect(row!.cancelledAt).toBeNull();
    });
  });

  describe("guests", () => {
    it("the guest limit holds", async () => {
      const e = await addEvent({ maxGuestsPerMember: 1 });
      const a = await makeMember(t.db);
      const res = await put(e.id, a.clerkUserId, { guests: ["Kim", "Lo"] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "guest_limit", max: 1 });
      expect(await t.db.select().from(rsvp)).toHaveLength(0);
    });

    it("no guests when the limit is 0", async () => {
      const e = await addEvent({ maxGuestsPerMember: 0 });
      const a = await makeMember(t.db);
      expect((await put(e.id, a.clerkUserId, { guests: ["Kim"] })).status).toBe(400);
    });

    it("guests are tier 3 and Requested in tiered mode; fewer guests cancels the extras", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      const one = (await json(await put(e.id, a.clerkUserId, { guests: ["Kim", " "] }))).rsvp!;
      expect(one.guests.map((g) => [g.name, g.status])).toEqual([
        ["Kim", "requested"],
        ["Guest", "requested"],
      ]);
      const two = (await json(await put(e.id, a.clerkUserId, { guests: ["Kimmy"] }))).rsvp!;
      expect(two.guests).toEqual([{ id: one.guests[0]!.id, name: "Kimmy", status: "requested" }]);
      const rows = await t.db.select().from(guest);
      expect(rows.find((g) => g.id === one.guests[1]!.id)!.status).toBe("cancelled");
      expect(rows.every((g) => g.tier === 3)).toBe(true);
    });

    it("rejects malformed bodies", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      for (const body of [{ guests: "Kim" }, { guests: [1] }, { extra: true }, []]) {
        expect((await put(e.id, a.clerkUserId, body)).status).toBe(400);
      }
      expect((await put(e.id, a.clerkUserId, { guests: ["x".repeat(61)] })).status).toBe(400);
    });
  });

  describe("cancel before close", () => {
    it("cancels the RSVP and its guests and creates no ledger entries", async () => {
      const e = await addEvent({ adhocFee: 150 });
      const a = await makeMember(t.db);
      await put(e.id, a.clerkUserId, { guests: ["Kim"] });
      const res = await del(e.id, a.clerkUserId);
      expect(res.status).toBe(200);
      expect((await json(res)).rsvp).toMatchObject({ status: "cancelled", guests: [] });
      const [row] = await t.db.select().from(rsvp);
      expect(row!.status).toBe("cancelled");
      expect(row!.cancelledAt!.toISOString()).toBe(new Date(NOW).toISOString());
      expect((await t.db.select().from(guest)).map((g) => g.status)).toEqual(["cancelled"]);
      expect(await t.db.select().from(ledgerEntry)).toHaveLength(0);
    });

    it("DELETE without an RSVP is 404", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      expect((await del(e.id, a.clerkUserId)).status).toBe(404);
    });
  });

  describe("instant mode", () => {
    it("confirms first-come and waitlists once full, counting guests", async () => {
      const e = await instantEvent(3);
      const [a, b, c] = [await makeMember(t.db), await makeMember(t.db), await makeMember(t.db)];
      const ra = (await json(await put(e.id, a.clerkUserId, { guests: ["Kim"] }))).rsvp!;
      expect(ra.status).toBe("confirmed");
      expect(ra.guests[0]!.status).toBe("confirmed");
      clock.advance(1000);
      expect((await json(await put(e.id, b.clerkUserId))).rsvp!.status).toBe("confirmed");
      clock.advance(1000);
      const rc = (await json(await put(e.id, c.clerkUserId, { guests: ["Lo"] }))).rsvp!;
      expect(rc.status).toBe("waitlisted");
      expect(rc.guests[0]!.status).toBe("waitlisted");
    });

    it("a freed seat goes to the earliest waitlisted, not to a newcomer", async () => {
      const e = await instantEvent(1, 0);
      const [a, b, c] = [await makeMember(t.db), await makeMember(t.db), await makeMember(t.db)];
      await put(e.id, a.clerkUserId);
      clock.advance(1000);
      await put(e.id, b.clerkUserId);
      clock.advance(1000);
      await del(e.id, a.clerkUserId);
      clock.advance(1000);
      expect((await json(await put(e.id, c.clerkUserId))).rsvp!.status).toBe("waitlisted");
      const rb = (await json(await send("GET", e.id, b.clerkUserId))).rsvp!;
      expect(rb.status).toBe("confirmed");
      const promoted = await t.db
        .select()
        .from(domainEventOutbox)
        .where(eq(domainEventOutbox.type, "rsvp_changed"));
      expect(
        promoted.some(
          (row) =>
            (row.payload as { memberId: string }).memberId === b.id &&
            (row.payload as { reason: string }).reason === "promoted",
        ),
      ).toBe(true);
    });

    it("never goes over capacity under concurrent RSVPs", async () => {
      const e = await instantEvent(2, 0);
      const members = await Promise.all(Array.from({ length: 6 }, () => makeMember(t.db)));
      await Promise.all(members.map((m) => put(e.id, m.clerkUserId)));
      const rows = await t.db.select().from(rsvp).where(eq(rsvp.eventId, e.id));
      expect(rows.filter((r) => r.status === "confirmed")).toHaveLength(2);
      expect(rows.filter((r) => r.status === "waitlisted")).toHaveLength(4);
    });
  });

  describe("who may RSVP", () => {
    it("pending and inactive members are blocked", async () => {
      const e = await addEvent();
      for (const status of ["pending", "inactive"] as const) {
        const m = await makeMember(t.db, { status });
        expect((await put(e.id, m.clerkUserId)).status).toBe(403);
        expect((await del(e.id, m.clerkUserId)).status).toBe(403);
        expect((await send("GET", e.id, m.clerkUserId)).status).toBe(403);
      }
      expect(await t.db.select().from(rsvp)).toHaveLength(0);
    });

    it("signed-out requests are 401", async () => {
      const e = await addEvent();
      const res = await app().request(`/events/${e.id}/rsvp`, { method: "GET" }, testEnv);
      expect(res.status).toBe(401);
    });

    it("unknown event is 404", async () => {
      const a = await makeMember(t.db);
      expect((await put("evt_missing", a.clerkUserId)).status).toBe(404);
    });

    it("draft-term event returns 404 on attendees, GET/PUT rsvp, and decline", async () => {
      await t.db.insert(term).values({
        id: "t_draft",
        name: "Autumn Draft",
        startsOn: "2027-08-01",
        endsOn: "2027-12-01",
        status: "draft",
      });
      await t.db.insert(series).values({
        id: "ser_draft",
        termId: "t_draft",
        name: "Draft Thu",
        format: "Open",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        capacity: 4,
        passPrice: 1200,
        adhocFee: 120,
        shareSlug: "series-slug-draft",
        passCap: 4,
      });
      const draftEvent = await addEvent({ seriesId: "ser_draft" });
      const m = await makeMember(t.db);

      const attRes = await app().request(
        `/events/${draftEvent.id}/attendees`,
        { headers: { [TEST_IDENTITY_HEADER]: m.clerkUserId } },
        testEnv,
      );
      expect(attRes.status).toBe(404);
      expect((await send("GET", draftEvent.id, m.clerkUserId)).status).toBe(404);
      expect((await put(draftEvent.id, m.clerkUserId)).status).toBe(404);
      const decRes = await app().request(
        `/events/${draftEvent.id}/rsvp/decline`,
        {
          method: "POST",
          headers: { [TEST_IDENTITY_HEADER]: m.clerkUserId, "Idempotency-Key": "draft-dec-1" },
        },
        testEnv,
      );
      expect(decRes.status).toBe(404);
      expect(await t.db.select().from(rsvp)).toHaveLength(0);
    });

    it("after close, or on a cancelled event, PUT and DELETE are 409 rsvp_closed", async () => {
      const a = await makeMember(t.db);
      const open = await addEvent();
      await put(open.id, a.clerkUserId);
      clock.set(at(24));
      const late = await put(open.id, a.clerkUserId);
      expect(late.status).toBe(409);
      expect(await late.json()).toMatchObject({ error: "rsvp_closed" });
      expect((await del(open.id, a.clerkUserId)).status).toBe(409);

      clock.set(NOW);
      const cancelled = await addEvent({ status: "cancelled" });
      expect((await put(cancelled.id, a.clerkUserId)).status).toBe(409);
    });
  });

  describe("idempotency", () => {
    it("a double-submitted PUT has a single effect", async () => {
      const e = await instantEvent(5);
      const a = await makeMember(t.db);
      const [r1, r2] = await Promise.all([
        put(e.id, a.clerkUserId, { guests: ["Kim"] }, "same"),
        put(e.id, a.clerkUserId, { guests: ["Kim"] }, "same"),
      ]);
      // One runs; the twin replays it (200) or sees it still in progress (409). Never two effects.
      const statuses = [r1.status, r2.status].sort();
      expect(statuses[0]).toBe(200);
      expect([200, 409]).toContain(statuses[1]);
      const replay = await put(e.id, a.clerkUserId, { guests: ["Kim"] }, "same");
      expect(replay.status).toBe(200);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await t.db.select().from(rsvp)).toHaveLength(1);
      expect(await t.db.select().from(guest)).toHaveLength(1);
      const events = await t.db
        .select()
        .from(domainEventOutbox)
        .where(eq(domainEventOutbox.type, "rsvp_changed"));
      expect(events).toHaveLength(1);
    });

    it("PUT and DELETE require an Idempotency-Key", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      expect((await send("PUT", e.id, a.clerkUserId, { body: {}, key: null })).status).toBe(400);
      expect((await send("DELETE", e.id, a.clerkUserId, { key: null })).status).toBe(400);
    });
  });

  describe("rsvp_changed", () => {
    it("is written to the outbox on PUT and DELETE", async () => {
      const e = await addEvent();
      const a = await makeMember(t.db);
      await put(e.id, a.clerkUserId, { guests: ["Kim"] });
      clock.advance(1000);
      await del(e.id, a.clerkUserId);
      const rows = await t.db
        .select()
        .from(domainEventOutbox)
        .where(eq(domainEventOutbox.type, "rsvp_changed"))
        .orderBy(asc(domainEventOutbox.createdAt));
      expect(rows.map((r) => r.payload)).toEqual([
        expect.objectContaining({
          eventId: e.id,
          memberId: a.id,
          status: "requested",
          previousStatus: null,
          guests: 1,
          reason: "rsvp",
        }),
        expect.objectContaining({
          eventId: e.id,
          memberId: a.id,
          status: "cancelled",
          previousStatus: "requested",
          guests: 0,
          reason: "cancel",
        }),
      ]);
    });
  });

  describe("cancelMemberRsvps (S2.1 deactivation)", () => {
    it("cancels open pre-close RSVPs and guests, leaves closed events alone, and is idempotent", async () => {
      const a = await makeMember(t.db);
      const open = await addEvent();
      const closing = await addEvent({ rsvpCloseAt: at(1), startsAt: at(3), endsAt: at(4) });
      await put(open.id, a.clerkUserId, { guests: ["Kim"] });
      await put(closing.id, a.clerkUserId);
      clock.set(at(2));

      const input = { memberId: a.id, at: clock.now(), idempotencyKey: "member-deactivate:x" };
      await cancelMemberRsvps(t.db, clock, input);
      await cancelMemberRsvps(t.db, clock, input);

      const [openRow] = await t.db
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, open.id), eq(rsvp.memberId, a.id)));
      expect(openRow!.status).toBe("cancelled");
      expect((await t.db.select().from(guest)).map((g) => g.status)).toEqual(["cancelled"]);
      const [closedRow] = await t.db.select().from(rsvp).where(eq(rsvp.eventId, closing.id));
      expect(closedRow!.status).toBe("requested");
      expect(await t.db.select().from(ledgerEntry)).toHaveLength(0);
      const cancels = (
        await t.db
          .select()
          .from(domainEventOutbox)
          .where(eq(domainEventOutbox.type, "rsvp_changed"))
      ).filter((r) => (r.payload as { reason: string }).reason === "member_exit");
      expect(cancels).toHaveLength(1);
    });
  });

  describe("decline RSVP (Not going)", () => {
    it("creates a declined RSVP idempotently, promotes instant waitlist when active, and allows re-RSVPing", async () => {
      const a = await makeMember(t.db, { displayName: "Ada" });
      const b = await makeMember(t.db, { displayName: "Bo" });
      const e = await instantEvent(1, 1);

      // Member A declines directly without RSVPing first.
      const res1 = await app().request(
        `/events/${e.id}/rsvp/decline`,
        {
          method: "POST",
          headers: { [TEST_IDENTITY_HEADER]: a.clerkUserId, "Idempotency-Key": "dec-1" },
        },
        testEnv,
      );
      expect(res1.status).toBe(200);
      expect((await json(res1)).rsvp).toMatchObject({ status: "declined", guests: [] });

      // Idempotent replay / second decline call keeps declined.
      const res2 = await app().request(
        `/events/${e.id}/rsvp/decline`,
        {
          method: "POST",
          headers: { [TEST_IDENTITY_HEADER]: a.clerkUserId, "Idempotency-Key": "dec-2" },
        },
        testEnv,
      );
      expect(res2.status).toBe(200);
      expect((await json(res2)).rsvp).toMatchObject({ status: "declined", guests: [] });

      // A changes their mind and RSVPs Yes (confirmed because capacity is 1), B gets waitlisted.
      expect((await json(await put(e.id, a.clerkUserId))).rsvp?.status).toBe("confirmed");
      expect((await json(await put(e.id, b.clerkUserId))).rsvp?.status).toBe("waitlisted");

      // Now A clicks Not going -> A becomes declined, B is promoted to confirmed!
      const res3 = await app().request(
        `/events/${e.id}/rsvp/decline`,
        {
          method: "POST",
          headers: { [TEST_IDENTITY_HEADER]: a.clerkUserId, "Idempotency-Key": "dec-3" },
        },
        testEnv,
      );
      expect(res3.status).toBe(200);
      expect((await json(res3)).rsvp).toMatchObject({ status: "declined", guests: [] });

      const bRes = await send("GET", e.id, b.clerkUserId);
      expect((await json(bRes)).rsvp?.status).toBe("confirmed");
    });

    it("putRsvp checks prepaid pass inside the event transaction lock (passes tx)", async () => {
      const e = await addEvent({ capacity: 4 });
      const m = await makeMember(t.db);
      let seenTx: unknown;
      configureRsvpDeps({
        prepaid: () => ({
          isPrepaid(input) {
            seenTx = input.tx;
            return Promise.resolve(true);
          },
        }),
      });

      const res = await put(e.id, m.clerkUserId);
      expect(res.status).toBe(200);
      expect(seenTx).toBeDefined();
      expect((await json(res)).rsvp).toMatchObject({ tier: 1, status: "confirmed" });
    });

    it("GET /events/:id/attendees lets any active member view confirmed then requested in order of saying yes", async () => {
      const e = await addEvent({ capacity: 4, kind: "series", maxGuestsPerMember: 2 });
      const m1 = await makeMember(t.db, { displayName: "First Requested" });
      const m2 = await makeMember(t.db, { displayName: "First Confirmed" });
      const m3 = await makeMember(t.db, { displayName: "Second Confirmed" });
      const m4 = await makeMember(t.db, { displayName: "Second Requested" });
      const pending = await makeMember(t.db, { displayName: "Pending User", status: "pending" });

      // m1 requests (non-pass -> requested) at T0
      clock.advance(1_000);
      await put(e.id, m1.clerkUserId);

      // m2 & m3 are prepaid pass holders -> confirmed at T+1, T+2
      configureRsvpDeps({
        prepaid: () => ({
          isPrepaid: (input) =>
            Promise.resolve(input.memberId === m2.id || input.memberId === m3.id),
        }),
      });
      clock.advance(1_000);
      await put(e.id, m2.clerkUserId, { guests: ["Guest One"] });
      clock.advance(1_000);
      await put(e.id, m3.clerkUserId);

      // m4 requests at T+3
      clock.advance(1_000);
      await put(e.id, m4.clerkUserId);

      // Pending member cannot access (403)
      const pendingRes = await app().request(
        `/events/${e.id}/attendees`,
        { headers: { [TEST_IDENTITY_HEADER]: pending.clerkUserId } },
        testEnv,
      );
      expect(pendingRes.status).toBe(403);

      // Regular active member (m1) can view attendees without being captain/admin
      const res = await app().request(
        `/events/${e.id}/attendees`,
        { headers: { [TEST_IDENTITY_HEADER]: m1.clerkUserId } },
        testEnv,
      );
      expect(res.status).toBe(200);
      const body = await res.json<{
        eventId: string;
        capacity: number;
        attendees: Array<{
          memberId: string;
          displayName: string;
          status: string;
          guestCount: number;
        }>;
        declined: Array<{ memberId: string; displayName: string }>;
      }>();
      expect(body.capacity).toBe(4);
      expect(body.attendees.map((a) => [a.displayName, a.status, a.guestCount])).toEqual([
        ["First Confirmed", "confirmed", 1],
        ["Second Confirmed", "confirmed", 0],
        ["First Requested", "requested", 0],
        ["Second Requested", "requested", 0],
      ]);
      expect(body.declined).toEqual([]);
      expect(body.attendees[0]).toMatchObject({ guests: [{ status: "requested" }] });
    });

    it("lists active guests in host form order with their own status and no names or IDs", async () => {
      const e = await instantEvent(2, 2);
      const host = await makeMember(t.db);
      const viewer = await makeMember(t.db);
      await put(e.id, host.clerkUserId, { guests: ["Kim"] });
      clock.advance(1_000);
      await put(e.id, host.clerkUserId, { guests: ["Kim", "Alex"] });

      const readGuests = async () => {
        const res = await app().request(
          `/events/${e.id}/attendees`,
          { headers: { [TEST_IDENTITY_HEADER]: viewer.clerkUserId } },
          testEnv,
        );
        expect(res.status).toBe(200);
        const body = await res.json<{ attendees: Array<{ guests: unknown[] }> }>();
        return body.attendees[0]?.guests;
      };
      const first = { status: "confirmed", requestedAt: new Date(NOW).toISOString() };
      expect(await readGuests()).toEqual([
        first,
        { status: "waitlisted", requestedAt: clock.now().toISOString() },
      ]);
      await put(e.id, host.clerkUserId, { guests: ["Kim"] });
      expect(await readGuests()).toEqual([first]);
    });

    it("includes guest IDs (without names) for organizers and omits them for regular members", async () => {
      const organizer = await makeMember(t.db, { displayName: "One-off Creator" });
      const admin = await makeMember(t.db, { role: "admin", displayName: "Admin" });
      const host = await makeMember(t.db, { displayName: "Host" });
      const viewer = await makeMember(t.db, { displayName: "Viewer" });
      const e = await addEvent({
        kind: "member_oneoff",
        seriesId: null,
        allocationMode: "instant",
        adhocFee: 0,
        capacity: 2,
        maxGuestsPerMember: 2,
        createdBy: organizer.id,
      });

      const putRes = await put(e.id, host.clerkUserId, { guests: ["Kim", "Alex"] });
      expect(putRes.status).toBe(200);
      const own = (await json(putRes)).rsvp!;
      const ts = new Date(NOW).toISOString();

      const readAs = async (clerkUserId: string) => {
        const res = await app().request(
          `/events/${e.id}/attendees`,
          { headers: { [TEST_IDENTITY_HEADER]: clerkUserId } },
          testEnv,
        );
        expect(res.status).toBe(200);
        const body = await res.json<{
          attendees: Array<{ guests: Array<Record<string, unknown>> }>;
        }>();
        return body.attendees[0]!.guests;
      };

      const expectedWithIds = [
        { id: own.guests[0]!.id, status: "confirmed", requestedAt: ts },
        { id: own.guests[1]!.id, status: "waitlisted", requestedAt: ts },
      ];
      const adminGuests = await readAs(admin.clerkUserId);
      expect(adminGuests).toEqual(expectedWithIds);
      expect(adminGuests.every((g) => !("name" in g))).toBe(true);

      const organizerGuests = await readAs(organizer.clerkUserId);
      expect(organizerGuests).toEqual(expectedWithIds);
      expect(organizerGuests.every((g) => !("name" in g))).toBe(true);

      const memberGuests = await readAs(viewer.clerkUserId);
      expect(memberGuests).toEqual([
        { status: "confirmed", requestedAt: ts },
        { status: "waitlisted", requestedAt: ts },
      ]);
      expect(memberGuests.every((g) => !("id" in g) && !("name" in g))).toBe(true);
    });

    it("preserves deterministic order for equal-timestamp sibling guests", async () => {
      const e = await instantEvent(2, 2);
      const host = await makeMember(t.db);
      const viewer = await makeMember(t.db);
      // Single PUT gives both guests identical requestedAt; gst_00_* confirms while gst_01_* waits.
      const putRes = await put(e.id, host.clerkUserId, { guests: ["First", "Second"] });
      expect(putRes.status).toBe(200);
      const own = (await json(putRes)).rsvp;

      const res = await app().request(
        `/events/${e.id}/attendees`,
        { headers: { [TEST_IDENTITY_HEADER]: viewer.clerkUserId } },
        testEnv,
      );
      expect(res.status).toBe(200);
      const body = await res.json<{
        attendees: Array<{
          guestCount: number;
          guests: Array<{ status: string; requestedAt: string }>;
        }>;
      }>();
      const ts = new Date(NOW).toISOString();
      expect(body.attendees[0]?.guestCount).toBe(2);
      expect(body.attendees[0]?.guests).toEqual([
        { status: "confirmed", requestedAt: ts },
        { status: "waitlisted", requestedAt: ts },
      ]);
      expect(body.attendees[0]?.guests.map((g) => g.status)).toEqual(
        own?.guests.map((g) => g.status),
      );
    });

    it("reads a consistent snapshot under concurrent cancel and promotion", async () => {
      const e = await instantEvent(2, 1);
      const host = await makeMember(t.db, { displayName: "Host" });
      const waiter = await makeMember(t.db, { displayName: "Waiter" });
      const viewer = await makeMember(t.db, { displayName: "Viewer" });
      await put(e.id, host.clerkUserId, { guests: ["Buddy"] });
      clock.advance(1_000);
      await put(e.id, waiter.clerkUserId);
      clock.advance(1_000);

      const readAttendees = async () => {
        const res = await app().request(
          `/events/${e.id}/attendees`,
          { headers: { [TEST_IDENTITY_HEADER]: viewer.clerkUserId } },
          testEnv,
        );
        expect(res.status).toBe(200);
        return res.json<{
          capacity: number;
          attendees: Array<{
            memberId: string;
            status: string;
            guestCount: number;
            guests: Array<{ status: string }>;
          }>;
          declined: Array<{ memberId: string; status: string }>;
        }>();
      };

      const [cancelRes, ...snapshots] = await Promise.all([
        del(e.id, host.clerkUserId),
        readAttendees(),
        readAttendees(),
        readAttendees(),
        readAttendees(),
      ]);
      expect(cancelRes.status).toBe(200);

      for (const snap of snapshots) {
        const activeIds = new Set(snap.attendees.map((a) => a.memberId));
        for (const d of snap.declined) expect(activeIds.has(d.memberId)).toBe(false);
        for (const a of snap.attendees) expect(a.guestCount).toBe(a.guests.length);
        const confirmedSeats = snap.attendees.reduce(
          (sum, a) =>
            sum +
            (a.status === "confirmed" ? 1 : 0) +
            a.guests.filter((g) => g.status === "confirmed").length,
          0,
        );
        expect(confirmedSeats).toBeLessThanOrEqual(snap.capacity);

        const [first, second] = snap.attendees;
        const [dec] = snap.declined;
        const isPreCancel =
          snap.attendees.length === 2 &&
          snap.declined.length === 0 &&
          first?.memberId === host.id &&
          first.status === "confirmed" &&
          first.guests.map((g) => g.status).join(",") === "confirmed" &&
          second?.memberId === waiter.id &&
          second.status === "waitlisted";
        const isPostCancel =
          snap.attendees.length === 1 &&
          first?.memberId === waiter.id &&
          first.status === "confirmed" &&
          first.guestCount === 0 &&
          snap.declined.length === 1 &&
          dec?.memberId === host.id &&
          dec.status === "cancelled";
        expect(isPreCancel || isPostCancel).toBe(true);
      }

      const finalSnap = await readAttendees();
      expect(finalSnap.attendees.map((a) => [a.memberId, a.status, a.guestCount])).toEqual([
        [waiter.id, "confirmed", 0],
      ]);
      expect(finalSnap.declined.map((d) => [d.memberId, d.status])).toEqual([
        [host.id, "cancelled"],
      ]);
    });

    it("GET /events/:id/attendees includes waitlisted, declined, and cancelled (newest-first) and removes them on re-RSVP", async () => {
      const e = await addEvent({ capacity: 1, kind: "series", allocationMode: "instant" });
      const m1 = await makeMember(t.db, { displayName: "Zara" });
      const m2 = await makeMember(t.db, { displayName: "Adam" });
      const m3 = await makeMember(t.db, { displayName: "Cancelled User" });
      const m4 = await makeMember(t.db, { displayName: "Confirmed First" });
      const m5 = await makeMember(t.db, { displayName: "Waitlisted Player" });

      // m4 fills the 1 seat -> confirmed; m5 -> waitlisted
      clock.advance(1_000);
      await put(e.id, m4.clerkUserId);
      clock.advance(1_000);
      await put(e.id, m5.clerkUserId);

      // m3 RSVPs then cancels at T+3
      clock.advance(1_000);
      await put(e.id, m3.clerkUserId);
      clock.advance(1_000);
      await del(e.id, m3.clerkUserId);

      // m1 declines at T+5, m2 declines at T+6
      clock.advance(1_000);
      await app().request(
        `/events/${e.id}/rsvp/decline`,
        {
          method: "POST",
          headers: { [TEST_IDENTITY_HEADER]: m1.clerkUserId, "Idempotency-Key": "att-dec-1" },
        },
        testEnv,
      );
      clock.advance(1_000);
      await app().request(
        `/events/${e.id}/rsvp/decline`,
        {
          method: "POST",
          headers: { [TEST_IDENTITY_HEADER]: m2.clerkUserId, "Idempotency-Key": "att-dec-2" },
        },
        testEnv,
      );

      const res1 = await app().request(
        `/events/${e.id}/attendees`,
        { headers: { [TEST_IDENTITY_HEADER]: m1.clerkUserId } },
        testEnv,
      );
      expect(res1.status).toBe(200);
      const body1 = await res1.json<{
        attendees: Array<{ memberId: string; displayName: string; status: string }>;
        declined: Array<{
          memberId: string;
          displayName: string;
          status: string;
          respondedAt: string;
        }>;
      }>();
      expect(body1.attendees.map((a) => [a.displayName, a.status])).toEqual([
        ["Confirmed First", "confirmed"],
        ["Waitlisted Player", "waitlisted"],
      ]);
      // Newest-first: Adam (T+6), Zara (T+5), Cancelled User (T+4)
      expect(body1.declined.map((d) => [d.displayName, d.status])).toEqual([
        ["Adam", "declined"],
        ["Zara", "declined"],
        ["Cancelled User", "cancelled"],
      ]);
      expect(body1.declined.every((d) => typeof d.respondedAt === "string")).toBe(true);

      // Adam changes his mind and RSVPs -> leaves declined, joins waitlisted.
      clock.advance(1_000);
      await put(e.id, m2.clerkUserId);
      const res2 = await app().request(
        `/events/${e.id}/attendees`,
        { headers: { [TEST_IDENTITY_HEADER]: m1.clerkUserId } },
        testEnv,
      );
      expect(res2.status).toBe(200);
      const body2 = await res2.json<{
        attendees: Array<{ displayName: string; status: string }>;
        declined: Array<{ displayName: string; status: string }>;
      }>();
      expect(body2.attendees.map((a) => [a.displayName, a.status])).toEqual([
        ["Confirmed First", "confirmed"],
        ["Waitlisted Player", "waitlisted"],
        ["Adam", "waitlisted"],
      ]);
      expect(body2.declined.map((d) => [d.displayName, d.status])).toEqual([
        ["Zara", "declined"],
        ["Cancelled User", "cancelled"],
      ]);
    });

    it("S14.4: exposes late_cancelled only to player and organizers, and returns Not Going (declined) to ordinary attendees", async () => {
      const organizer = await makeMember(t.db, { role: "admin", displayName: "Org Admin" });
      const latePlayer = await makeMember(t.db, { displayName: "Late Player" });
      const otherMember = await makeMember(t.db, { displayName: "Other Member" });
      const e = await addEvent({ createdBy: organizer.id, status: "closed", rsvpCloseAt: at(-1) });
      await t.db.insert(rsvp).values([
        {
          id: "rsv_late_p",
          eventId: e.id,
          memberId: latePlayer.id,
          status: "late_cancelled",
          tier: 2,
          requestedAt: at(-4),
          confirmedAt: at(-3),
          cancelledAt: at(-0.5),
          firstLateCancelledAt: at(-0.5),
        },
        {
          id: "rsv_other_m",
          eventId: e.id,
          memberId: otherMember.id,
          status: "confirmed",
          tier: 2,
          requestedAt: at(-5),
          confirmedAt: at(-3),
        },
      ]);

      const readAttendees = async (clerkUserId: string) => {
        const res = await app().request(
          `/events/${e.id}/attendees`,
          { headers: { [TEST_IDENTITY_HEADER]: clerkUserId } },
          testEnv,
        );
        expect(res.status).toBe(200);
        return res.json<{ declined: Array<{ memberId: string; status: string }> }>();
      };

      const asOther = await readAttendees(otherMember.clerkUserId);
      expect(asOther.declined.find((d) => d.memberId === latePlayer.id)?.status).toBe("declined");

      const asSelf = await readAttendees(latePlayer.clerkUserId);
      expect(asSelf.declined.find((d) => d.memberId === latePlayer.id)?.status).toBe(
        "late_cancelled",
      );

      const asOrg = await readAttendees(organizer.clerkUserId);
      expect(asOrg.declined.find((d) => d.memberId === latePlayer.id)?.status).toBe(
        "late_cancelled",
      );
    });

    it("S14.4: GET /rsvp returns coveredByPass and serverNow, and GET /rsvp/postclose returns coveredByPass, seatFeeSek, inFreeCancelWindow, freeCancelUntil, and serverNow", async () => {
      const covered = await makeMember(t.db, { displayName: "Pass Holder" });
      const dropIn = await makeMember(t.db, { displayName: "Drop In" });
      const openEvt = await addEvent({ adhocFee: 85, bookingPolicy: "v2" });
      prepaid.markPrepaid(covered.id, openEvt.id);

      const openCovered = await send("GET", openEvt.id, covered.clerkUserId);
      expect(openCovered.status).toBe(200);
      const openCoveredBody = await openCovered.json<{
        rsvp: RsvpDto | null;
        coveredByPass: boolean;
        serverNow: string;
      }>();
      expect(openCoveredBody.coveredByPass).toBe(true);
      expect(openCoveredBody.serverNow).toBe(new Date(NOW).toISOString());

      const openDropIn = await send("GET", openEvt.id, dropIn.clerkUserId);
      expect(openDropIn.status).toBe(200);
      const openDropInBody = await openDropIn.json<{
        coveredByPass: boolean;
        serverNow: string;
      }>();
      expect(openDropInBody.coveredByPass).toBe(false);
      expect(openDropInBody.serverNow).toBe(new Date(NOW).toISOString());

      const closedEvt = await addEvent({
        adhocFee: 85,
        bookingPolicy: "v2",
        status: "closed",
        rsvpCloseAt: at(-2),
        closedProcessedAt: at(-2),
      });
      await t.db
        .update(event)
        .set({ materialChangeAt: at(-1) })
        .where(eq(event.id, closedEvt.id));
      prepaid.markPrepaid(covered.id, closedEvt.id);
      const pcRes = await app().request(
        `/events/${closedEvt.id}/rsvp/postclose`,
        { headers: { [TEST_IDENTITY_HEADER]: covered.clerkUserId } },
        testEnv,
      );
      expect(pcRes.status).toBe(200);
      const pcBody = await pcRes.json<{
        coveredByPass: boolean;
        seatFeeSek: number | null;
        inFreeCancelWindow: boolean;
        freeCancelUntil: string | null;
        serverNow: string;
      }>();
      expect(pcBody.coveredByPass).toBe(true);
      expect(pcBody.seatFeeSek).toBe(85);
      expect(pcBody.inFreeCancelWindow).toBe(true);
      expect(pcBody.freeCancelUntil).toBe(at(23).toISOString());
      expect(pcBody.serverNow).toBe(new Date(NOW).toISOString());
    });
  });
});
