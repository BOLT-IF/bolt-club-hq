import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clubSettings, event, ledgerEntry, rsvp, series, term } from "../../../db/schema";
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
import claimRoutes from "./claim";
import { closeEvent } from "./close";
import { configureRsvpDeps } from "./deps";
import eventchangeRoutes from "./eventchange";
import organizerRoutes from "./organizer";
import postcloseRoutes from "./postclose";
import rsvpRoutes from "./routes";

const NOW = "2027-04-01T12:00:00Z";
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(new Date(NOW).getTime() + hours * HOUR);
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

describe("S14.1 v2 close finality, total-mode split, unsettled block & close race", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", rsvpRoutes)
      .route("/", postcloseRoutes)
      .route("/", claimRoutes)
      .route("/", eventchangeRoutes)
      .route("/", organizerRoutes);

  const send = async (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string } = {},
  ) => {
    const headers: Record<string, string> = {
      [TEST_IDENTITY_HEADER]: clerkUserId,
      "X-Booking-Contract": "2",
    };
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

  async function seedOneoff(
    adminId: string,
    over: Partial<Parameters<typeof createEvent>[1]> = {},
  ) {
    return createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: adminId,
        title: "Court Split",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        location: "Hall X",
        capacity: 15,
        adhocFee: 200,
        adhocFeeMode: "total",
        maxGuestsPerMember: 1,
        rsvpCloseAt: at(24),
        allocationMode: "tiered",
        bookingPolicy: "v2",
        ...over,
      },
    );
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

  it("Scenario 11: 200 kr split across 15 confirmed seats freezes settled_share_sek = 14 even after roster changes", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const ev = await seedOneoff(admin.id, { capacity: 15, adhocFee: 200, adhocFeeMode: "total" });
    const players = await Promise.all(Array.from({ length: 15 }, () => makeMember(t.db)));
    for (const p of players) {
      await send("PUT", `/events/${ev.id}/rsvp`, p.clerkUserId, { body: { guests: [] } });
    }

    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);

    const [closed] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(closed?.settledShareSek).toBe(14);
    const closeEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.eventId, ev.id));
    expect(closeEntries).toHaveLength(15);
    expect(closeEntries.every((e) => e.amountSek === 14)).toBe(true);

    // Cancel one player and add a newcomer -> settledShareSek remains frozen at 14 kr, newcomer charged 14 kr.
    clock.set(at(25));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, players[0]!.clerkUserId, {
      body: { action: "late_cancel" },
    });
    const newcomer = await makeMember(t.db);
    await send("PUT", `/events/${ev.id}/rsvp/late`, newcomer.clerkUserId, {
      body: { action: "join", guests: [], expectedFeeSek: 14 },
    });

    const [afterRosterChange] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(afterRosterChange?.settledShareSek).toBe(14);
    const allEntries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id));
    expect(allEntries.filter((e) => e.kind === "charge")).toHaveLength(16);
    expect(allEntries.filter((e) => e.kind === "reversal")).toHaveLength(0);
    expect(allEntries.find((e) => e.memberId === newcomer.id)?.amountSek).toBe(14);
  });

  it("Scenario 12: empty total-mode event leaves settled_share_sek NULL and blocks paid entry (409 event_not_settled) across putLateRsvp, claimSpot, and organizerAddMember", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const joiner = await makeMember(t.db);
    const claimant = await makeMember(t.db);
    const ev = await seedOneoff(admin.id, { capacity: 10, adhocFee: 200, adhocFeeMode: "total" });

    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
    const [closed] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(closed?.status).toBe("closed");
    expect(closed?.settledShareSek).toBeNull();

    // Seed an offered row so claimSpot reaches the unsettled guard.
    await t.db.insert(rsvp).values({
      id: "rsv_offered_unsettled",
      eventId: ev.id,
      memberId: claimant.id,
      status: "offered",
      tier: 2,
      requestedAt: at(25),
    });

    clock.set(at(25));
    const lateRes = await send("PUT", `/events/${ev.id}/rsvp/late`, joiner.clerkUserId, {
      body: { action: "join", guests: [], expectedFeeSek: 0 },
    });
    expect(lateRes.status).toBe(409);
    expect(await lateRes.json()).toEqual({ error: "event_not_settled" });

    const claimRes = await send("POST", `/events/${ev.id}/claim`, claimant.clerkUserId, {
      body: { offerId: "off_unsettled", expectedFeeSek: 0 },
    });
    expect(claimRes.status).toBe(409);
    expect(await claimRes.json()).toEqual({ error: "event_not_settled" });

    const addRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: joiner.id },
    });
    expect(addRes.status).toBe(409);
    expect(await addRes.json()).toEqual({ error: "event_not_settled" });

    expect(
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id)),
    ).toHaveLength(0);
  });

  it("Concurrent close, close-on-read, detail edit, and cancel allocate and charge exactly once", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const p1 = await makeMember(t.db);
    const p2 = await makeMember(t.db);
    await t.db.insert(term).values({
      id: "term_r",
      name: "Spring",
      startsOn: "2027-01-01",
      endsOn: "2027-06-30",
      status: "active",
    });
    await t.db.insert(series).values({
      id: "ser_r",
      termId: "term_r",
      name: "Thu",
      format: "Open",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      capacity: 4,
      passPrice: 1000,
      adhocFee: 85,
      shareSlug: "ser-r",
      passCap: 4,
    });
    const ev = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_r",
        kind: "series",
        createdBy: admin.id,
        title: "Race Night",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        rsvpCloseAt: at(24),
        location: "Hall A",
        capacity: 4,
        adhocFee: 85,
        maxGuestsPerMember: 1,
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );

    await send("PUT", `/events/${ev.id}/rsvp`, p1.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev.id}/rsvp`, p2.clerkUserId, { body: { guests: [] } });

    clock.set(at(24));
    await Promise.all([
      closeEvent(t.db, clock, ev.id),
      send("GET", `/events/${ev.id}/rsvp`, p1.clerkUserId),
      send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
        body: { location: "Hall B" },
      }),
      send("POST", `/events/${ev.id}/rsvp/late-cancel`, p2.clerkUserId, {
        body: { action: "late_cancel" },
      }),
    ]);

    const [closed] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(closed?.status).toBe("closed");
    expect(closed?.closedProcessedAt).not.toBeNull();

    const charges = (
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id))
    ).filter((e) => e.kind === "charge");
    expect(charges).toHaveLength(2);
    expect(charges.map((c) => c.memberId).sort()).toEqual([p1.id, p2.id].sort());
    expect(charges.every((c) => c.amountSek === 85)).toBe(true);
  });
});
