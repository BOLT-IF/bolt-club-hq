import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { eq } from "drizzle-orm";

import {
  auditLog,
  event,
  notification,
  pass,
  rsvp,
  series,
  seriesCaptain,
  term,
} from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { requestIdMiddleware } from "../ops/logging";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { configureEventsDeps } from "./deps";
import { createEvent } from "./model";
import eventsRoutes from "./routes";
import { SLUG_LENGTH } from "./slugs";

const NOW = "2027-03-10T12:00:00Z";
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;
const HOUR = 3_600_000;
const at = (hoursFromNow: number): Date => new Date(new Date(NOW).getTime() + hoursFromNow * HOUR);

describe("events routes (S3.0)", () => {
  let t: TestDatabase;
  let og: FakePublishOg;
  let seq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => new Date(NOW).getTime() }))
      .route("/", eventsRoutes);

  const as = (clerkUserId: string, init: RequestInit = {}): RequestInit => ({
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      [TEST_IDENTITY_HEADER]: clerkUserId,
    },
  });

  const get = (path: string, clerkUserId: string) => app().request(path, as(clerkUserId), testEnv);
  const patch = (path: string, clerkUserId: string, body: unknown) =>
    app().request(
      path,
      as(clerkUserId, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      testEnv,
    );

  async function seed() {
    await t.db.insert(term).values({
      id: "t1",
      name: "Spring",
      startsOn: "2027-01-01",
      endsOn: "2027-06-01",
      status: "active",
    });
    for (const id of ["ser_1", "ser_2"]) {
      await t.db.insert(series).values({
        id,
        termId: "t1",
        name: id,
        format: "Open",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        capacity: 12,
        passPrice: 1200,
        adhocFee: 120,
        shareSlug: `series-slug-${id}`,
        passCap: 10,
      });
    }
  }

  async function addEvent(
    createdBy: string,
    over: Partial<typeof event.$inferInsert> & { startsInHours?: number } = {},
  ) {
    const { startsInHours = 24, ...rest } = over;
    seq += 1;
    return createEvent(
      { db: t.db, clock: new FixedClock(NOW), publishOg: og },
      {
        seriesId: "ser_1",
        kind: "series",
        createdBy,
        title: `Session ${String(seq)}`,
        format: "Open",
        startsAt: at(startsInHours),
        endsAt: at(startsInHours + 1.5),
        location: "Hall X",
        capacity: 12,
        adhocFee: 0,
        maxGuestsPerMember: 1,
        rsvpCloseAt: at(startsInHours - 1),
        allocationMode: "tiered",
        ...rest,
      },
    );
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    og = new FakePublishOg();
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock: new FixedClock(NOW) });
    configureEventsDeps({ publishOg: () => og });
    await seed();
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    await t.close();
  });

  it("createEvent gives a random slug of 8+ characters and publishes OG", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const row = await addEvent(admin.id);
    expect(row.shareSlug).toHaveLength(SLUG_LENGTH);
    expect(row.shareSlug.length).toBeGreaterThanOrEqual(8);
    expect(og.calls).toHaveLength(1);
    expect(og.calls[0]!.key).toBe(`og:event:${row.shareSlug}`);
    expect(JSON.parse(og.calls[0]!.html)).toMatchObject({ slug: row.shareSlug, title: row.title });
  });

  it("two events never share a slug", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const slugs = await Promise.all(Array.from({ length: 20 }, () => addEvent(admin.id)));
    expect(new Set(slugs.map((e) => e.shareSlug)).size).toBe(20);
  });

  it("a failing OG publish never fails the write", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    og.publishOg = () => Promise.reject(new Error("kv down"));
    const row = await addEvent(admin.id);
    expect(row.id).toBeTruthy();
  });

  describe("reads", () => {
    it("lists upcoming events soonest first, and past events newest first", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const viewer = await makeMember(t.db);
      const later = await addEvent(admin.id, { startsInHours: 72 });
      const soon = await addEvent(admin.id, { startsInHours: 24 });
      const past = await addEvent(admin.id, { startsInHours: -48, rsvpCloseAt: at(-72) });

      const upcoming = await (
        await get("/events", viewer.clerkUserId)
      ).json<{
        events: Array<{ id: string }>;
      }>();
      expect(upcoming.events.map((e) => e.id)).toEqual([soon.id, later.id]);

      const history = await (
        await get("/events?scope=past", viewer.clerkUserId)
      ).json<{
        events: Array<{ id: string }>;
      }>();
      expect(history.events.map((e) => e.id)).toEqual([past.id]);
    });

    it("returns each event's myRsvpStatus scoped strictly to the requesting member", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const viewer = await makeMember(t.db);
      const other = await makeMember(t.db);
      const confirmedEvent = await addEvent(admin.id, { startsInHours: 24 });
      const declinedEvent = await addEvent(admin.id, { startsInHours: 48 });
      const unrespondedEvent = await addEvent(admin.id, { startsInHours: 72 });

      await t.db.insert(rsvp).values([
        {
          id: "rsv_viewer_confirmed",
          eventId: confirmedEvent.id,
          memberId: viewer.id,
          status: "confirmed",
          tier: 1,
          requestedAt: at(-2),
        },
        {
          id: "rsv_viewer_declined",
          eventId: declinedEvent.id,
          memberId: viewer.id,
          status: "declined",
          tier: 2,
          requestedAt: at(-2),
        },
        {
          id: "rsv_other_confirmed",
          eventId: unrespondedEvent.id,
          memberId: other.id,
          status: "confirmed",
          tier: 1,
          requestedAt: at(-2),
        },
        {
          id: "rsv_other_declined",
          eventId: confirmedEvent.id,
          memberId: other.id,
          status: "declined",
          tier: 2,
          requestedAt: at(-2),
        },
      ]);

      const res = await get("/events", viewer.clerkUserId);
      expect(res.status).toBe(200);
      const body = await res.json<{
        events: Array<{ id: string; myRsvpStatus: string | null }>;
      }>();
      const statusByEvent = new Map(body.events.map((e) => [e.id, e.myRsvpStatus]));
      expect(statusByEvent.get(confirmedEvent.id)).toBe("confirmed");
      expect(statusByEvent.get(declinedEvent.id)).toBe("declined");
      expect(statusByEvent.get(unrespondedEvent.id)).toBeNull();
    });

    it("returns only the requesting member's active myPassSeriesIds and clock now", async () => {
      const viewer = await makeMember(t.db);
      const other = await makeMember(t.db);

      await t.db.insert(pass).values([
        {
          id: "pass_viewer_active",
          memberId: viewer.id,
          seriesId: "ser_1",
          priceCharged: 1200,
          eventsCovered: 10,
          status: "active",
          purchasedAt: at(-24),
        },
        {
          id: "pass_viewer_revoked",
          memberId: viewer.id,
          seriesId: "ser_2",
          priceCharged: 1200,
          eventsCovered: 10,
          status: "revoked",
          purchasedAt: at(-48),
          revokedAt: at(-12),
        },
        {
          id: "pass_other_active",
          memberId: other.id,
          seriesId: "ser_2",
          priceCharged: 1200,
          eventsCovered: 10,
          status: "active",
          purchasedAt: at(-24),
        },
      ]);

      const viewerRes = await get("/events", viewer.clerkUserId);
      expect(viewerRes.status).toBe(200);
      const viewerBody = await viewerRes.json<{
        events: unknown[];
        myPassSeriesIds: string[];
        now: string;
      }>();
      expect(viewerBody.myPassSeriesIds).toEqual(["ser_1"]);
      expect(viewerBody.now).toBe(new Date(NOW).toISOString());

      const otherRes = await get("/events", other.clerkUserId);
      expect(otherRes.status).toBe(200);
      const otherBody = await otherRes.json<{
        myPassSeriesIds: string[];
        now: string;
      }>();
      expect(otherBody.myPassSeriesIds).toEqual(["ser_2"]);
      expect(otherBody.now).toBe(new Date(NOW).toISOString());
    });

    it("returns more than 50 upcoming events up to the bumped upcoming limit", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const viewer = await makeMember(t.db);

      await t.db.insert(event).values(
        Array.from({ length: 55 }, (_, i) => ({
          id: `evt_many_${String(i + 1)}`,
          seriesId: "ser_1",
          kind: "series" as const,
          createdBy: admin.id,
          title: `Upcoming ${String(i + 1)}`,
          format: "Open" as const,
          startsAt: at(24 + i * 24),
          endsAt: at(25.5 + i * 24),
          location: "Hall X",
          capacity: 12,
          adhocFee: 0,
          maxGuestsPerMember: 1,
          rsvpCloseAt: at(23 + i * 24),
          allocationMode: "tiered" as const,
          shareSlug: `many-slug-${String(i + 1)}`,
        })),
      );

      const res = await get("/events?scope=upcoming", viewer.clerkUserId);
      expect(res.status).toBe(200);
      const body = await res.json<{ events: Array<{ id: string }> }>();
      expect(body.events).toHaveLength(55);
    });

    it("looks an event up by slug and by id, with viewer flags", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const viewer = await makeMember(t.db);
      const row = await addEvent(admin.id);

      const bySlug = await get(`/events/by-slug/${row.shareSlug}`, viewer.clerkUserId);
      expect(bySlug.status).toBe(200);
      const body = await bySlug.json<{
        event: { id: string; slug: string; readOnly: boolean };
        viewer: { canManage: boolean; canSeeAttendees: boolean };
      }>();
      expect(body.event).toMatchObject({ id: row.id, slug: row.shareSlug, readOnly: false });
      expect(body.viewer).toEqual({ canManage: false, canSeeAttendees: true });

      const byId = await get(`/events/${row.id}`, admin.clerkUserId);
      expect((await byId.json<{ viewer: { canManage: boolean } }>()).viewer.canManage).toBe(true);
    });

    it("exposes adhocFeeMode and settledShareSek on list, detail by id, and detail by slug", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const viewer = await makeMember(t.db);
      const perPerson = await addEvent(admin.id);
      const totalOpen = await addEvent(admin.id, {
        kind: "admin_oneoff",
        seriesId: null,
        adhocFee: 200,
        adhocFeeMode: "total",
        settledShareSek: null,
      });
      const totalClosed = await addEvent(admin.id, {
        kind: "admin_oneoff",
        seriesId: null,
        adhocFee: 200,
        adhocFeeMode: "total",
        settledShareSek: 17,
        status: "closed",
        closedProcessedAt: at(-1),
      });

      const listRes = await get("/events", viewer.clerkUserId);
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json<{
        events: Array<{ id: string; adhocFeeMode: string; settledShareSek: number | null }>;
      }>();
      const byEventId = new Map(listBody.events.map((e) => [e.id, e]));
      expect(byEventId.get(perPerson.id)).toMatchObject({
        adhocFeeMode: "per_person",
        settledShareSek: null,
      });
      expect(byEventId.get(totalOpen.id)).toMatchObject({
        adhocFeeMode: "total",
        settledShareSek: null,
      });
      expect(byEventId.get(totalClosed.id)).toMatchObject({
        adhocFeeMode: "total",
        settledShareSek: 17,
      });

      const slugRes = await get(`/events/by-slug/${totalClosed.shareSlug}`, viewer.clerkUserId);
      expect(slugRes.status).toBe(200);
      expect(await slugRes.json<{ event: unknown }>()).toMatchObject({
        event: { id: totalClosed.id, adhocFeeMode: "total", settledShareSek: 17 },
      });

      const idRes = await get(`/events/${totalOpen.id}`, viewer.clerkUserId);
      expect(idRes.status).toBe(200);
      expect(await idRes.json<{ event: unknown }>()).toMatchObject({
        event: { id: totalOpen.id, adhocFeeMode: "total", settledShareSek: null },
      });
    });

    it("exposes bookingPolicy on list, detail by id, and detail by slug", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const viewer = await makeMember(t.db);
      const legacyEvent = await addEvent(admin.id);
      const v2Event = await addEvent(admin.id, {
        kind: "admin_oneoff",
        seriesId: null,
        adhocFee: 85,
        bookingPolicy: "v2",
      });

      const listRes = await get("/events", viewer.clerkUserId);
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json<{
        events: Array<{ id: string; bookingPolicy: string }>;
      }>();
      const byEventId = new Map(listBody.events.map((e) => [e.id, e.bookingPolicy]));
      expect(byEventId.get(legacyEvent.id)).toBe("legacy");
      expect(byEventId.get(v2Event.id)).toBe("v2");

      const idRes = await get(`/events/${v2Event.id}`, viewer.clerkUserId);
      expect(idRes.status).toBe(200);
      expect(await idRes.json<{ event: unknown }>()).toMatchObject({
        event: { id: v2Event.id, bookingPolicy: "v2" },
      });

      const slugRes = await get(`/events/by-slug/${legacyEvent.shareSlug}`, viewer.clerkUserId);
      expect(slugRes.status).toBe(200);
      expect(await slugRes.json<{ event: unknown }>()).toMatchObject({
        event: { id: legacyEvent.id, bookingPolicy: "legacy" },
      });
    });

    it("exposes seriesAccessMode ('open' | 'restricted' | null) on GET /events", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      await t.db.insert(series).values({
        id: "ser_restricted",
        termId: "t1",
        name: "Restricted",
        format: "Open",
        weekday: 5,
        startTime: "19:00",
        durationMin: 90,
        capacity: 12,
        passPrice: 1200,
        adhocFee: 120,
        shareSlug: "series-slug-res",
        passCap: 10,
        accessMode: "restricted",
      });
      const openEv = await addEvent(admin.id, { seriesId: "ser_1" });
      const resEv = await addEvent(admin.id, { seriesId: "ser_restricted" });
      const oneoffEv = await addEvent(admin.id, { seriesId: null, kind: "admin_oneoff" });

      const res = await get("/events", admin.clerkUserId);
      expect(res.status).toBe(200);
      const body = await res.json<{
        events: Array<{ id: string; seriesAccessMode: string | null }>;
      }>();
      const modeById = new Map(body.events.map((e) => [e.id, e.seriesAccessMode]));
      expect(modeById.get(openEv.id)).toBe("open");
      expect(modeById.get(resEv.id)).toBe("restricted");
      expect(modeById.get(oneoffEv.id)).toBeNull();
    });

    it("answers 404 for an unknown slug", async () => {
      const viewer = await makeMember(t.db);
      expect((await get("/events/by-slug/nope", viewer.clerkUserId)).status).toBe(404);
    });

    it("series next skips cancelled and closed events and returns the earliest open one", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const viewer = await makeMember(t.db);
      await addEvent(admin.id, { startsInHours: 24, status: "cancelled" });
      await addEvent(admin.id, { startsInHours: 30, status: "closed" });
      await addEvent(admin.id, { startsInHours: 36, rsvpCloseAt: at(-1) }); // closed by time
      await addEvent(admin.id, { startsInHours: 40, seriesId: "ser_2" }); // other series
      const open = await addEvent(admin.id, { startsInHours: 168 });
      await addEvent(admin.id, { startsInHours: 240 });

      const res = await get("/series/by-slug/series-slug-ser_1/next", viewer.clerkUserId);
      expect(res.status).toBe(200);
      expect((await res.json<{ event: { id: string } }>()).event.id).toBe(open.id);
    });

    it("series next is 404 when nothing is open, or the slug is unknown", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      await addEvent(admin.id, { status: "cancelled" });
      expect((await get("/series/by-slug/series-slug-ser_1/next", admin.clerkUserId)).status).toBe(
        404,
      );
      expect((await get("/series/by-slug/missing/next", admin.clerkUserId)).status).toBe(404);
    });

    it("hides draft-term events from lists, details, and series next while keeping one-offs visible, and reveals them once open_for_passes", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const viewer = await makeMember(t.db);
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
        capacity: 12,
        passPrice: 1200,
        adhocFee: 120,
        shareSlug: "series-slug-draft",
        passCap: 10,
      });

      const draftUpcoming = await addEvent(admin.id, { seriesId: "ser_draft", startsInHours: 24 });
      const draftPast = await addEvent(admin.id, {
        seriesId: "ser_draft",
        startsInHours: -48,
        rsvpCloseAt: at(-72),
      });
      const oneoff = await addEvent(admin.id, {
        seriesId: null,
        kind: "member_oneoff",
        startsInHours: 48,
      });

      const upcomingDraft = await (
        await get("/events?scope=upcoming", viewer.clerkUserId)
      ).json<{ events: Array<{ id: string }> }>();
      expect(upcomingDraft.events.map((e) => e.id)).toEqual([oneoff.id]);

      const pastDraft = await (
        await get("/events?scope=past", viewer.clerkUserId)
      ).json<{ events: Array<{ id: string }> }>();
      expect(pastDraft.events).toEqual([]);

      expect((await get(`/events/${draftUpcoming.id}`, viewer.clerkUserId)).status).toBe(404);
      expect((await get(`/events/${draftUpcoming.id}`, admin.clerkUserId)).status).toBe(404);
      expect(
        (await get(`/events/by-slug/${draftUpcoming.shareSlug}`, viewer.clerkUserId)).status,
      ).toBe(404);
      expect((await get("/series/by-slug/series-slug-draft/next", viewer.clerkUserId)).status).toBe(
        404,
      );

      // Opening the term for passes reveals its events across all member reads.
      await t.db.update(term).set({ status: "open_for_passes" }).where(eq(term.id, "t_draft"));

      const upcomingOpen = await (
        await get("/events?scope=upcoming", viewer.clerkUserId)
      ).json<{ events: Array<{ id: string }> }>();
      expect(upcomingOpen.events.map((e) => e.id)).toEqual([draftUpcoming.id, oneoff.id]);

      const pastOpen = await (
        await get("/events?scope=past", viewer.clerkUserId)
      ).json<{ events: Array<{ id: string }> }>();
      expect(pastOpen.events.map((e) => e.id)).toEqual([draftPast.id]);

      expect((await get(`/events/${draftUpcoming.id}`, viewer.clerkUserId)).status).toBe(200);
      expect(
        (await get(`/events/by-slug/${draftUpcoming.shareSlug}`, viewer.clerkUserId)).status,
      ).toBe(200);
      const nextRes = await get("/series/by-slug/series-slug-draft/next", viewer.clerkUserId);
      expect(nextRes.status).toBe(200);
      expect((await nextRes.json<{ event: { id: string } }>()).event.id).toBe(draftUpcoming.id);
    });
  });

  describe("access", () => {
    it("401 without identity", async () => {
      expect((await app().request("/events", {}, testEnv)).status).toBe(401);
    });

    it("a pending member is refused and gets no event or attendee data", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const pending = await makeMember(t.db, { status: "pending" });
      const row = await addEvent(admin.id);
      const res = await get(`/events/by-slug/${row.shareSlug}`, pending.clerkUserId);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).not.toContain("attendees");
      expect(text).not.toContain(row.title);
    });
  });

  describe("writes", () => {
    it("the creator edits their one-off; audit row and OG publish follow", async () => {
      const owner = await makeMember(t.db);
      const row = await addEvent(owner.id, { kind: "member_oneoff", seriesId: null });
      og.calls.length = 0;

      const res = await patch(`/events/${row.id}`, owner.clerkUserId, {
        title: "Friday fun",
        location: "Hall Y",
      });
      expect(res.status).toBe(200);
      const [saved] = await t.db.select().from(event).where(eq(event.id, row.id));
      expect(saved).toMatchObject({ title: "Friday fun", location: "Hall Y" });
      expect(og.calls).toHaveLength(1);
      expect(JSON.parse(og.calls[0]!.html)).toMatchObject({ title: "Friday fun" });
      const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, row.id));
      expect(audits.map((a) => a.action)).toContain("event.update");
    });

    it("an admin and the series captain may edit a series event; another member may not", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const captain = await makeMember(t.db);
      const other = await makeMember(t.db);
      await t.db.insert(seriesCaptain).values({ seriesId: "ser_1", memberId: captain.id });
      const row = await addEvent(admin.id);

      expect((await patch(`/events/${row.id}`, other.clerkUserId, { title: "x" })).status).toBe(
        403,
      );
      expect(
        (await patch(`/events/${row.id}`, captain.clerkUserId, { title: "By captain" })).status,
      ).toBe(200);
      expect(
        (await patch(`/events/${row.id}`, admin.clerkUserId, { title: "By admin" })).status,
      ).toBe(200);
    });

    it("past events are read-only: 409, nothing saved, nothing published", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const row = await addEvent(admin.id, { startsInHours: -48, rsvpCloseAt: at(-72) });
      og.calls.length = 0;

      const res = await patch(`/events/${row.id}`, admin.clerkUserId, { title: "Rewrite history" });
      expect(res.status).toBe(409);
      expect((await res.json<{ error: string }>()).error).toBe("event_read_only");
      const [saved] = await t.db.select().from(event).where(eq(event.id, row.id));
      expect(saved!.title).toBe(row.title);
      expect(og.calls).toHaveLength(0);

      const detail = await get(`/events/${row.id}`, admin.clerkUserId);
      expect((await detail.json<{ event: { readOnly: boolean } }>()).event.readOnly).toBe(true);
    });

    it("rejects an empty title and unknown fields", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const row = await addEvent(admin.id);
      expect((await patch(`/events/${row.id}`, admin.clerkUserId, { title: "  " })).status).toBe(
        400,
      );
      expect((await patch(`/events/${row.id}`, admin.clerkUserId, { capacity: 1 })).status).toBe(
        400,
      );
    });

    it("404 for an unknown event", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      expect((await patch("/events/nope", admin.clerkUserId, { title: "x" })).status).toBe(404);
    });

    it("PATCH /events/:id rejects draft-term events with 404 without mutating or publishing OG", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      await t.db.insert(term).values({
        id: "t_draft_patch",
        name: "Draft Term",
        startsOn: "2027-08-01",
        endsOn: "2027-12-01",
        status: "draft",
      });
      await t.db.insert(series).values({
        id: "ser_draft_patch",
        termId: "t_draft_patch",
        name: "Draft Series",
        format: "Open",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        capacity: 12,
        passPrice: 1200,
        adhocFee: 120,
        shareSlug: "ser-draft-patch",
        passCap: 10,
      });
      const draftEv = await addEvent(admin.id, { seriesId: "ser_draft_patch", title: "Original" });
      og.calls.length = 0;

      const res = await patch(`/events/${draftEv.id}`, admin.clerkUserId, {
        title: "Mutated Draft",
      });
      expect(res.status).toBe(404);
      expect(og.calls).toHaveLength(0);

      const [saved] = await t.db.select().from(event).where(eq(event.id, draftEv.id));
      expect(saved?.title).toBe("Original");
    });

    it("PATCH /events/:id with location on a closed event triggers materialChangeAt and notifies active attendees", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const attendee = await makeMember(t.db);
      const row = await addEvent(admin.id, { status: "closed", rsvpCloseAt: at(-2) });
      await t.db.insert(rsvp).values({
        id: "rsv_closed_loc",
        eventId: row.id,
        memberId: attendee.id,
        status: "confirmed",
        tier: 2,
        requestedAt: at(-5),
      });

      const res = await patch(`/events/${row.id}`, admin.clerkUserId, { location: "New Hall" });
      expect(res.status).toBe(200);

      const [saved] = await t.db.select().from(event).where(eq(event.id, row.id));
      expect(saved!.location).toBe("New Hall");
      expect(saved!.materialChangeAt).toEqual(new Date(NOW));

      const notifs = await t.db
        .select()
        .from(notification)
        .where(eq(notification.memberId, attendee.id));
      expect(notifs.some((n) => n.title === "Event updated")).toBe(true);
    });

    it("PATCH /events/:id with location on a past-close scheduled event closes it and triggers materialChangeAt", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const attendee = await makeMember(t.db);
      const row = await addEvent(admin.id, { status: "scheduled", rsvpCloseAt: at(-1) });
      await t.db.insert(rsvp).values({
        id: "rsv_due_loc",
        eventId: row.id,
        memberId: attendee.id,
        status: "confirmed",
        tier: 1,
        requestedAt: at(-5),
      });

      const res = await patch(`/events/${row.id}`, admin.clerkUserId, { location: "Court B" });
      expect(res.status).toBe(200);

      const [saved] = await t.db.select().from(event).where(eq(event.id, row.id));
      expect(saved!.status).toBe("closed");
      expect(saved!.location).toBe("Court B");
      expect(saved!.materialChangeAt).toEqual(new Date(NOW));
    });
  });
});
