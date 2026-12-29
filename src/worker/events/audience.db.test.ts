import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  event,
  member,
  pass,
  reminderRule,
  rsvp,
  series,
  seriesCaptain,
  seriesDiscountEligible,
  seriesInvitedMember,
  term,
} from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { requestIdMiddleware } from "../ops/logging";
import { mountBackendRoutes } from "../registry";
import { planRule } from "../reminders/service";
import { BOOKING_CONTRACT_HEADER, BOOKING_CONTRACT_VERSION } from "../rsvp/contracts";
import { claimSpot } from "../rsvp/claim";
import { closeEvent } from "../rsvp/close";
import { configureRsvpDeps } from "../rsvp/deps";
import { cancelEvent } from "../rsvp/eventchange";
import { cancelRsvp, declineRsvp, putRsvp } from "../rsvp/model";
import { organizerAddMember, organizerRemoveMember } from "../rsvp/organizer";
import { lateCancelRsvp, putLateRsvp } from "../rsvp/postclose";
import { createPrepaidPort } from "../passes/prepaid";
import { configureShareDeps } from "../share/deps";
import { createShareServeApp } from "../share/routes";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { configureEventsDeps } from "./deps";
import { createEvent } from "./model";

const NOW = "2027-03-10T12:00:00.000Z";
const HOUR = 3_600_000;
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

const at = (hoursFromNow: number): Date => new Date(new Date(NOW).getTime() + hoursFromNow * HOUR);

type Member = Awaited<ReturnType<typeof makeMember>>;

describe("series access policy and visibility (S15.1)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let og: FakePublishOg;
  let keySeq = 0;

  const h = new Hono<AppEnv>();
  h.use("*", requestIdMiddleware({ now: () => clock.now().getTime() }));
  h.route("/", createShareServeApp());
  mountBackendRoutes(h);

  async function api(
    as: Member | null,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: { body?: unknown; headers?: Record<string, string>; v2?: boolean } = {},
  ) {
    const headers: Record<string, string> = { ...opts.headers };
    if (as) headers[TEST_IDENTITY_HEADER] = as.clerkUserId;
    if (method === "POST" || method === "PUT" || method === "DELETE") {
      headers["Idempotency-Key"] = headers["Idempotency-Key"] ?? `k_${String(++keySeq)}`;
    }
    if (opts.v2) {
      headers[BOOKING_CONTRACT_HEADER] = BOOKING_CONTRACT_VERSION;
    }
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await h.request(`/api/v1${path}`, init, testEnv);
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    return { status: res.status, json: json as Record<string, unknown> };
  }

  async function seedPersonas() {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Alice" });
    const captain = await makeMember(t.db, { displayName: "Captain Carl" });
    const invited = await makeMember(t.db, { displayName: "Invited Iris" });
    const passHolder = await makeMember(t.db, { displayName: "PassHolder Pat" });
    const eventOnly = await makeMember(t.db, { displayName: "EventOnly Eve" });
    const uninvited = await makeMember(t.db, { displayName: "Uninvited Uma" });
    const discountOnly = await makeMember(t.db, { displayName: "DiscountOnly Dan" });
    const inactive = await makeMember(t.db, { status: "inactive", displayName: "Inactive Ian" });
    const pending = await makeMember(t.db, { status: "pending", displayName: "Pending Pia" });
    return {
      admin,
      captain,
      invited,
      passHolder,
      eventOnly,
      uninvited,
      discountOnly,
      inactive,
      pending,
    };
  }

  async function seedSeriesFixture(personas: Awaited<ReturnType<typeof seedPersonas>>) {
    await t.db.insert(term).values([
      {
        id: "term_active",
        name: "Spring 2027",
        startsOn: "2027-03-01",
        endsOn: "2027-06-30",
        status: "active",
      },
      {
        id: "term_draft",
        name: "Autumn 2027 Draft",
        startsOn: "2027-09-01",
        endsOn: "2027-12-20",
        status: "draft",
      },
    ]);

    await t.db.insert(series).values([
      {
        id: "ser_restricted",
        termId: "term_active",
        name: "Invite Only Night",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        location: "Court 1",
        capacity: 12,
        passPrice: 1000,
        discountedPassPrice: 800,
        adhocFee: 120,
        maxGuestsDefault: 0,
        rsvpCloseOffsetMin: 60,
        shareSlug: "slug-restricted",
        passCap: 10,
        accessMode: "restricted",
      },
      {
        id: "ser_open",
        termId: "term_active",
        name: "Open Night",
        format: "Open",
        weekday: 2,
        startTime: "18:00",
        durationMin: 90,
        location: "Court 2",
        capacity: 12,
        passPrice: 900,
        adhocFee: 100,
        maxGuestsDefault: 1,
        rsvpCloseOffsetMin: 60,
        shareSlug: "slug-open",
        passCap: 10,
        accessMode: "open",
      },
      {
        id: "ser_draft_res",
        termId: "term_draft",
        name: "Draft Restricted",
        format: "Singles",
        weekday: 5,
        startTime: "18:00",
        durationMin: 60,
        location: "Court 3",
        capacity: 8,
        passPrice: 800,
        adhocFee: 100,
        maxGuestsDefault: 0,
        rsvpCloseOffsetMin: 60,
        shareSlug: "slug-draft-res",
        passCap: 8,
        accessMode: "restricted",
      },
    ]);

    await t.db
      .insert(seriesCaptain)
      .values({ seriesId: "ser_restricted", memberId: personas.captain.id });
    await t.db.insert(seriesInvitedMember).values({
      seriesId: "ser_restricted",
      memberId: personas.invited.id,
      invitedBy: personas.admin.id,
    });
    await t.db.insert(seriesInvitedMember).values({
      seriesId: "ser_draft_res",
      memberId: personas.invited.id,
      invitedBy: personas.admin.id,
    });
    await t.db.insert(seriesDiscountEligible).values({
      seriesId: "ser_restricted",
      memberId: personas.discountOnly.id,
    });
    await t.db.insert(pass).values({
      id: "pas_restricted_pat",
      memberId: personas.passHolder.id,
      seriesId: "ser_restricted",
      priceCharged: 1000,
      eventsCovered: 10,
      status: "active",
      purchasedAt: at(-48),
    });

    const ctx = { db: t.db, clock, publishOg: og };
    // Create event A created by uninvited (to verify createdBy does NOT grant access on restricted series).
    const evtA = await createEvent(ctx, {
      seriesId: "ser_restricted",
      kind: "series",
      createdBy: personas.uninvited.id,
      title: "Restricted Date A",
      format: "Mixed Doubles",
      startsAt: at(24),
      endsAt: at(26),
      location: "Court 1",
      capacity: 12,
      adhocFee: 120,
      maxGuestsPerMember: 0,
      rsvpCloseAt: at(20),
      allocationMode: "tiered",
    });
    const evtB = await createEvent(ctx, {
      seriesId: "ser_restricted",
      kind: "series",
      createdBy: personas.admin.id,
      title: "Restricted Date B",
      format: "Mixed Doubles",
      startsAt: at(48),
      endsAt: at(50),
      location: "Court 1",
      capacity: 12,
      adhocFee: 120,
      maxGuestsPerMember: 0,
      rsvpCloseAt: at(44),
      allocationMode: "tiered",
    });
    const evtOpen = await createEvent(ctx, {
      seriesId: "ser_open",
      kind: "series",
      createdBy: personas.admin.id,
      title: "Open Date",
      format: "Open",
      startsAt: at(72),
      endsAt: at(74),
      location: "Court 2",
      capacity: 12,
      adhocFee: 100,
      maxGuestsPerMember: 1,
      rsvpCloseAt: at(68),
      allocationMode: "tiered",
    });
    const evtDraft = await createEvent(ctx, {
      seriesId: "ser_draft_res",
      kind: "series",
      createdBy: personas.admin.id,
      title: "Draft Date",
      format: "Singles",
      startsAt: at(96),
      endsAt: at(98),
      location: "Court 3",
      capacity: 8,
      adhocFee: 100,
      maxGuestsPerMember: 0,
      rsvpCloseAt: at(92),
      allocationMode: "tiered",
    });

    // EventOnly Eve has an active RSVP on evtA only.
    await t.db.insert(rsvp).values({
      id: "rsv_eve_a",
      eventId: evtA.id,
      memberId: personas.eventOnly.id,
      status: "confirmed",
      tier: 2,
      requestedAt: at(-2),
      confirmedAt: at(-2),
    });

    return { evtA, evtB, evtOpen, evtDraft };
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
    og = new FakePublishOg();
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => og });
    configureRsvpDeps({ prepaid: createPrepaidPort });
    configureShareDeps({ db: () => Promise.resolve(t.db), clock });
  });

  afterEach(async () => {
    configureShareDeps({});
    configureRsvpDeps({});
    configureEventsDeps({});
    configureRequestDeps({});
    await t.close();
  });

  it("enforces the full 7-persona access matrix across list, detail, slug, next, attendees, and guessed IDs", async () => {
    const p = await seedPersonas();
    const { evtA, evtB, evtOpen, evtDraft } = await seedSeriesFixture(p);

    // 1. GET /events (upcoming)
    const listIds = async (who: Member) => {
      const r = await api(who, "GET", "/events?scope=upcoming");
      expect(r.status).toBe(200);
      return (r.json.events as Array<{ id: string }>).map((e) => e.id);
    };

    expect(await listIds(p.admin)).toEqual([evtA.id, evtB.id, evtOpen.id]);
    expect(await listIds(p.captain)).toEqual([evtA.id, evtB.id, evtOpen.id]);
    expect(await listIds(p.invited)).toEqual([evtA.id, evtB.id, evtOpen.id]);
    expect(await listIds(p.passHolder)).toEqual([evtA.id, evtB.id, evtOpen.id]);
    expect(await listIds(p.eventOnly)).toEqual([evtA.id, evtOpen.id]);
    expect(await listIds(p.uninvited)).toEqual([evtOpen.id]);
    expect(await listIds(p.discountOnly)).toEqual([evtOpen.id]);

    expect((await api(p.inactive, "GET", "/events")).status).toBe(403);
    expect((await api(p.pending, "GET", "/events")).status).toBe(403);

    // 2. Detail, by-slug, attendees, /series/by-slug/:slug/next
    const checkAccess = async (
      who: Member,
      targetEvt: typeof evtA,
      expectedStatus: 200 | 403 | 404,
    ) => {
      const byId = await api(who, "GET", `/events/${targetEvt.id}`);
      expect(byId.status, `GET /events/${targetEvt.id} for ${who.displayName}`).toBe(
        expectedStatus,
      );
      if (expectedStatus === 403) expect(byId.json.error).toBe("not_eligible");

      const bySlug = await api(who, "GET", `/events/by-slug/${targetEvt.shareSlug}`);
      expect(bySlug.status).toBe(expectedStatus);

      const attendees = await api(who, "GET", `/events/${targetEvt.id}/attendees`);
      expect(attendees.status).toBe(expectedStatus);
    };

    for (const allowed of [p.admin, p.captain, p.invited, p.passHolder]) {
      await checkAccess(allowed, evtA, 200);
      await checkAccess(allowed, evtB, 200);
      await checkAccess(allowed, evtDraft, 404);
      const nextRes = await api(allowed, "GET", "/series/by-slug/slug-restricted/next");
      expect(nextRes.status).toBe(200);
      expect((nextRes.json.event as { id: string }).id).toBe(evtA.id);
    }

    // EventOnly can view evtA (own date) and /next because evtA is the next open event, but NOT evtB.
    await checkAccess(p.eventOnly, evtA, 200);
    await checkAccess(p.eventOnly, evtB, 403);
    const eveNext = await api(p.eventOnly, "GET", "/series/by-slug/slug-restricted/next");
    expect(eveNext.status).toBe(200);
    expect((eveNext.json.event as { id: string }).id).toBe(evtA.id);

    // If evtA is skipped/closed so evtB becomes next, eventOnly gets 403 on /series/by-slug/slug-restricted/next.
    await t.db.update(event).set({ status: "cancelled" }).where(eq(event.id, evtA.id));
    expect((await api(p.eventOnly, "GET", "/series/by-slug/slug-restricted/next")).status).toBe(
      403,
    );
    await t.db.update(event).set({ status: "scheduled" }).where(eq(event.id, evtA.id));

    // Uninvited & discountOnly are blocked everywhere on restricted series (even though uninvited is evtA.createdBy!).
    for (const denied of [p.uninvited, p.discountOnly]) {
      await checkAccess(denied, evtA, 403);
      await checkAccess(denied, evtB, 403);
      await checkAccess(denied, evtDraft, 404);
      const nextRes = await api(denied, "GET", "/series/by-slug/slug-restricted/next");
      expect(nextRes.status).toBe(403);
      expect(nextRes.json.error).toBe("not_eligible");
    }

    // Guessed non-existent ID returns 404, draft series /next returns 404.
    expect((await api(p.uninvited, "GET", "/events/evt_does_not_exist")).status).toBe(404);
    expect((await api(p.admin, "GET", "/series/by-slug/slug-draft-res/next")).status).toBe(404);
    expect((await api(p.uninvited, "GET", "/series/by-slug/slug-draft-res/next")).status).toBe(404);
  }, 15_000);

  it("filters hidden restricted events in SQL before pagination/limits (B04: >120 upcoming & >50 past)", async () => {
    const p = await seedPersonas();
    await t.db.insert(term).values({
      id: "term_lim",
      name: "Limit Term",
      startsOn: "2027-01-01",
      endsOn: "2027-12-31",
      status: "active",
    });
    await t.db.insert(series).values([
      {
        id: "ser_lim_res",
        termId: "term_lim",
        name: "Hidden Restricted",
        format: "Open",
        weekday: 1,
        startTime: "18:00",
        durationMin: 60,
        capacity: 8,
        passPrice: 1000,
        adhocFee: 100,
        shareSlug: "slug-lim-res",
        passCap: 8,
        accessMode: "restricted",
      },
      {
        id: "ser_lim_open",
        termId: "term_lim",
        name: "Visible Open",
        format: "Open",
        weekday: 2,
        startTime: "18:00",
        durationMin: 60,
        capacity: 8,
        passPrice: 1000,
        adhocFee: 100,
        shareSlug: "slug-lim-open",
        passCap: 8,
        accessMode: "open",
      },
    ]);

    // 125 upcoming restricted events earlier than 1 open upcoming event.
    const upcomingRows = Array.from({ length: 125 }, (_, i) => ({
      id: `evt_up_res_${String(i)}`,
      seriesId: "ser_lim_res",
      kind: "series" as const,
      createdBy: p.admin.id,
      title: `Hidden Up ${String(i)}`,
      format: "Open" as const,
      startsAt: at(10 + i),
      endsAt: at(11 + i),
      capacity: 8,
      adhocFee: 100,
      rsvpCloseAt: at(9 + i),
      allocationMode: "tiered" as const,
      shareSlug: `up-res-${String(i)}`,
    }));
    // 55 past restricted events newer than 1 older open past event.
    const pastRows = Array.from({ length: 55 }, (_, i) => ({
      id: `evt_past_res_${String(i)}`,
      seriesId: "ser_lim_res",
      kind: "series" as const,
      createdBy: p.admin.id,
      title: `Hidden Past ${String(i)}`,
      format: "Open" as const,
      startsAt: at(-(10 + i)),
      endsAt: at(-(9 + i)),
      capacity: 8,
      adhocFee: 100,
      rsvpCloseAt: at(-(11 + i)),
      allocationMode: "tiered" as const,
      shareSlug: `past-res-${String(i)}`,
      status: "completed" as const,
    }));

    await t.db.insert(event).values([
      ...upcomingRows,
      {
        id: "evt_up_open",
        seriesId: "ser_lim_open",
        kind: "series",
        createdBy: p.admin.id,
        title: "Visible Upcoming Open",
        format: "Open",
        startsAt: at(500),
        endsAt: at(501),
        capacity: 8,
        adhocFee: 100,
        rsvpCloseAt: at(499),
        allocationMode: "tiered",
        shareSlug: "up-open-visible",
      },
      ...pastRows,
      {
        id: "evt_past_open",
        seriesId: "ser_lim_open",
        kind: "series",
        createdBy: p.admin.id,
        title: "Visible Past Open",
        format: "Open",
        startsAt: at(-500),
        endsAt: at(-499),
        capacity: 8,
        adhocFee: 100,
        rsvpCloseAt: at(-501),
        allocationMode: "tiered",
        shareSlug: "past-open-visible",
        status: "completed",
      },
    ]);

    const up = await api(p.uninvited, "GET", "/events?scope=upcoming");
    expect(up.status).toBe(200);
    expect((up.json.events as Array<{ id: string }>).map((e) => e.id)).toEqual(["evt_up_open"]);

    const past = await api(p.uninvited, "GET", "/events?scope=past");
    expect(past.status).toBe(200);
    expect((past.json.events as Array<{ id: string }>).map((e) => e.id)).toEqual(["evt_past_open"]);
  });

  it("unauthorized requests NEVER trigger closeDueEvents on detail, next, attendees, rsvp, postclose, late, late-cancel, or claim", async () => {
    const p = await seedPersonas();
    const { evtA } = await seedSeriesFixture(p);

    // Make evtA due for close.
    await t.db
      .update(event)
      .set({ rsvpCloseAt: at(-1), closedProcessedAt: null, status: "scheduled" })
      .where(eq(event.id, evtA.id));

    const assertStillScheduled = async () => {
      const [row] = await t.db.select().from(event).where(eq(event.id, evtA.id));
      expect(row?.status).toBe("scheduled");
      expect(row?.closedProcessedAt).toBeNull();
    };

    expect((await api(p.uninvited, "GET", `/events/${evtA.id}`)).status).toBe(403);
    await assertStillScheduled();

    expect((await api(p.uninvited, "GET", `/events/by-slug/${evtA.shareSlug}`)).status).toBe(403);
    await assertStillScheduled();

    expect((await api(p.uninvited, "GET", "/series/by-slug/slug-restricted/next")).status).toBe(
      403,
    );
    await assertStillScheduled();

    expect((await api(p.uninvited, "GET", `/events/${evtA.id}/attendees`)).status).toBe(403);
    await assertStillScheduled();

    expect((await api(p.uninvited, "GET", `/events/${evtA.id}/rsvp`)).status).toBe(403);
    await assertStillScheduled();

    expect((await api(p.uninvited, "GET", `/events/${evtA.id}/rsvp/postclose`)).status).toBe(403);
    await assertStillScheduled();

    expect(
      (await api(p.uninvited, "PUT", `/events/${evtA.id}/rsvp/late`, { body: { guests: [] } }))
        .status,
    ).toBe(403);
    await assertStillScheduled();

    expect(
      (await api(p.uninvited, "POST", `/events/${evtA.id}/rsvp/late-cancel`, { body: {} })).status,
    ).toBe(403);
    await assertStillScheduled();

    expect((await api(p.uninvited, "POST", `/events/${evtA.id}/claim`, { body: {} })).status).toBe(
      403,
    );
    await assertStillScheduled();

    // Direct service calls must also fail without triggering closeDueEvents.
    expect(
      await putLateRsvp(t.db, clock, createPrepaidPort(t.db), {
        eventId: evtA.id,
        memberId: p.uninvited.id,
        guests: [],
      }),
    ).toEqual({ ok: false, error: "not_eligible" });
    await assertStillScheduled();

    expect(
      await lateCancelRsvp(t.db, clock, {
        eventId: evtA.id,
        memberId: p.uninvited.id,
        enforceAccess: true,
      }),
    ).toEqual({ ok: false, error: "not_eligible" });
    await assertStillScheduled();

    // NB-1: enforceAccess defaults to true when omitted.
    expect(
      await lateCancelRsvp(t.db, clock, {
        eventId: evtA.id,
        memberId: p.uninvited.id,
      }),
    ).toEqual({ ok: false, error: "not_eligible" });
    await assertStillScheduled();

    expect(
      await claimSpot(t.db, clock, {
        eventId: evtA.id,
        memberId: p.uninvited.id,
      }),
    ).toEqual({ ok: false, error: "not_eligible" });
    await assertStillScheduled();
  });

  it("enforces pre-close and post-close RSVP/claim (legacy & v2), and event-only loses access immediately on cancel", async () => {
    const p = await seedPersonas();
    const { evtA, evtB } = await seedSeriesFixture(p);

    // Pre-close: invited can PUT/DELETE/decline; uninvited & discountOnly get 403.
    expect(
      (await api(p.uninvited, "PUT", `/events/${evtB.id}/rsvp`, { body: { guests: [] } })).status,
    ).toBe(403);
    expect(
      (await api(p.discountOnly, "PUT", `/events/${evtB.id}/rsvp`, { body: { guests: [] } }))
        .status,
    ).toBe(403);
    expect((await api(p.uninvited, "DELETE", `/events/${evtB.id}/rsvp`)).status).toBe(403);
    expect((await api(p.uninvited, "POST", `/events/${evtB.id}/rsvp/decline`)).status).toBe(403);
    expect(
      (await api(p.eventOnly, "PUT", `/events/${evtB.id}/rsvp`, { body: { guests: [] } })).status,
    ).toBe(403);

    expect(
      (await api(p.invited, "PUT", `/events/${evtB.id}/rsvp`, { body: { guests: [] } })).status,
    ).toBe(200);
    expect(
      (await api(p.captain, "PUT", `/events/${evtB.id}/rsvp`, { body: { guests: [] } })).status,
    ).toBe(200);
    expect(
      (await api(p.passHolder, "PUT", `/events/${evtB.id}/rsvp`, { body: { guests: [] } })).status,
    ).toBe(200);

    // Direct model calls enforce access inside transaction too.
    expect(
      await putRsvp(t.db, clock, createPrepaidPort(t.db), {
        eventId: evtB.id,
        memberId: p.uninvited.id,
        guests: [],
      }),
    ).toEqual({ ok: false, error: "not_eligible" });
    expect(await cancelRsvp(t.db, clock, { eventId: evtB.id, memberId: p.inactive.id })).toEqual({
      ok: false,
      error: "not_eligible",
    });
    expect(await declineRsvp(t.db, clock, { eventId: evtB.id, memberId: p.uninvited.id })).toEqual({
      ok: false,
      error: "not_eligible",
    });

    // EventOnly cancels pre-close on evtA -> immediately loses access to evtA.
    expect((await api(p.eventOnly, "DELETE", `/events/${evtA.id}/rsvp`)).status).toBe(200);
    expect((await api(p.eventOnly, "GET", `/events/${evtA.id}`)).status).toBe(403);

    // Post-close (legacy & v2): test v2 event and legacy event.
    const ctx = { db: t.db, clock, publishOg: og };
    const evtV2 = await createEvent(ctx, {
      seriesId: "ser_restricted",
      kind: "series",
      createdBy: p.admin.id,
      title: "Restricted V2",
      format: "Mixed Doubles",
      startsAt: at(10),
      endsAt: at(12),
      location: "Court 1",
      capacity: 1,
      adhocFee: 120,
      maxGuestsPerMember: 0,
      rsvpCloseAt: at(5),
      allocationMode: "tiered",
      bookingPolicy: "v2",
    });
    const evtLegacy = await createEvent(ctx, {
      seriesId: "ser_restricted",
      kind: "series",
      createdBy: p.admin.id,
      title: "Restricted Legacy",
      format: "Mixed Doubles",
      startsAt: at(14),
      endsAt: at(16),
      location: "Court 1",
      capacity: 1,
      adhocFee: 120,
      maxGuestsPerMember: 0,
      rsvpCloseAt: at(6),
      allocationMode: "tiered",
      bookingPolicy: "legacy",
    });

    // Seed eventOnly as confirmed on both evtV2 and evtLegacy, then close both.
    await t.db.insert(rsvp).values([
      {
        id: "rsv_eve_v2",
        eventId: evtV2.id,
        memberId: p.eventOnly.id,
        status: "requested",
        tier: 2,
        requestedAt: at(-1),
      },
      {
        id: "rsv_eve_leg",
        eventId: evtLegacy.id,
        memberId: p.eventOnly.id,
        status: "requested",
        tier: 2,
        requestedAt: at(-1),
      },
    ]);

    clock.set(at(7));
    expect(await closeEvent(t.db, clock, evtV2.id)).toBe(true);
    expect(await closeEvent(t.db, clock, evtLegacy.id)).toBe(true);

    // Uninvited blocked on postclose/late/late-cancel/claim for both legacy and v2.
    for (const ev of [evtLegacy, evtV2]) {
      const v2 = ev.bookingPolicy === "v2";
      expect((await api(p.uninvited, "GET", `/events/${ev.id}/rsvp/postclose`)).status).toBe(403);
      expect(
        (
          await api(p.uninvited, "PUT", `/events/${ev.id}/rsvp/late`, {
            v2,
            body: v2 ? { action: "join", expectedFeeSek: 120, guests: [] } : { guests: [] },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await api(p.uninvited, "POST", `/events/${ev.id}/rsvp/late-cancel`, {
            v2,
            body: v2 ? { action: "late_cancel" } : {},
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await api(p.uninvited, "POST", `/events/${ev.id}/claim`, {
            v2,
            body: v2 ? { offerId: "off_fake", expectedFeeSek: 120 } : {},
          })
        ).status,
      ).toBe(403);
    }

    // EventOnly late-cancels on evtV2 -> loses access immediately afterwards!
    const lcV2 = await api(p.eventOnly, "POST", `/events/${evtV2.id}/rsvp/late-cancel`, {
      v2: true,
      body: { action: "late_cancel" },
    });
    expect(lcV2.status).toBe(200);
    expect((await api(p.eventOnly, "GET", `/events/${evtV2.id}`)).status).toBe(403);
    expect((await api(p.eventOnly, "GET", `/events/${evtV2.id}/rsvp/postclose`)).status).toBe(403);

    // Invited can join open spot on evtV2 and evtLegacy post-close.
    expect(
      (
        await api(p.invited, "PUT", `/events/${evtV2.id}/rsvp/late`, {
          v2: true,
          body: { action: "join", expectedFeeSek: 120, guests: [] },
        })
      ).status,
    ).toBe(200);

    // EventOnly late-cancels on evtLegacy -> loses access immediately, then invited joins.
    expect(
      (await api(p.eventOnly, "POST", `/events/${evtLegacy.id}/rsvp/late-cancel`, { body: {} }))
        .status,
    ).toBe(200);
    expect((await api(p.eventOnly, "GET", `/events/${evtLegacy.id}`)).status).toBe(403);
    expect(
      (await api(p.invited, "PUT", `/events/${evtLegacy.id}/rsvp/late`, { body: { guests: [] } }))
        .status,
    ).toBe(200);

    // Option A regression check: deactivating an active member with a closed-event RSVP cancels it cleanly.
    const deactRes = await api(p.admin, "PATCH", `/members/${p.invited.id}/status`, {
      body: { status: "inactive" },
    });
    expect(deactRes.status).toBe(200);
    const [afterDeact] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, evtV2.id), eq(rsvp.memberId, p.invited.id)));
    expect(afterDeact?.status).toBe("late_cancelled");
  });

  it("enforces pass offers, self-purchase, admin grants, and dynamic access on grant & revoke", async () => {
    const p = await seedPersonas();
    await seedSeriesFixture(p);

    // Uninvited, eventOnly, discountOnly do NOT see restricted series in /passes/offers, and cannot POST /passes.
    for (const blocked of [p.uninvited, p.eventOnly, p.discountOnly]) {
      const offers = await api(blocked, "GET", "/passes/offers");
      expect(offers.status).toBe(200);
      expect((offers.json.offers as Array<{ seriesId: string }>).map((o) => o.seriesId)).toEqual([
        "ser_open",
      ]);

      const buy = await api(blocked, "POST", "/passes", { body: { seriesId: "ser_restricted" } });
      expect(buy.status).toBe(403);
      expect(buy.json.error).toBe("not_eligible");
    }

    // Admin, captain, invited, passHolder DO see ser_restricted in /passes/offers.
    for (const allowed of [p.admin, p.captain, p.invited, p.passHolder]) {
      const offers = await api(allowed, "GET", "/passes/offers");
      expect(offers.status).toBe(200);
      const ids = (offers.json.offers as Array<{ seriesId: string }>).map((o) => o.seriesId);
      expect(ids).toContain("ser_restricted");
      expect(ids).toContain("ser_open");
    }

    // Invited member can buy pass.
    const invitedBuy = await api(p.invited, "POST", "/passes", {
      body: { seriesId: "ser_restricted" },
    });
    expect(invitedBuy.status).toBe(201);

    // Admin can see restricted series offers for an uninvited active member via /admin/passes/offers,
    // while inactive targets receive empty offers.
    const adminOffersForUninvited = await api(
      p.admin,
      "GET",
      `/admin/passes/offers?memberId=${p.uninvited.id}`,
    );
    expect(adminOffersForUninvited.status).toBe(200);
    expect(
      (adminOffersForUninvited.json.offers as Array<{ seriesId: string }>).map((o) => o.seriesId),
    ).toEqual(["ser_open", "ser_restricted"]);

    const adminOffersForInactive = await api(
      p.admin,
      "GET",
      `/admin/passes/offers?memberId=${p.inactive.id}`,
    );
    expect(adminOffersForInactive.status).toBe(200);
    expect(adminOffersForInactive.json.offers).toEqual([]);

    // Admin can grant a pass to uninvited member -> dynamically grants access!
    const grant = await api(p.admin, "POST", "/admin/passes", {
      body: { seriesId: "ser_restricted", memberId: p.uninvited.id, priceSek: 500 },
    });
    expect(grant.status).toBe(201);
    const grantedPassId = (grant.json.pass as { id: string }).id;

    expect(
      ((await api(p.uninvited, "GET", "/events")).json.events as Array<{ seriesId: string }>).some(
        (e) => e.seriesId === "ser_restricted",
      ),
    ).toBe(true);
    expect(
      (
        (await api(p.uninvited, "GET", "/passes/offers")).json.offers as Array<{ seriesId: string }>
      ).some((o) => o.seriesId === "ser_restricted"),
    ).toBe(true);

    // Revoking the unpaid pass immediately removes access.
    const revoke = await api(p.admin, "POST", `/admin/passes/${grantedPassId}/revoke`, {
      body: { note: "revoked" },
    });
    expect(revoke.status).toBe(200);
    expect(
      ((await api(p.uninvited, "GET", "/events")).json.events as Array<{ seriesId: string }>).some(
        (e) => e.seriesId === "ser_restricted",
      ),
    ).toBe(false);
  });

  it("restricts event_unrsvped reminders on restricted series and excludes draft terms", async () => {
    const p = await seedPersonas();
    const { evtB, evtOpen } = await seedSeriesFixture(p);

    await t.db.insert(reminderRule).values({
      id: "rule_unrsvped",
      category: "event_unrsvped",
      enabled: true,
      params: { atPublish: true, hoursBeforeClose: 48 },
      minIntervalDays: 1,
      template: "RSVP to {event}",
    });

    const plan = await planRule(
      t.db,
      {
        id: "rule_unrsvped",
        kind: "event_unrsvped",
        enabled: true,
        minIntervalDays: 1,
        template: "RSVP to {event}",
        params: { atPublish: true, hoursBeforeClose: 48 },
      },
      clock.now(),
    );

    // Verify by event title/link since send.link is `/events/${slug}`.
    const sendsForEvtB = plan.sends
      .filter((s) => s.link === `/events/${evtB.shareSlug}`)
      .map((s) => s.memberId)
      .sort();
    expect(sendsForEvtB).toEqual([p.admin.id, p.captain.id, p.invited.id, p.passHolder.id].sort());
    expect(sendsForEvtB).not.toContain(p.uninvited.id);
    expect(sendsForEvtB).not.toContain(p.discountOnly.id);
    expect(sendsForEvtB).not.toContain(p.eventOnly.id);
    expect(sendsForEvtB).not.toContain(p.inactive.id);

    // Open series event still includes active uninvited/eventOnly/discountOnly members.
    const sendsForOpen = plan.sends
      .filter((s) => s.link === `/events/${evtOpen.shareSlug}`)
      .map((s) => s.memberId);
    expect(sendsForOpen).toContain(p.uninvited.id);

    // Draft term events produce zero reminder sends.
    expect(plan.sends.filter((s) => s.body.includes("Draft Date"))).toHaveLength(0);
  });

  it("filters oneoff options and blocks forged one-off targeting of unauthorized/draft series while keeping existing one-off audiences safe", async () => {
    const p = await seedPersonas();
    await seedSeriesFixture(p);

    const uninvitedOpts = await api(p.uninvited, "GET", "/events/oneoff/options");
    expect(uninvitedOpts.status).toBe(200);
    expect((uninvitedOpts.json.series as Array<{ id: string }>).map((s) => s.id)).toEqual([
      "ser_open",
    ]);

    const invitedOpts = await api(p.invited, "GET", "/events/oneoff/options");
    expect((invitedOpts.json.series as Array<{ id: string }>).map((s) => s.id)).toEqual([
      "ser_open",
      "ser_restricted",
    ]);

    // Forged POST /events targeting unauthorized restricted series or draft series -> 403 not_eligible.
    const forgedRestricted = await api(p.uninvited, "POST", "/events", {
      body: {
        title: "Forged Oneoff",
        startsAt: at(48).toISOString(),
        endsAt: at(50).toISOString(),
        capacity: 8,
        audienceKind: "series",
        audienceSeriesId: "ser_restricted",
      },
    });
    expect(forgedRestricted.status).toBe(403);
    expect(forgedRestricted.json.error).toBe("not_eligible");

    const forgedDraft = await api(p.invited, "POST", "/events", {
      body: {
        title: "Forged Draft Oneoff",
        startsAt: at(48).toISOString(),
        endsAt: at(50).toISOString(),
        capacity: 8,
        audienceKind: "series",
        audienceSeriesId: "ser_draft_res",
      },
    });
    expect(forgedDraft.status).toBe(403);
    expect(forgedDraft.json.error).toBe("not_eligible");

    // Existing one-off members audience remains protected.
    const memberOneoff = await api(p.invited, "POST", "/events", {
      body: {
        title: "Private Oneoff",
        startsAt: at(48).toISOString(),
        endsAt: at(50).toISOString(),
        capacity: 8,
        audienceKind: "members",
        eligibleMemberIds: [p.captain.id],
      },
    });
    expect(memberOneoff.status).toBe(201);
    const privateId = (memberOneoff.json.event as { id: string }).id;
    expect((await api(p.captain, "GET", `/events/${privateId}`)).status).toBe(200);
    expect((await api(p.uninvited, "GET", `/events/${privateId}`)).status).toBe(403);
  });

  it("handles series accessMode creation defaults, admin-only PATCH, clone, delete, and immediate revocation/removal", async () => {
    const p = await seedPersonas();
    await seedSeriesFixture(p);

    // POST /series with accessMode: "restricted" defaults maxGuestsDefault to 0; open defaults to 1.
    const resCreate = await api(p.admin, "POST", "/series", {
      body: {
        termId: "term_draft",
        name: "New Restricted",
        format: "Open",
        weekday: 1,
        startTime: "18:00",
        durationMin: 60,
        capacity: 12,
        passPrice: 1000,
        adhocFee: 100,
        accessMode: "restricted",
      },
    });
    expect(resCreate.status).toBe(201);
    expect(
      (resCreate.json.series as { accessMode: string; maxGuestsDefault: number }).accessMode,
    ).toBe("restricted");
    expect(
      (resCreate.json.series as { accessMode: string; maxGuestsDefault: number }).maxGuestsDefault,
    ).toBe(0);

    const openCreate = await api(p.admin, "POST", "/series", {
      body: {
        termId: "term_draft",
        name: "New Open",
        format: "Open",
        weekday: 3,
        startTime: "18:00",
        durationMin: 60,
        capacity: 12,
        passPrice: 1000,
        adhocFee: 100,
      },
    });
    expect(openCreate.status).toBe(201);
    expect(
      (openCreate.json.series as { accessMode: string; maxGuestsDefault: number }).accessMode,
    ).toBe("open");
    expect(
      (openCreate.json.series as { accessMode: string; maxGuestsDefault: number }).maxGuestsDefault,
    ).toBe(1);

    // Captain cannot PATCH accessMode (403 forbidden_field); admin can.
    const capPatch = await api(p.captain, "PATCH", "/series/ser_restricted", {
      body: { accessMode: "open" },
    });
    expect(capPatch.status).toBe(403);
    expect(capPatch.json.error).toBe("forbidden_field");

    const admPatch = await api(p.admin, "PATCH", "/series/ser_open", {
      body: { accessMode: "restricted" },
    });
    expect(admPatch.status).toBe(200);
    expect((admPatch.json.series as { accessMode: string }).accessMode).toBe("restricted");

    // Clone copies accessMode.
    const cloned = await api(p.admin, "POST", "/terms/term_active/clone", {
      body: { name: "Clone 2027", startsOn: "2027-08-01", endsOn: "2027-12-01" },
    });
    expect(cloned.status).toBe(201);
    const clonedRestricted = (
      cloned.json.series as Array<{ name: string; accessMode: string }>
    ).find((s) => s.name === "Invite Only Night");
    expect(clonedRestricted?.accessMode).toBe("restricted");

    // DELETE /series/:id deletes series_invited_member rows cleanly.
    const newResId = (resCreate.json.series as { id: string }).id;
    await t.db
      .insert(seriesInvitedMember)
      .values({ seriesId: newResId, memberId: p.invited.id, invitedBy: p.admin.id });
    expect((await api(p.admin, "DELETE", `/series/${newResId}`)).status).toBe(204);

    // Revoking invitation, removing captain, and deactivating account immediately revoke access.
    const evt = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: "ser_restricted",
        kind: "series",
        createdBy: p.admin.id,
        title: "Restricted Check",
        format: "Open",
        startsAt: at(30),
        endsAt: at(32),
        capacity: 12,
        adhocFee: 100,
        maxGuestsPerMember: 0,
        rsvpCloseAt: at(28),
        allocationMode: "tiered",
      },
    );

    expect((await api(p.invited, "GET", `/events/${evt.id}`)).status).toBe(200);
    await t.db
      .delete(seriesInvitedMember)
      .where(
        and(
          eq(seriesInvitedMember.seriesId, "ser_restricted"),
          eq(seriesInvitedMember.memberId, p.invited.id),
        ),
      );
    expect((await api(p.invited, "GET", `/events/${evt.id}`)).status).toBe(403);

    expect((await api(p.captain, "GET", `/events/${evt.id}`)).status).toBe(200);
    expect(
      (await api(p.captain, "PATCH", `/events/${evt.id}`, { body: { title: "Ok" } })).status,
    ).toBe(200);
    await t.db
      .delete(seriesCaptain)
      .where(
        and(eq(seriesCaptain.seriesId, "ser_restricted"), eq(seriesCaptain.memberId, p.captain.id)),
      );
    expect((await api(p.captain, "GET", `/events/${evt.id}`)).status).toBe(403);
    expect(
      (await api(p.captain, "PATCH", `/events/${evt.id}`, { body: { title: "No" } })).status,
    ).toBe(403);

    // Deactivated pass holder loses access immediately.
    expect((await api(p.passHolder, "GET", `/events/${evt.id}`)).status).toBe(200);
    await t.db.update(member).set({ status: "inactive" }).where(eq(member.id, p.passHolder.id));
    expect((await api(p.passHolder, "GET", `/events/${evt.id}`)).status).toBe(403);
  });

  it("allows positive claim (legacy & v2) for eligible waiters and rejects uninvited roster/add & preview on restricted series", async () => {
    const p = await seedPersonas();
    const { evtA } = await seedSeriesFixture(p);

    // Organizer roster/add and roster/add/preview reject an uninvited target with 403 not_eligible.
    const previewAdd = await api(p.captain, "POST", `/events/${evtA.id}/roster/add/preview`, {
      body: { memberId: p.uninvited.id },
    });
    expect(previewAdd.status).toBe(403);
    expect(previewAdd.json.error).toBe("not_eligible");

    const addUninvited = await api(p.captain, "POST", `/events/${evtA.id}/roster/add`, {
      body: { memberId: p.uninvited.id },
    });
    expect(addUninvited.status).toBe(403);
    expect(addUninvited.json.error).toBe("not_eligible");

    // Positive claim on restricted series (both v2 and legacy).
    const ctx = { db: t.db, clock, publishOg: og };
    const evtV2 = await createEvent(ctx, {
      seriesId: "ser_restricted",
      kind: "series",
      createdBy: p.admin.id,
      title: "Claim V2",
      format: "Mixed Doubles",
      startsAt: at(10),
      endsAt: at(12),
      location: "Court 1",
      capacity: 1,
      adhocFee: 120,
      maxGuestsPerMember: 0,
      rsvpCloseAt: at(5),
      allocationMode: "tiered",
      bookingPolicy: "v2",
    });
    const evtLegacy = await createEvent(ctx, {
      seriesId: "ser_restricted",
      kind: "series",
      createdBy: p.admin.id,
      title: "Claim Legacy",
      format: "Mixed Doubles",
      startsAt: at(14),
      endsAt: at(16),
      location: "Court 1",
      capacity: 1,
      adhocFee: 120,
      maxGuestsPerMember: 0,
      rsvpCloseAt: at(6),
      allocationMode: "tiered",
      bookingPolicy: "legacy",
    });

    // PassHolder (tier 1) confirms at close; Invited (tier 2) is waitlisted; then PassHolder late-cancels -> Invited gets offered.
    await t.db.insert(rsvp).values([
      {
        id: "rsv_claim_v2_p",
        eventId: evtV2.id,
        memberId: p.passHolder.id,
        status: "confirmed",
        tier: 1,
        requestedAt: at(-2),
        confirmedAt: at(-2),
      },
      {
        id: "rsv_claim_v2_w",
        eventId: evtV2.id,
        memberId: p.invited.id,
        status: "requested",
        tier: 2,
        requestedAt: at(-1),
      },
      {
        id: "rsv_claim_leg_p",
        eventId: evtLegacy.id,
        memberId: p.passHolder.id,
        status: "confirmed",
        tier: 1,
        requestedAt: at(-2),
        confirmedAt: at(-2),
      },
      {
        id: "rsv_claim_leg_w",
        eventId: evtLegacy.id,
        memberId: p.invited.id,
        status: "requested",
        tier: 2,
        requestedAt: at(-1),
      },
    ]);

    clock.set(at(7));
    expect(await closeEvent(t.db, clock, evtV2.id)).toBe(true);
    expect(await closeEvent(t.db, clock, evtLegacy.id)).toBe(true);

    // Late-cancel PassHolder on v2 -> Invited receives offerId.
    expect(
      (
        await api(p.passHolder, "POST", `/events/${evtV2.id}/rsvp/late-cancel`, {
          v2: true,
          body: { action: "late_cancel" },
        })
      ).status,
    ).toBe(200);
    const [offeredV2] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, evtV2.id), eq(rsvp.memberId, p.invited.id)));
    expect(offeredV2?.status).toBe("offered");
    expect(offeredV2?.offerId).toMatch(/^off_/);

    const claimV2 = await api(p.invited, "POST", `/events/${evtV2.id}/claim`, {
      v2: true,
      body: { offerId: offeredV2!.offerId, expectedFeeSek: 120 },
    });
    expect(claimV2.status).toBe(200);
    expect((claimV2.json.rsvp as { status: string }).status).toBe("confirmed");

    // Late-cancel PassHolder on legacy (past cutoff) -> Invited receives offer; claim succeeds.
    clock.set(at(12));
    expect(
      (await api(p.passHolder, "POST", `/events/${evtLegacy.id}/rsvp/late-cancel`, { body: {} }))
        .status,
    ).toBe(200);
    const [offeredLeg] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, evtLegacy.id), eq(rsvp.memberId, p.invited.id)));
    expect(offeredLeg?.status).toBe("offered");

    const claimLeg = await api(p.invited, "POST", `/events/${evtLegacy.id}/claim`, { body: {} });
    expect(claimLeg.status).toBe(200);
    expect((claimLeg.json.rsvp as { status: string }).status).toBe("confirmed");
  });

  it("keeps public /e/:slug and /s/:slug OG previews free of private names and drafts inaccessible", async () => {
    const p = await seedPersonas();
    const { evtA, evtDraft } = await seedSeriesFixture(p);

    const shareApp = createShareServeApp();
    const pubEventRes = await shareApp.request(
      `https://club.example/e/${evtA.shareSlug}`,
      undefined,
      testEnv,
    );
    expect(pubEventRes.status).toBe(200);
    const pubEventHtml = await pubEventRes.text();
    expect(pubEventHtml).toContain("Restricted Date A");
    expect(pubEventHtml).not.toContain("Uninvited Uma");
    expect(pubEventHtml).not.toContain("EventOnly Eve");
    expect(pubEventHtml).not.toContain("Invited Iris");

    const pubSeriesRes = await shareApp.request(
      "https://club.example/s/slug-restricted",
      undefined,
      testEnv,
    );
    expect(pubSeriesRes.status).toBe(200);
    const pubSeriesHtml = await pubSeriesRes.text();
    expect(pubSeriesHtml).toContain("Restricted Date A");
    expect(pubSeriesHtml).not.toContain("EventOnly Eve");

    // Draft term event & series return 404 (no draft leak).
    expect(
      (await shareApp.request(`https://club.example/e/${evtDraft.shareSlug}`, undefined, testEnv))
        .status,
    ).toBe(404);
    expect(
      (await shareApp.request("https://club.example/s/slug-draft-res", undefined, testEnv)).status,
    ).toBe(404);
  });

  it("declineRsvp, organizerRemoveMember, and cancelEvent revoke singleEventAccess on event-only participants", async () => {
    const p = await seedPersonas();
    await seedSeriesFixture(p);
    const prepaid = createPrepaidPort(t.db);
    const ctx = { db: t.db, clock, publishOg: og };

    const makeResEvent = (title: string, startsOffset = 20, closeOffset = 10) =>
      createEvent(ctx, {
        seriesId: "ser_restricted",
        kind: "series",
        createdBy: p.admin.id,
        title,
        format: "Mixed Doubles",
        startsAt: at(startsOffset),
        endsAt: at(startsOffset + 2),
        location: "Court 1",
        capacity: 6,
        adhocFee: 0,
        maxGuestsPerMember: 0,
        rsvpCloseAt: at(closeOffset),
        allocationMode: "instant",
        bookingPolicy: "legacy",
      });

    const adminActor = {
      id: p.admin.id,
      role: "admin" as const,
      status: "active" as const,
      seriesIds: [],
    };

    // 1. declineRsvp revokes singleEventAccess.
    const evDecline = await makeResEvent("Single Event Decline");
    const add1 = await organizerAddMember(t.db, clock, prepaid, {
      eventId: evDecline.id,
      actor: adminActor,
      memberId: p.uninvited.id,
      singleEventAccess: true,
    });
    expect(add1.ok).toBe(true);
    expect((await api(p.uninvited, "GET", `/events/${evDecline.id}`)).status).toBe(200);
    expect(
      await declineRsvp(t.db, clock, { eventId: evDecline.id, memberId: p.uninvited.id }),
    ).toMatchObject({ ok: true, rsvp: { status: "declined" } });
    expect((await api(p.uninvited, "GET", `/events/${evDecline.id}`)).status).toBe(403);

    // 2. organizerRemoveMember (pre-close and post-close) revokes singleEventAccess.
    const evRemovePre = await makeResEvent("Single Event Remove Pre");
    await organizerAddMember(t.db, clock, prepaid, {
      eventId: evRemovePre.id,
      actor: adminActor,
      memberId: p.uninvited.id,
      singleEventAccess: true,
    });
    expect((await api(p.uninvited, "GET", `/events/${evRemovePre.id}`)).status).toBe(200);
    const remPre = await organizerRemoveMember(t.db, clock, {
      eventId: evRemovePre.id,
      actor: adminActor,
      memberId: p.uninvited.id,
    });
    expect(remPre.ok).toBe(true);
    expect((await api(p.uninvited, "GET", `/events/${evRemovePre.id}`)).status).toBe(403);

    const evRemovePost = await makeResEvent("Single Event Remove Post", 20, -1);
    await closeEvent(t.db, clock, evRemovePost.id);
    await organizerAddMember(t.db, clock, prepaid, {
      eventId: evRemovePost.id,
      actor: adminActor,
      memberId: p.uninvited.id,
      singleEventAccess: true,
    });
    expect((await api(p.uninvited, "GET", `/events/${evRemovePost.id}`)).status).toBe(200);
    const remPost = await organizerRemoveMember(t.db, clock, {
      eventId: evRemovePost.id,
      actor: adminActor,
      memberId: p.uninvited.id,
    });
    expect(remPost.ok).toBe(true);
    expect((await api(p.uninvited, "GET", `/events/${evRemovePost.id}`)).status).toBe(403);

    // 3. cancelEvent revokes singleEventAccess.
    const evCancel = await makeResEvent("Single Event Cancel");
    await organizerAddMember(t.db, clock, prepaid, {
      eventId: evCancel.id,
      actor: adminActor,
      memberId: p.uninvited.id,
      singleEventAccess: true,
    });
    expect((await api(p.uninvited, "GET", `/events/${evCancel.id}`)).status).toBe(200);
    const cancelRes = await cancelEvent(t.db, clock, {
      eventId: evCancel.id,
      actor: adminActor,
      publishOg: og,
    });
    expect(cancelRes.ok).toBe(true);
    expect((await api(p.uninvited, "GET", `/events/${evCancel.id}`)).status).toBe(403);
  });
});
