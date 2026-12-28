import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { auditLog, event, series, term } from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import eventsRoutes from "../events/routes";
import { requestIdMiddleware } from "../ops/logging";
import termsRoutes from "../terms/routes";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember, protectedLegacyEvent } from "../test-support/factories";
import { FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";

const NOW = "2027-03-10T12:00:00Z";
const STARTS = "2027-03-20T18:00:00.000Z";
const ENDS = "2027-03-20T19:30:00.000Z";
const CLOSE = "2027-03-19T18:00:00.000Z";

const envFor = (bookingV2: "on" | "off") =>
  ({ ENV: "test", FLAG_BOOKING_V2: bookingV2 }) as unknown as Cloudflare.Env;

describe("Gate A booking_v2 flag wiring and rollout routes (A01)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/api/v1", eventsRoutes)
      .route("/api/v1", termsRoutes);

  const send = (
    method: "GET" | "POST",
    path: string,
    clerkUserId: string,
    bookingV2: "on" | "off",
    body?: unknown,
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (method === "POST") {
      headers["Idempotency-Key"] = `gate-a-${String(++keySeq)}`;
      headers["Content-Type"] = "application/json";
    }
    return app().request(
      `/api/v1${path}`,
      {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      envFor(bookingV2),
    );
  };

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    await t.close();
  });

  it("POST /events applies FLAG_BOOKING_V2 only to paid club events", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const member = await makeMember(t.db, { role: "member" });

    const baseClub = {
      title: "Club Session",
      format: "Mixed Doubles",
      startsAt: STARTS,
      endsAt: ENDS,
      rsvpCloseAt: CLOSE,
      capacity: 12,
      eventScope: "club",
    };

    const policyOf = async (id: string) => {
      const [row] = await t.db.select().from(event).where(eq(event.id, id));
      return row?.bookingPolicy;
    };

    const offRes = await send("POST", "/events", admin.clerkUserId, "off", {
      ...baseClub,
      adhocFee: 85,
    });
    expect(offRes.status).toBe(201);
    const offBody = await offRes.json<{ event: { id: string } }>();
    expect(await policyOf(offBody.event.id)).toBe("legacy");

    const onPaidRes = await send("POST", "/events", admin.clerkUserId, "on", {
      ...baseClub,
      adhocFee: 85,
    });
    expect(onPaidRes.status).toBe(201);
    const onPaidBody = await onPaidRes.json<{ event: { id: string } }>();
    expect(await policyOf(onPaidBody.event.id)).toBe("v2");

    const onFreeRes = await send("POST", "/events", admin.clerkUserId, "on", {
      ...baseClub,
      adhocFee: 0,
    });
    expect(onFreeRes.status).toBe(201);
    const onFreeBody = await onFreeRes.json<{ event: { id: string } }>();
    expect(await policyOf(onFreeBody.event.id)).toBe("legacy");

    const onMemberRes = await send("POST", "/events", member.clerkUserId, "on", {
      title: "Member Game",
      format: "Open",
      startsAt: STARTS,
      endsAt: ENDS,
      rsvpCloseAt: CLOSE,
      capacity: 8,
      eventScope: "member",
      adhocFee: 85,
    });
    expect(onMemberRes.status).toBe(201);
    const onMemberBody = await onMemberRes.json<{ event: { id: string } }>();
    expect(await policyOf(onMemberBody.event.id)).toBe("legacy");

    // Rollback check: flipping flag back off creates legacy while existing v2 stays v2.
    const rollbackRes = await send("POST", "/events", admin.clerkUserId, "off", {
      ...baseClub,
      adhocFee: 85,
    });
    expect(rollbackRes.status).toBe(201);
    const rollbackBody = await rollbackRes.json<{ event: { id: string } }>();
    expect(await policyOf(rollbackBody.event.id)).toBe("legacy");
    expect(await policyOf(onPaidBody.event.id)).toBe("v2");
  });

  it("POST /series/:id/generate-events applies FLAG_BOOKING_V2 only to paid series", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    await t.db.insert(term).values({
      id: "trm_ga",
      name: "Spring 2027",
      startsOn: "2027-03-11",
      endsOn: "2027-03-20",
      status: "active",
    });
    await t.db.insert(series).values([
      {
        id: "ser_paid_off",
        termId: "trm_ga",
        name: "Paid Off",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "18:00",
        durationMin: 90,
        capacity: 12,
        passPrice: 500,
        adhocFee: 85,
        maxGuestsDefault: 1,
        shareSlug: "paid-off",
        passCap: 6,
      },
      {
        id: "ser_paid_on",
        termId: "trm_ga",
        name: "Paid On",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "19:30",
        durationMin: 90,
        capacity: 12,
        passPrice: 500,
        adhocFee: 85,
        maxGuestsDefault: 1,
        shareSlug: "paid-on",
        passCap: 6,
      },
      {
        id: "ser_free_on",
        termId: "trm_ga",
        name: "Free On",
        format: "Open",
        weekday: 4,
        startTime: "21:00",
        durationMin: 60,
        capacity: 12,
        passPrice: 0,
        adhocFee: 0,
        maxGuestsDefault: 1,
        shareSlug: "free-on",
        passCap: 6,
      },
    ]);

    const offRes = await send(
      "POST",
      "/series/ser_paid_off/generate-events",
      admin.clerkUserId,
      "off",
    );
    expect(offRes.status).toBe(200);
    const offBody = await offRes.json<{ events: Array<{ bookingPolicy: string }> }>();
    expect(offBody.events.length).toBeGreaterThan(0);
    expect(offBody.events.every((e) => e.bookingPolicy === "legacy")).toBe(true);

    const onPaidRes = await send(
      "POST",
      "/series/ser_paid_on/generate-events",
      admin.clerkUserId,
      "on",
    );
    expect(onPaidRes.status).toBe(200);
    const onPaidBody = await onPaidRes.json<{ events: Array<{ bookingPolicy: string }> }>();
    expect(onPaidBody.events.length).toBeGreaterThan(0);
    expect(onPaidBody.events.every((e) => e.bookingPolicy === "v2")).toBe(true);

    const onFreeRes = await send(
      "POST",
      "/series/ser_free_on/generate-events",
      admin.clerkUserId,
      "on",
    );
    expect(onFreeRes.status).toBe(200);
    const onFreeBody = await onFreeRes.json<{ events: Array<{ bookingPolicy: string }> }>();
    expect(onFreeBody.events.length).toBeGreaterThan(0);
    expect(onFreeBody.events.every((e) => e.bookingPolicy === "legacy")).toBe(true);
  });

  it("exposes admin-only booking-policy inventory and activate-v2 endpoints guarded by FLAG_BOOKING_V2", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const member = await makeMember(t.db, { role: "member" });

    // Protected legacy event (has RSVP commitment).
    const { event: protEv } = await protectedLegacyEvent(t.db, {
      createdBy: admin.id,
      memberId: member.id,
    });
    // Eligible legacy event (zero RSVPs, zero ledger entries).
    const [eligEv] = await t.db
      .insert(event)
      .values({
        id: "evt_elig_ga",
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Eligible Future Paid",
        format: "Mixed Doubles",
        startsAt: new Date(STARTS),
        endsAt: new Date(ENDS),
        rsvpCloseAt: new Date(CLOSE),
        capacity: 12,
        adhocFee: 85,
        maxGuestsPerMember: 1,
        allocationMode: "tiered",
        bookingPolicy: "legacy",
        status: "scheduled",
        shareSlug: "elig-ga",
      })
      .returning();

    // Non-admin rejected on both endpoints.
    expect(
      (await send("GET", "/admin/booking-policy/inventory", member.clerkUserId, "on")).status,
    ).toBe(403);
    expect(
      (await send("POST", "/admin/booking-policy/activate-v2", member.clerkUserId, "on")).status,
    ).toBe(403);

    // Admin sees inventory when flag is off, but activation is blocked with 409.
    const invOff = await send("GET", "/admin/booking-policy/inventory", admin.clerkUserId, "off");
    expect(invOff.status).toBe(200);
    const invOffBody = await invOff.json<{
      bookingV2Enabled: boolean;
      asOf: string;
      protected: Array<{ id: string; title: string }>;
      eligibleForV2: Array<{ id: string; title: string }>;
    }>();
    expect(invOffBody.bookingV2Enabled).toBe(false);
    expect(invOffBody.protected.map((e) => e.id)).toEqual([protEv.id]);
    expect(invOffBody.eligibleForV2.map((e) => e.id)).toEqual([eligEv!.id]);

    const actOff = await send(
      "POST",
      "/admin/booking-policy/activate-v2",
      admin.clerkUserId,
      "off",
    );
    expect(actOff.status).toBe(409);
    expect(await actOff.json()).toEqual({ error: "booking_v2_disabled" });

    // With flag on, activation promotes only eligible events and audits.
    const actOn = await send("POST", "/admin/booking-policy/activate-v2", admin.clerkUserId, "on");
    expect(actOn.status).toBe(200);
    expect(await actOn.json()).toEqual({
      promotedIds: [eligEv!.id],
      protectedIds: [protEv.id],
    });

    const [afterElig] = await t.db.select().from(event).where(eq(event.id, eligEv!.id));
    const [afterProt] = await t.db.select().from(event).where(eq(event.id, protEv.id));
    expect(afterElig?.bookingPolicy).toBe("v2");
    expect(afterProt?.bookingPolicy).toBe("legacy");

    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "booking_policy.activate_v2"));
    expect(audits).toHaveLength(1);
  });

  it("does not cache 409 booking_v2_disabled so reusing the same Idempotency-Key succeeds once flag is enabled", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const sharedKey = "activate-retry-same-key";

    const offRes = await app().request(
      "/api/v1/admin/booking-policy/activate-v2",
      {
        method: "POST",
        headers: {
          [TEST_IDENTITY_HEADER]: admin.clerkUserId,
          "Idempotency-Key": sharedKey,
          "Content-Type": "application/json",
        },
      },
      envFor("off"),
    );
    expect(offRes.status).toBe(409);
    expect(await offRes.json()).toEqual({ error: "booking_v2_disabled" });

    const onRes = await app().request(
      "/api/v1/admin/booking-policy/activate-v2",
      {
        method: "POST",
        headers: {
          [TEST_IDENTITY_HEADER]: admin.clerkUserId,
          "Idempotency-Key": sharedKey,
          "Content-Type": "application/json",
        },
      },
      envFor("on"),
    );
    expect(onRes.status).toBe(200);
  });
});
