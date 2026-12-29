import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clubSettings,
  event,
  guest,
  idempotencyRecord,
  ledgerEntry,
  notification,
  rsvp,
  series,
  seriesCaptain,
  term,
} from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import { requestIdMiddleware } from "../ops/logging";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import capacityRoutes from "./capacity";
import { closeEvent } from "./close";
import { configureRsvpDeps } from "./deps";
import rsvpRoutes from "./routes";

const NOW = "2027-04-01T12:00:00Z";
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(new Date(NOW).getTime() + hours * HOUR);
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

describe("event capacity changes (S4.4b)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", rsvpRoutes)
      .route("/", capacityRoutes);

  const send = async (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string } = {},
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (method !== "GET") {
      headers["Idempotency-Key"] = opts.key ?? `k${String(++keySeq)}`;
    }
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return app().request(path, init, testEnv);
  };

  async function seedSeries() {
    await t.db
      .insert(term)
      .values({
        id: "term_1",
        name: "Spring 2027",
        startsOn: "2027-01-01",
        endsOn: "2027-06-30",
        status: "active",
      })
      .onConflictDoNothing();
    await t.db
      .insert(series)
      .values({
        id: "ser_1",
        termId: "term_1",
        name: "Thursday Mixed",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        location: "Hall X",
        capacity: 16,
        passPrice: 1000,
        adhocFee: 120,
        maxGuestsDefault: 2,
        rsvpCloseOffsetMin: 1440,
        shareSlug: "ser-1",
        passCap: 12,
      })
      .onConflictDoNothing();
  }

  async function addEvent(over: Partial<Parameters<typeof createEvent>[1]> = {}) {
    await seedSeries();
    const admin = await makeMember(t.db, { role: "admin" });
    return {
      admin,
      event: await createEvent(
        { db: t.db, clock, publishOg: new FakePublishOg() },
        {
          seriesId: "ser_1",
          kind: "series",
          createdBy: admin.id,
          title: "Thursday Mixed",
          format: "Mixed Doubles",
          startsAt: at(48),
          endsAt: at(50),
          location: "Hall X",
          capacity: 4,
          adhocFee: 120,
          maxGuestsPerMember: 2,
          rsvpCloseAt: at(24),
          allocationMode: "tiered",
          ...over,
        },
      ),
    };
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(new Date(NOW));
    prepaid = new FakePrepaid();
    keySeq = 0;
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", autoPromoteCutoffMin: 180 })
      .onConflictDoNothing();
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureRsvpDeps({ prepaid: () => prepaid });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureRsvpDeps({});
    configureEventsDeps({});
    await t.close();
  });

  it("lowering capacity below confirmed tier-1 is blocked without an override", async () => {
    const { admin, event: e } = await addEvent({ capacity: 4 });
    const p1 = await makeMember(t.db);
    const p2 = await makeMember(t.db);
    const p3 = await makeMember(t.db);
    prepaid.markPrepaid(p1.id, e.id);
    prepaid.markPrepaid(p2.id, e.id);
    prepaid.markPrepaid(p3.id, e.id);

    await send("PUT", `/events/${e.id}/rsvp`, p1.clerkUserId, { body: { guests: [] } });
    clock.advance(1000);
    await send("PUT", `/events/${e.id}/rsvp`, p2.clerkUserId, { body: { guests: [] } });
    clock.advance(1000);
    await send("PUT", `/events/${e.id}/rsvp`, p3.clerkUserId, { body: { guests: [] } });

    const res = await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 2 },
    });
    expect(res.status).toBe(409);
    const body = await res.json<{ error: string }>();
    expect(body.error).toBe("capacity_below_confirmed");

    const [unchanged] = await t.db.select().from(event).where(eq(event.id, e.id));
    expect(unchanged?.capacity).toBe(4);
  });

  it("the override waitlists the latest prepaid members and notifies them", async () => {
    const { admin, event: e } = await addEvent({ capacity: 4 });
    const p1 = await makeMember(t.db);
    const p2 = await makeMember(t.db);
    const p3 = await makeMember(t.db);
    prepaid.markPrepaid(p1.id, e.id);
    prepaid.markPrepaid(p2.id, e.id);
    prepaid.markPrepaid(p3.id, e.id);

    await send("PUT", `/events/${e.id}/rsvp`, p1.clerkUserId, { body: { guests: [] } });
    clock.advance(1000);
    await send("PUT", `/events/${e.id}/rsvp`, p2.clerkUserId, { body: { guests: [] } });
    clock.advance(1000);
    await send("PUT", `/events/${e.id}/rsvp`, p3.clerkUserId, { body: { guests: [] } });

    // Non-admin captain cannot override.
    const captain = await makeMember(t.db);
    await t.db.insert(seriesCaptain).values({ seriesId: "ser_1", memberId: captain.id });
    const forbiddenRes = await send("PATCH", `/events/${e.id}/capacity`, captain.clerkUserId, {
      body: { capacity: 1, override: true },
    });
    expect(forbiddenRes.status).toBe(403);

    // Admin overrides down to 1: p2 and p3 (the latest prepaid members) are waitlisted.
    const res = await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 1, override: true },
    });
    expect(res.status).toBe(200);

    const rows = await t.db.select().from(rsvp).where(eq(rsvp.eventId, e.id));
    const byMember = new Map(rows.map((r) => [r.memberId, r]));
    expect(byMember.get(p1.id)?.status).toBe("confirmed");
    expect(byMember.get(p2.id)?.status).toBe("waitlisted");
    expect(byMember.get(p3.id)?.status).toBe("waitlisted");

    const p2Notes = await t.db.select().from(notification).where(eq(notification.memberId, p2.id));
    const p3Notes = await t.db.select().from(notification).where(eq(notification.memberId, p3.id));
    expect(p2Notes.length).toBeGreaterThanOrEqual(1);
    expect(p3Notes.length).toBeGreaterThanOrEqual(1);
  });

  it("raising capacity promotes from the waitlist", async () => {
    const { admin, event: e } = await addEvent({ capacity: 1 });
    const m1 = await makeMember(t.db);
    const m2 = await makeMember(t.db);

    await send("PUT", `/events/${e.id}/rsvp`, m1.clerkUserId, { body: { guests: [] } });
    clock.advance(1000);
    await send("PUT", `/events/${e.id}/rsvp`, m2.clerkUserId, { body: { guests: [] } });

    // Close: m1 confirmed, m2 waitlisted.
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);

    // Raise capacity from 1 to 2 before cutoff -> m2 is promoted, charged, and notified.
    clock.set(at(30));
    const res = await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 2 },
    });
    expect(res.status).toBe(200);

    const rows = await t.db.select().from(rsvp).where(eq(rsvp.eventId, e.id));
    const m2Row = rows.find((r) => r.memberId === m2.id);
    expect(m2Row?.status).toBe("confirmed");

    const m2Entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, m2.id));
    expect(m2Entries.reduce((s, x) => s + x.amountSek, 0)).toBe(120);

    const m2Notes = await t.db.select().from(notification).where(eq(notification.memberId, m2.id));
    expect(m2Notes.some((n) => n.title === "You're in")).toBe(true);
  });

  it("lowering capacity to confirmedCount resets offered RSVPs and guests back to waitlisted", async () => {
    const { admin, event: e } = await addEvent({ capacity: 3 });
    const m1 = await makeMember(t.db);
    const m2 = await makeMember(t.db);

    await send("PUT", `/events/${e.id}/rsvp`, m1.clerkUserId, { body: { guests: [] } });
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);

    // Seed an offered RSVP and an offered guest on m1.
    await t.db.insert(rsvp).values({
      id: "rsv_offered_1",
      eventId: e.id,
      memberId: m2.id,
      status: "offered",
      tier: 2,
      requestedAt: at(26),
    });
    const [m1Rsvp] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, m1.id));
    await t.db.insert(guest).values({
      id: "gst_offered_1",
      rsvpId: m1Rsvp!.id,
      eventId: e.id,
      hostMemberId: m1.id,
      name: "Offered Guest",
      status: "offered",
      tier: 3,
      requestedAt: at(26),
    });

    // Lower capacity from 3 to 1 (equal to confirmedCount = 1).
    const res = await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 1 },
    });
    expect(res.status).toBe(200);

    const [m2Row] = await t.db.select().from(rsvp).where(eq(rsvp.id, "rsv_offered_1"));
    const [gRow] = await t.db.select().from(guest).where(eq(guest.id, "gst_offered_1"));
    expect(m2Row?.status).toBe("waitlisted");
    expect(gRow?.status).toBe("waitlisted");
  });

  it("reducing capacity after late-cancel and later raising it does not falsely refill prior late-cancel", async () => {
    const { admin, event: e } = await addEvent({ capacity: 3 });
    const m1 = await makeMember(t.db);
    const m2 = await makeMember(t.db);
    const m3 = await makeMember(t.db);

    await send("PUT", `/events/${e.id}/rsvp`, m1.clerkUserId, { body: { guests: [] } });
    clock.advance(1000);
    await send("PUT", `/events/${e.id}/rsvp`, m2.clerkUserId, { body: { guests: [] } });
    clock.advance(1000);
    await send("PUT", `/events/${e.id}/rsvp`, m3.clerkUserId, { body: { guests: [] } });

    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);

    // m1 late-cancels (no waitlist -> charge stands, 120 kr).
    clock.set(at(46)); // past the 24h material-change free window: a true late cancel
    await t.db
      .update(rsvp)
      .set({ status: "late_cancelled", cancelledAt: at(26) })
      .where(eq(rsvp.memberId, m1.id));

    // Admin lowers capacity from 3 -> 1 (bumping m3 to waitlist), then raises 1 -> 2 (re-promoting m3).
    clock.set(at(27));
    expect(
      (
        await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
          body: { capacity: 1, override: true },
        })
      ).status,
    ).toBe(200);

    clock.set(at(47));
    expect(
      (
        await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
          body: { capacity: 2 },
        })
      ).status,
    ).toBe(200);

    // m1's prior late-cancel must NOT be refilled/reversed by re-promoting bumped m3 into net capacity 2 (< 3).
    const [m1Row] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, m1.id));
    expect(m1Row?.refilled).toBe(false);
    const m1Entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, m1.id));
    expect(m1Entries.reduce((s, x) => s + x.amountSek, 0)).toBe(120);
  });

  it("a raise ABOVE the cancel-time capacity refills the late-canceller when the seat is taken (#197 full-event rule)", async () => {
    // Extra-court scenario, constructed at the model level (like the S4.4b test above):
    // capacity 2, m1+m2 confirmed (charged at close), w1-w3 waitlisted; m1 late-cancels
    // (stamp cancelledAtCapacity=2, charge stands); the admin adds two courts (2 -> 4)
    // BEFORE the auto-promote cutoff: w1-w3 are promoted, the event is FULL, demand
    // exceeded supply -> m1's seat was re-sold and their charge is reversed.
    const { admin, event: e } = await addEvent({ capacity: 2 });
    const m1 = await makeMember(t.db);
    const m2 = await makeMember(t.db);
    const w1 = await makeMember(t.db);
    const w2 = await makeMember(t.db);
    const w3 = await makeMember(t.db);

    for (const m of [m1, m2, w1, w2, w3]) {
      await send("PUT", `/events/${e.id}/rsvp`, m.clerkUserId, { body: { guests: [] } });
      clock.advance(1000);
    }

    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);

    // m1 late-cancels (S4.4b style: direct state, with the #197 stamp).
    clock.set(at(26));
    await t.db
      .update(rsvp)
      .set({ status: "late_cancelled", cancelledAt: at(26), cancelledAtCapacity: 2 })
      .where(eq(rsvp.memberId, m1.id));
    const m1Before = (
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, m1.id))
    ).reduce((s, x) => s + x.amountSek, 0);
    expect(m1Before).toBe(120); // charged at close, not yet refunded

    // Raise 2 -> 4 before the cutoff (at(45)): auto-phase promotes w1-w3, event full.
    clock.set(at(30));
    const raise = await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 4 },
    });
    expect(raise.status).toBe(200);

    const [m1Row] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, m1.id));
    expect(m1Row?.refilled).toBe(true);
    const m1After = (
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, m1.id))
    ).reduce((s, x) => s + x.amountSek, 0);
    expect(m1After).toBe(0);
    for (const m of [w1, w2, w3]) {
      const [row] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, m.id));
      expect(row?.status).toBe("confirmed");
    }
  });

  it("a raise above the stamp but with seats left over does NOT refund (#197 empty-seat rule)", async () => {
    // Same raise, but demand does not exceed supply: one waitlisted member and a
    // 2 -> 4 raise leaves a seat empty, so the canceller's seat was not taken.
    const { admin, event: e } = await addEvent({ capacity: 2 });
    const m1 = await makeMember(t.db);
    const m2 = await makeMember(t.db);
    const w1 = await makeMember(t.db);

    for (const m of [m1, m2, w1]) {
      await send("PUT", `/events/${e.id}/rsvp`, m.clerkUserId, { body: { guests: [] } });
      clock.advance(1000);
    }

    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);

    clock.set(at(26));
    await t.db
      .update(rsvp)
      .set({ status: "late_cancelled", cancelledAt: at(26), cancelledAtCapacity: 2 })
      .where(eq(rsvp.memberId, m1.id));

    // Raise 2 -> 4: only w1 is promoted; one seat remains empty.
    clock.set(at(30));
    const raise = await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 4 },
    });
    expect(raise.status).toBe(200);

    const [m1Row] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, m1.id));
    expect(m1Row?.refilled).toBe(false);
    const m1After = (
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, m1.id))
    ).reduce((s, x) => s + x.amountSek, 0);
    expect(m1After).toBe(120); // the fee stands: the seat was never taken
  });

  it("raising capacity on a closed total-mode club one-off charges promoted members settledShareSek (never adhocFee)", async () => {
    const { admin, event: e } = await addEvent({
      seriesId: null,
      kind: "admin_oneoff",
      title: "Friday Court Split",
      capacity: 2,
      adhocFee: 200,
      adhocFeeMode: "total",
    });
    const m1 = await makeMember(t.db);
    const m2 = await makeMember(t.db);
    const w1 = await makeMember(t.db);

    for (const m of [m1, m2, w1]) {
      await send("PUT", `/events/${e.id}/rsvp`, m.clerkUserId, { body: { guests: [] } });
      clock.advance(1000);
    }

    // Close: m1 and m2 confirmed -> settledShareSek = ceil(200 / 2) = 100 kr; w1 waitlisted.
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);

    // Raise capacity from 2 -> 3 before cutoff: w1 is promoted and charged settledShareSek (100 kr), NOT 200 kr.
    clock.set(at(30));
    const res = await send("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 3 },
    });
    expect(res.status).toBe(200);

    const [w1Row] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, w1.id));
    expect(w1Row?.status).toBe("confirmed");

    const w1Entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, w1.id));
    expect(w1Entries.map((x) => x.amountSek)).toEqual([100]);
  });

  it("v2 capacity preview & approval: enforces X-Booking-Contract, rejects stale expected, and keeps independent offers on partial cut", async () => {
    const { admin, event: e } = await addEvent({ capacity: 3, bookingPolicy: "v2" });
    const p1 = await makeMember(t.db, { displayName: "Player One" });
    const w1 = await makeMember(t.db, { displayName: "Waiter One" });
    const w2 = await makeMember(t.db, { displayName: "Waiter Two" });

    const sendV2 = (
      method: "PUT" | "POST" | "PATCH",
      path: string,
      clerkUserId: string,
      body: unknown,
      contract: string | null = "2",
    ) => {
      const headers: Record<string, string> = {
        [TEST_IDENTITY_HEADER]: clerkUserId,
        "Content-Type": "application/json",
      };
      if (contract !== null) headers["X-Booking-Contract"] = contract;
      if (method !== "POST" || !path.endsWith("/preview")) {
        headers["Idempotency-Key"] = `cv2-${String(++keySeq)}`;
      }
      return app().request(path, { method, headers, body: JSON.stringify(body) }, testEnv);
    };

    const p1Put = await sendV2("PUT", `/events/${e.id}/rsvp`, p1.clerkUserId, { guests: [] });
    expect(p1Put.status).toBe(200);
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);

    clock.set(at(26));

    // Waiters are already offered (1/3 confirmed, 2 free spots).
    await t.db.insert(rsvp).values([
      {
        id: "rsv_v2_w1",
        eventId: e.id,
        memberId: w1.id,
        status: "offered",
        tier: 2,
        offerId: "off_w1",
        requestedAt: at(26),
      },
      {
        id: "rsv_v2_w2",
        eventId: e.id,
        memberId: w2.id,
        status: "offered",
        tier: 2,
        offerId: "off_w2",
        requestedAt: at(26),
      },
    ]);

    // Stale PWA contract guard -> 409 refresh_required.
    const noContract = await sendV2(
      "PATCH",
      `/events/${e.id}/capacity`,
      admin.clerkUserId,
      { capacity: 2 },
      null,
    );
    expect(noContract.status).toBe(409);
    expect(await noContract.json()).toEqual({ error: "refresh_required", minBookingContract: "2" });

    // Missing expected -> 400 invalid_body.
    const missingExp = await sendV2("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      capacity: 2,
    });
    expect(missingExp.status).toBe(400);

    // Partial cut 3 -> 2 (1/2 confirmed, 1 free spot left): independent waiting offers STAY offered!
    const prevRes = await sendV2("POST", `/events/${e.id}/capacity/preview`, admin.clerkUserId, {
      capacity: 2,
    });
    expect(prevRes.status).toBe(200);
    const { preview } = await prevRes.json<{
      preview: {
        currentCapacity: number;
        finalCapacity: number;
        bumpedSeatCount: number;
        withdrawnOfferCount: number;
        freeSpotsAfter: number;
        expected: {
          currentCapacity: number;
          finalCapacity: number;
          bumpedSeatCount: number;
          bumpedSeatIds: string[];
          reversedSek: number;
          reviewNeededCount: number;
          withdrawnOfferCount: number;
        };
      };
    }>();
    expect(preview).toMatchObject({
      currentCapacity: 3,
      finalCapacity: 2,
      bumpedSeatCount: 0,
      withdrawnOfferCount: 0,
      freeSpotsAfter: 1,
    });

    // Stale expected rejected with fresh preview.
    const stale = await sendV2("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      capacity: 2,
      expected: { ...preview.expected, withdrawnOfferCount: 2 },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: "stale_action",
      reason: "consequence_changed",
      preview: { withdrawnOfferCount: 0 },
    });

    // Exact expected succeeds and keeps both offers active.
    const ok = await sendV2("PATCH", `/events/${e.id}/capacity`, admin.clerkUserId, {
      capacity: 2,
      expected: preview.expected,
    });
    expect(ok.status).toBe(200);
    expect((await t.db.select().from(rsvp).where(eq(rsvp.id, "rsv_v2_w1")))[0]?.status).toBe(
      "offered",
    );
    expect((await t.db.select().from(rsvp).where(eq(rsvp.id, "rsv_v2_w2")))[0]?.status).toBe(
      "offered",
    );
  });

  it("v2 capacity bump moves a confirmed guest to waitlist (leaving host confirmed & charged) and replays from booking_action after endsAt and stuck claim", async () => {
    const { admin, event: e } = await addEvent({ capacity: 2, bookingPolicy: "v2" });
    const host = await makeMember(t.db, { displayName: "Host Player" });
    const sendV2 = (
      method: "PUT" | "POST" | "PATCH",
      path: string,
      clerkUserId: string,
      body: unknown,
      key?: string,
    ) => {
      const headers: Record<string, string> = {
        [TEST_IDENTITY_HEADER]: clerkUserId,
        "Content-Type": "application/json",
        "X-Booking-Contract": "2",
      };
      if (method !== "POST" || !path.endsWith("/preview")) {
        headers["Idempotency-Key"] = key ?? `cv2g-${String(++keySeq)}`;
      }
      return app().request(path, { method, headers, body: JSON.stringify(body) }, testEnv);
    };

    const put = await sendV2("PUT", `/events/${e.id}/rsvp`, host.clerkUserId, {
      guests: ["BumpedGuest"],
    });
    expect(put.status).toBe(200);
    const guestId = (await put.json<{ rsvp: { guests: Array<{ id: string }> } }>()).rsvp.guests[0]!
      .id;

    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);

    clock.set(at(26));
    const prevRes = await sendV2("POST", `/events/${e.id}/capacity/preview`, admin.clerkUserId, {
      capacity: 1,
    });
    expect(prevRes.status).toBe(200);
    const { preview } = await prevRes.json<{
      preview: {
        bumpedSeats: Array<{ seatId: string; kind: string; displayName: string }>;
        reversedSek: number;
        expected: {
          currentCapacity: number;
          finalCapacity: number;
          bumpedSeatCount: number;
          bumpedSeatIds: string[];
          reversedSek: number;
          reviewNeededCount: number;
          withdrawnOfferCount: number;
        };
      };
    }>();
    expect(preview.bumpedSeats).toEqual([
      {
        seatId: guestId,
        kind: "guest",
        memberId: host.id,
        displayName: "BumpedGuest (guest of Host Player)",
      },
    ]);
    expect(preview.reversedSek).toBe(120);
    expect(preview.expected.bumpedSeatIds).toEqual([guestId]);

    const capBody = { capacity: 1, override: true, expected: preview.expected };
    const ok = await sendV2(
      "PATCH",
      `/events/${e.id}/capacity`,
      admin.clerkUserId,
      capBody,
      "dur-cap-1",
    );
    expect(ok.status).toBe(200);

    // Host stays confirmed & charged 120 kr; guest is waitlisted & reversed.
    const [hostRow] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, host.id));
    const [guestRow] = await t.db.select().from(guest).where(eq(guest.id, guestId));
    expect(hostRow?.status).toBe("confirmed");
    expect(guestRow?.status).toBe("waitlisted");
    const hostEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, host.id));
    expect(hostEntries.reduce((s, r) => s + r.amountSek, 0)).toBe(120);

    // Replay after endsAt with deleted idempotency_record recovers 200.
    clock.set(at(60));
    await t.db.delete(idempotencyRecord);
    const replayAfterEnd = await sendV2(
      "PATCH",
      `/events/${e.id}/capacity`,
      admin.clerkUserId,
      capBody,
      "dur-cap-1",
    );
    expect(replayAfterEnd.status).toBe(200);
    expect(replayAfterEnd.headers.get("Idempotent-Replayed")).toBe("true");

    // Simulate stuck responseBody=null idempotency claim -> recovers committed booking_action.
    const { sha256 } = await import("../core/idempotency");
    const hash = await sha256(`PATCH\n/events/${e.id}/capacity\n${JSON.stringify(capBody)}`);
    await t.db.insert(idempotencyRecord).values({
      key: "dur-cap-1",
      actorId: admin.id,
      route: "PATCH /api/v1/events/:id/capacity",
      requestHash: hash,
      responseBody: null,
      responseStatus: null,
      createdAt: clock.now(),
    });
    const recovered = await sendV2(
      "PATCH",
      `/events/${e.id}/capacity`,
      admin.clerkUserId,
      capBody,
      "dur-cap-1",
    );
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("Idempotent-Replayed")).toBe("true");
  });

  it("returns 403 before 409 refresh_required for unauthorized callers omitting X-Booking-Contract on v2 capacity routes", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const outsider = await makeMember(t.db);
    const [e] = await t.db
      .insert(event)
      .values({
        id: "evt_cap_auth",
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Cap Auth Check",
        format: "Mixed Doubles",
        startsAt: at(48),
        endsAt: at(49.5),
        rsvpCloseAt: at(24),
        capacity: 8,
        adhocFee: 85,
        maxGuestsPerMember: 1,
        allocationMode: "tiered",
        bookingPolicy: "v2",
        status: "closed",
        shareSlug: "cap-auth-check",
        closedProcessedAt: at(24),
      })
      .returning();

    const previewRes = await app().request(
      `/events/${e!.id}/capacity/preview`,
      {
        method: "POST",
        headers: {
          [TEST_IDENTITY_HEADER]: outsider.clerkUserId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ capacity: 10 }),
      },
      testEnv,
    );
    expect(previewRes.status).toBe(403);

    const patchRes = await app().request(
      `/events/${e!.id}/capacity`,
      {
        method: "PATCH",
        headers: {
          [TEST_IDENTITY_HEADER]: outsider.clerkUserId,
          "Content-Type": "application/json",
          "Idempotency-Key": "cap-unauth-1",
        },
        body: JSON.stringify({ capacity: 10 }),
      },
      testEnv,
    );
    expect(patchRes.status).toBe(403);
  });
});
