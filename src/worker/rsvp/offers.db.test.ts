import { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  bookingAction,
  clubSettings,
  event,
  guest,
  idempotencyRecord,
  ledgerEntry,
  notification,
  notificationPref,
  outboundPush,
  pass,
  rsvp,
  series,
  term,
} from "../../../db/schema";
import type { Tx } from "../core/db/client";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import { requestIdMiddleware } from "../ops/logging";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import type { PrepaidPort } from "../core/ports";
import { FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { realRsvpCancel } from "./cancel";
import capacityRoutes from "./capacity";
import claimRoutes from "./claim";
import { closeEvent } from "./close";
import { BOOKING_CONTRACT_HEADER, BOOKING_CONTRACT_VERSION } from "./contracts";
import { configureRsvpDeps } from "./deps";
import { reconcilePaidOffers } from "./offers";
import organizerRoutes from "./organizer";
import postcloseRoutes from "./postclose";
import rsvpRoutes from "./routes";

const T_SETUP = "2027-05-01T08:00:00Z";
const T_CLOSE = "2027-05-01T09:00:00Z";
const T_1000 = "2027-05-01T10:00:00Z";
const T_1759 = "2027-05-01T17:59:00Z";
const T_1800 = "2027-05-01T18:00:00Z";
const T_1801 = "2027-05-01T18:01:00Z";
const T_END = "2027-05-01T19:30:00Z";
const FEE = 85;
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

type Member = Awaited<ReturnType<typeof makeMember>>;

class MutablePrepaid implements PrepaidPort {
  private readonly keys = new Set<string>();
  markPrepaid(memberId: string, eventId: string): void {
    this.keys.add(`${memberId}:${eventId}`);
  }
  unmarkPrepaid(memberId: string, eventId: string): void {
    this.keys.delete(`${memberId}:${eventId}`);
  }
  isPrepaid(input: { memberId: string; eventId: string }): Promise<boolean> {
    return Promise.resolve(this.keys.has(`${input.memberId}:${input.eventId}`));
  }
}

interface PostCloseBody {
  rsvp: {
    id: string;
    status: string;
    tier: number;
    offerId?: string | null;
    firstLateCancelledAt?: string | null;
    guests: Array<{ id: string; name: string; status: string; offerId?: string | null }>;
  } | null;
  bookingPolicy: string;
  freeSpots: number;
  waitlistCount: number;
  eligibleQueueCount: number;
  unitFeeSek: number | null;
  guestUnitFeeSek: number | null;
  hasRetainedCharge: boolean;
  canDirectJoin: boolean;
  offerExpired: boolean;
  offerId?: string | null;
}

describe("S14.2 waitlist, offer claims, explicit actions & concurrency races", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: MutablePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", rsvpRoutes)
      .route("/", postcloseRoutes)
      .route("/", claimRoutes)
      .route("/", capacityRoutes)
      .route("/", organizerRoutes);

  async function send(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    as: Member,
    opts: { body?: unknown; key?: string; contract?: string | null } = {},
  ) {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: as.clerkUserId };
    if (opts.contract === undefined) {
      headers[BOOKING_CONTRACT_HEADER] = BOOKING_CONTRACT_VERSION;
    } else if (opts.contract !== null) {
      headers[BOOKING_CONTRACT_HEADER] = opts.contract;
    }
    if (method !== "GET") {
      headers["Idempotency-Key"] = opts.key ?? `k_${String(++keySeq)}`;
    }
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return app().request(path, init, testEnv);
  }

  async function seedSeriesEvent(
    adminId: string,
    over: Partial<Parameters<typeof createEvent>[1]> = {},
  ) {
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
        startTime: "20:00",
        durationMin: 90,
        location: "Hall X",
        capacity: 16,
        passPrice: 1000,
        adhocFee: FEE,
        maxGuestsDefault: 2,
        rsvpCloseOffsetMin: 540,
        shareSlug: "ser-1",
        passCap: 12,
      })
      .onConflictDoNothing();
    return createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_1",
        kind: "series",
        createdBy: adminId,
        title: "Thursday Mixed",
        format: "Mixed Doubles",
        startsAt: new Date(T_1800),
        endsAt: new Date(T_END),
        rsvpCloseAt: new Date(T_CLOSE),
        location: "Hall X",
        capacity: 2,
        adhocFee: FEE,
        maxGuestsPerMember: 2,
        allocationMode: "tiered",
        bookingPolicy: "v2",
        ...over,
      },
    );
  }

  async function rowOf(eventId: string, memberId: string) {
    const [row] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, eventId), eq(rsvp.memberId, memberId)));
    return row;
  }

  async function chargesFor(eventId: string, memberId?: string) {
    const rows = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, eventId));
    return rows.filter(
      (r) => r.kind === "charge" && (memberId === undefined || r.memberId === memberId),
    );
  }

  async function eventRow(eventId: string) {
    const [row] = await t.db.select().from(event).where(eq(event.id, eventId));
    return row!;
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(new Date(T_SETUP));
    prepaid = new MutablePrepaid();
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

  it("rejects ambiguous cancellations and guest edits that remove a confirmed seat", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id);
    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: ["Ravi"] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);
    const path = `/events/${ev.id}/rsvp`;
    const edit = await send("PUT", path + "/late", host, {
      body: { action: "guest_edit", guests: [] },
    });
    expect.soft(edit.status).toBe(409);
    expect.soft((await send("POST", path + "/late-cancel", host, { body: {} })).status).toBe(400);
    expect((await rowOf(ev.id, host.id))?.status).toBe("confirmed");
    expect((await t.db.select().from(guest))[0]?.status).toBe("confirmed");
  });

  it("charges a direct rejoin after a free cancellation in the same millisecond", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id);
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);
    await t.db.update(event).set({ materialChangeAt: clock.now() }).where(eq(event.id, ev.id));
    const path = `/events/${ev.id}/rsvp`;
    const join = () =>
      send("PUT", path + "/late", player, { body: { action: "join", expectedFeeSek: FEE } });
    expect((await join()).status).toBe(200);
    expect(
      (await send("POST", path + "/late-cancel", player, { body: { action: "late_cancel" } }))
        .status,
    ).toBe(200);
    expect((await join()).status).toBe(200);
    expect(await chargesFor(ev.id, player.id)).toHaveLength(2);
  });

  async function waitForBlockedClaim(tx: Tx) {
    for (let i = 0; i < 100; i++) {
      const blocked = await tx.execute(
        sql`select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`,
      );
      if (blocked.rows.length) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("claim never waited on the held lock");
  }

  it("serializes a covered claim with an in-flight pass revocation", async () => {
    configureRsvpDeps({});
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id);
    await t.db.insert(pass).values({
      id: "pas_race",
      memberId: player.id,
      seriesId: "ser_1",
      priceCharged: 1000,
      eventsCovered: 5,
      status: "active",
      purchasedAt: new Date(T_SETUP),
    });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);
    await send("PUT", `/events/${ev.id}/rsvp/late`, player, { body: { action: "waitlist_join" } });
    const offerId = (await rowOf(ev.id, player.id))!.offerId!;
    let pending!: Promise<Response>;
    await t.db.transaction(async (tx) => {
      await tx.select().from(series).where(eq(series.id, "ser_1")).for("update");
      await tx
        .update(pass)
        .set({ status: "revoked", revokedAt: clock.now() })
        .where(eq(pass.id, "pas_race"));
      pending = send("POST", `/events/${ev.id}/claim`, player, {
        body: { offerId, expectedFeeSek: 0 },
      });
      await waitForBlockedClaim(tx);
    });
    expect(await (await pending).json()).toMatchObject({
      error: "stale_action",
      reason: "price_changed",
      actualFeeSek: FEE,
    });
    expect((await rowOf(ev.id, player.id))?.status).toBe("offered");
    expect(await chargesFor(ev.id, player.id)).toHaveLength(0);
  });

  it("rejects a claim that waits on the event lock across start", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id);
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);
    clock.set(new Date(T_1759));
    await send("PUT", `/events/${ev.id}/rsvp/late`, player, { body: { action: "waitlist_join" } });
    const offerId = (await rowOf(ev.id, player.id))!.offerId!;
    expect(offerId).toBeTruthy();
    let pending!: Promise<Response>;
    await t.db.transaction(async (tx) => {
      await tx.select().from(event).where(eq(event.id, ev.id)).for("update");
      pending = send("POST", `/events/${ev.id}/claim`, player, {
        body: { offerId, expectedFeeSek: FEE },
      });
      await waitForBlockedClaim(tx);
      clock.set(new Date(T_1800));
    });
    expect(await (await pending).json()).toEqual({ error: "event_ended" });
    expect(await chargesFor(ev.id, player.id)).toHaveLength(0);
  });

  it("Race 1: three claimants race for one vacancy -> 1 winner, 1 charge, 2 losers waitlisted with withdrawal notices", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db, { displayName: "Host" });
    const [c1, c2, c3] = await Promise.all([
      makeMember(t.db, { displayName: "C1" }),
      makeMember(t.db, { displayName: "C2" }),
      makeMember(t.db, { displayName: "C3" }),
    ]);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    for (const c of [c1, c2, c3]) {
      clock.advance(1_000);
      await send("PUT", `/events/${ev.id}/rsvp`, c, { body: { guests: [] } });
    }

    clock.set(new Date(T_CLOSE));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);

    clock.set(new Date(T_1000));
    expect(
      (
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
          body: { action: "late_cancel" },
        })
      ).status,
    ).toBe(200);

    const offers = await Promise.all([c1, c2, c3].map((m) => rowOf(ev.id, m.id)));
    for (const o of offers) {
      expect(o?.status).toBe("offered");
      expect(o?.offerId).toBeTruthy();
    }

    const results = await Promise.all(
      [c1, c2, c3].map((m, i) =>
        send("POST", `/events/${ev.id}/claim`, m, {
          body: { offerId: offers[i]!.offerId, expectedFeeSek: FEE },
        }),
      ),
    );

    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status === 409);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(2);
    for (const loser of losers) {
      expect(await loser.json()).toMatchObject({ error: "stale_action", reason: "offer_invalid" });
    }

    const rows = await Promise.all([c1, c2, c3].map((m) => rowOf(ev.id, m.id)));
    expect(rows.filter((r) => r?.status === "confirmed")).toHaveLength(1);
    const waitlistedRows = rows.filter((r) => r?.status === "waitlisted");
    expect(waitlistedRows).toHaveLength(2);
    for (const wr of waitlistedRows) {
      expect(wr?.offerId).toBeNull();
      expect(await chargesFor(ev.id, wr!.memberId)).toHaveLength(0);
      const notifs = await t.db
        .select()
        .from(notification)
        .where(eq(notification.memberId, wr!.memberId));
      expect(notifs.some((n) => n.title === "Spot no longer available")).toBe(true);
    }
    const newCharges = (await chargesFor(ev.id)).filter((c) => c.memberId !== host.id);
    expect(newCharges).toHaveLength(1);
    expect(newCharges[0]?.amountSek).toBe(FEE);
  });

  it("Race 2: three claimants race for two vacancies -> 2 winners, 2 charges, 1 loser waitlisted with 0 new charge", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const h1 = await makeMember(t.db);
    const h2 = await makeMember(t.db);
    const [c1, c2, c3] = await Promise.all([makeMember(t.db), makeMember(t.db), makeMember(t.db)]);
    const ev = await seedSeriesEvent(admin.id, { capacity: 2 });

    await send("PUT", `/events/${ev.id}/rsvp`, h1, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, h2, { body: { guests: [] } });
    for (const c of [c1, c2, c3]) {
      clock.advance(1_000);
      await send("PUT", `/events/${ev.id}/rsvp`, c, { body: { guests: [] } });
    }

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, h1, {
      body: { action: "late_cancel" },
    });
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, h2, {
      body: { action: "late_cancel" },
    });

    const offers = await Promise.all([c1, c2, c3].map((m) => rowOf(ev.id, m.id)));
    const results = await Promise.all(
      [c1, c2, c3].map((m, i) =>
        send("POST", `/events/${ev.id}/claim`, m, {
          body: { offerId: offers[i]!.offerId, expectedFeeSek: FEE },
        }),
      ),
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    const losers = results.filter((r) => r.status === 409);
    expect(losers).toHaveLength(1);
    expect(await losers[0]!.json()).toMatchObject({
      error: "stale_action",
      reason: "offer_invalid",
    });

    const rows = await Promise.all([c1, c2, c3].map((m) => rowOf(ev.id, m.id)));
    expect(rows.filter((r) => r?.status === "confirmed")).toHaveLength(2);
    const loserRow = rows.find((r) => r?.status === "waitlisted")!;
    expect(loserRow.offerId).toBeNull();
    expect(await chargesFor(ev.id, loserRow.memberId)).toHaveLength(0);
    const newCharges = (await chargesFor(ev.id)).filter(
      (c) => c.memberId !== h1.id && c.memberId !== h2.id,
    );
    expect(newCharges).toHaveLength(2);
  });

  it("Race 3: Join Waitlist (action: waitlist_join) while vacancy opens -> waitlisted or offered (fresh offerId), 0 charge, never confirmed", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const newcomer = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    const [cancelRes, joinRes] = await Promise.all([
      send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, { body: { action: "late_cancel" } }),
      send("PUT", `/events/${ev.id}/rsvp/late`, newcomer, {
        body: { action: "waitlist_join", guests: [] },
      }),
    ]);

    expect(cancelRes.status).toBe(200);
    expect(joinRes.status).toBe(200);

    const newcomerRow = await rowOf(ev.id, newcomer.id);
    expect(["waitlisted", "offered"]).toContain(newcomerRow?.status);
    expect(newcomerRow?.status).not.toBe("confirmed");
    if (newcomerRow?.status === "offered") {
      expect(newcomerRow.offerId).toMatch(/^off_/);
    }
    expect(await chargesFor(ev.id, newcomer.id)).toHaveLength(0);
  });

  it("Race 4: Leave Waitlist (action: leave) after second-device claim -> 409 stale_action (already_confirmed), seat intact", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const player = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, player, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
      body: { action: "late_cancel" },
    });
    const offered = await rowOf(ev.id, player.id);

    const claimRes = await send("POST", `/events/${ev.id}/claim`, player, {
      body: { offerId: offered!.offerId, expectedFeeSek: FEE },
    });
    expect(claimRes.status).toBe(200);

    const leaveRes = await send("POST", `/events/${ev.id}/rsvp/late-cancel`, player, {
      body: { action: "leave", expectedStatus: "offered" },
    });
    expect(leaveRes.status).toBe(409);
    expect(await leaveRes.json()).toMatchObject({
      error: "stale_action",
      reason: "already_confirmed",
    });
    expect((await rowOf(ev.id, player.id))?.status).toBe("confirmed");
    expect(await chargesFor(ev.id, player.id)).toHaveLength(1);
  });

  it("Race 5: Guest edit (action: guest_edit) after host cancellation -> 409 stale_action (booking_cancelled), stays cancelled", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 2 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: ["Alice"] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    expect(
      (
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
          body: { action: "late_cancel" },
        })
      ).status,
    ).toBe(200);

    const editRes = await send("PUT", `/events/${ev.id}/rsvp/late`, host, {
      body: { action: "guest_edit", guests: ["Alice", "Bob"] },
    });
    expect(editRes.status).toBe(409);
    expect(await editRes.json()).toMatchObject({
      error: "stale_action",
      reason: "booking_cancelled",
    });

    const row = await rowOf(ev.id, host.id);
    expect(row?.status).toBe("late_cancelled");
    const gs = await t.db.select().from(guest).where(eq(guest.rsvpId, row!.id));
    expect(gs).toHaveLength(1);
    expect(gs[0]?.status).toBe("late_cancelled");
  });

  it("Race 6: pass coverage changes during claim -> 409 stale_action (price_changed, actualFeeSek), no confirm/charge until fresh consent", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const covered = await makeMember(t.db);
    const newlyCovered = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    prepaid.markPrepaid(host.id, ev.id);
    prepaid.markPrepaid(covered.id, ev.id);
    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, covered, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, newlyCovered, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
      body: { action: "late_cancel" },
    });

    // Direction 1: covered player loses pass (0 -> 85 kr).
    const cRow = await rowOf(ev.id, covered.id);
    prepaid.unmarkPrepaid(covered.id, ev.id);
    const staleRevoked = await send("POST", `/events/${ev.id}/claim`, covered, {
      body: { offerId: cRow!.offerId, expectedFeeSek: 0 },
    });
    expect(staleRevoked.status).toBe(409);
    expect(await staleRevoked.json()).toMatchObject({
      error: "stale_action",
      reason: "price_changed",
      actualFeeSek: FEE,
    });
    expect((await rowOf(ev.id, covered.id))?.status).toBe("offered");
    expect(await chargesFor(ev.id, covered.id)).toHaveLength(0);

    // Direction 2: waiting player gains pass coverage (85 -> 0 kr).
    const nRow = await rowOf(ev.id, newlyCovered.id);
    prepaid.markPrepaid(newlyCovered.id, ev.id);
    const staleGained = await send("POST", `/events/${ev.id}/claim`, newlyCovered, {
      body: { offerId: nRow!.offerId, expectedFeeSek: FEE },
    });
    expect(staleGained.status).toBe(409);
    expect(await staleGained.json()).toMatchObject({
      error: "stale_action",
      reason: "price_changed",
      actualFeeSek: 0,
    });
    expect((await rowOf(ev.id, newlyCovered.id))?.status).toBe("offered");

    // Fresh consent with actual fee succeeds.
    const ok = await send("POST", `/events/${ev.id}/claim`, newlyCovered, {
      body: { offerId: nRow!.offerId, expectedFeeSek: 0 },
    });
    expect(ok.status).toBe(200);
    expect((await rowOf(ev.id, newlyCovered.id))?.status).toBe("confirmed");
    expect(await chargesFor(ev.id, newlyCovered.id)).toHaveLength(0);
  });

  it("Race 7: old offer reused after withdrawal and reissue at the same price -> fresh offerId, old claim rejected", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const h1 = await makeMember(t.db);
    const h2 = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 2 });

    await send("PUT", `/events/${ev.id}/rsvp`, h1, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, h2, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // First offer.
    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, h1, {
      body: { action: "late_cancel" },
    });
    const oldOfferId = (await rowOf(ev.id, waiter.id))!.offerId!;
    expect(oldOfferId).toMatch(/^off_/);

    // Capacity cut withdraws offer.
    const cutPrev = await (
      await send("POST", `/events/${ev.id}/capacity/preview`, admin, { body: { capacity: 1 } })
    ).json<{ preview: { expected: unknown } }>();
    await send("PATCH", `/events/${ev.id}/capacity`, admin, {
      body: { capacity: 1, expected: cutPrev.preview.expected },
    });
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("waitlisted");
    expect((await rowOf(ev.id, waiter.id))?.offerId).toBeNull();

    // Capacity raise reissues offer with a FRESH offerId at the same price.
    const raisePrev = await (
      await send("POST", `/events/${ev.id}/capacity/preview`, admin, { body: { capacity: 2 } })
    ).json<{ preview: { expected: unknown } }>();
    await send("PATCH", `/events/${ev.id}/capacity`, admin, {
      body: { capacity: 2, expected: raisePrev.preview.expected },
    });
    const newOfferId = (await rowOf(ev.id, waiter.id))!.offerId!;
    expect(newOfferId).toMatch(/^off_/);
    expect(newOfferId).not.toBe(oldOfferId);

    const stale = await send("POST", `/events/${ev.id}/claim`, waiter, {
      body: { offerId: oldOfferId, expectedFeeSek: FEE },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "stale_action", reason: "offer_invalid" });
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("offered");

    const ok = await send("POST", `/events/${ev.id}/claim`, waiter, {
      body: { offerId: newOfferId, expectedFeeSek: FEE },
    });
    expect(ok.status).toBe(200);
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("confirmed");
  });

  it("Race 8: claim races captain addition (organizerAddMember) -> capacity strictly respected, no unauthorized charge, offers withdrawn when full", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const bystander = await makeMember(t.db);
    const newcomer = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, bystander, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
      body: { action: "late_cancel" },
    });
    const offerId = (await rowOf(ev.id, waiter.id))!.offerId!;

    const addPrev = await (
      await send("POST", `/events/${ev.id}/roster/add/preview`, admin, {
        body: { memberId: newcomer.id },
      })
    ).json<{ preview: { expected: unknown } }>();
    const [claimRes, addRes] = await Promise.all([
      send("POST", `/events/${ev.id}/claim`, waiter, {
        body: { offerId, expectedFeeSek: FEE },
      }),
      send("POST", `/events/${ev.id}/roster/add`, admin, {
        body: { memberId: newcomer.id, overrideQueue: true, expected: addPrev.preview.expected },
      }),
    ]);

    expect([claimRes.status, addRes.status].sort()).toEqual([200, 409]);
    const confirmed = (await t.db.select().from(rsvp).where(eq(rsvp.eventId, ev.id))).filter(
      (r) => r.status === "confirmed",
    );
    expect(confirmed).toHaveLength(1);
    const offered = (await t.db.select().from(rsvp).where(eq(rsvp.eventId, ev.id))).filter(
      (r) => r.status === "offered",
    );
    expect(offered).toHaveLength(0);

    const loserId = claimRes.status === 200 ? newcomer.id : waiter.id;
    expect(await chargesFor(ev.id, loserId)).toHaveLength(0);
    expect(await chargesFor(ev.id, bystander.id)).toHaveLength(0);
    expect((await rowOf(ev.id, bystander.id))?.status).toBe("waitlisted");
    expect((await rowOf(ev.id, bystander.id))?.offerId).toBeNull();
  });

  it("Race 9: claim at 17:59 with lost HTTP response & deleted idempotency_record recovers original 200 at 18:01 with zero PII in booking_action.response_json", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const h1 = await makeMember(t.db);
    const h2 = await makeMember(t.db);
    const player = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 2 });

    await send("PUT", `/events/${ev.id}/rsvp`, h1, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, h2, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, player, { body: { guests: ["SecretGuestName"] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Free both seats so h1 & h2 cancel -> player offered -> player claims -> guest offered -> guest claims at 17:59.
    clock.set(new Date(T_1759));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, h1, {
      body: { action: "late_cancel" },
    });
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, h2, {
      body: { action: "late_cancel" },
    });
    const pRow = (await rowOf(ev.id, player.id))!;
    expect(pRow.status).toBe("offered");
    const playerClaim = await send("POST", `/events/${ev.id}/claim`, player, {
      key: "claim-1759-player",
      body: { offerId: pRow.offerId, expectedFeeSek: FEE },
    });
    expect(playerClaim.status).toBe(200);

    const [gRow] = await t.db.select().from(guest).where(eq(guest.rsvpId, pRow.id));
    expect(gRow?.status).toBe("offered");

    const guestClaimBody = { guestId: gRow!.id, offerId: gRow!.offerId, expectedFeeSek: FEE };
    const guestClaim1 = await send("POST", `/events/${ev.id}/claim`, player, {
      key: "claim-1759-guest",
      body: guestClaimBody,
    });
    expect(guestClaim1.status).toBe(200);

    // A worker can stop after COMMIT but before the middleware caches the response.
    clock.set(new Date(T_1801));
    await t.db
      .update(idempotencyRecord)
      .set({ responseBody: null, responseStatus: null })
      .where(eq(idempotencyRecord.key, "claim-1759-guest"));
    const interrupted = await send("POST", `/events/${ev.id}/claim`, player, {
      key: "claim-1759-guest",
      body: guestClaimBody,
    });
    expect(interrupted.status).toBe(200);
    expect(interrupted.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await interrupted.json()).toEqual(await guestClaim1.json());

    // Delete HTTP idempotency_record cache rows to simulate lost response + cache purge.
    await t.db.delete(idempotencyRecord);

    // Verify booking_action.response_json stores ZERO guest names / PII.
    const actions = await t.db
      .select()
      .from(bookingAction)
      .where(and(eq(bookingAction.eventId, ev.id), eq(bookingAction.actorId, player.id)));
    expect(actions).toHaveLength(2);
    for (const act of actions) {
      expect(JSON.stringify(act.responseJson)).not.toContain("SecretGuestName");
    }

    // Advance past event start (18:01) and retry BOTH claims with the same Idempotency-Keys.
    clock.set(new Date(T_1801));
    const retryPlayer = await send("POST", `/events/${ev.id}/claim`, player, {
      key: "claim-1759-player",
      body: { offerId: pRow.offerId, expectedFeeSek: FEE },
    });
    expect(retryPlayer.status).toBe(200);
    expect(retryPlayer.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await retryPlayer.json<PostCloseBody>()).rsvp?.status).toBe("confirmed");

    const retryGuest = await send("POST", `/events/${ev.id}/claim`, player, {
      key: "claim-1759-guest",
      body: guestClaimBody,
    });
    expect(retryGuest.status).toBe(200);
    expect(retryGuest.headers.get("Idempotent-Replayed")).toBe("true");
    const recoveredGuest = await retryGuest.json<PostCloseBody>();
    expect(recoveredGuest.rsvp?.guests[0]?.status).toBe("confirmed");
    expect(recoveredGuest.rsvp?.guests[0]?.name).toBe("SecretGuestName");

    // Zero duplicate charges!
    expect(await chargesFor(ev.id, player.id)).toHaveLength(2);
  });

  it("Race 10: event start races offer dispatch at/after 18:00 -> no actionable expired offer; GET postclose reports offerExpired: true and offerId: null", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Issue an offer at 17:59, then advance clock to 18:00 (un-withdrawn offer seen at start).
    clock.set(new Date(T_1759));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
      body: { action: "late_cancel" },
    });
    const offerId = (await rowOf(ev.id, waiter.id))!.offerId!;

    clock.set(new Date(T_1800));
    const statusBeforeReconcile = await send("GET", `/events/${ev.id}/rsvp/postclose`, waiter);
    expect(statusBeforeReconcile.status).toBe(200);
    const beforeBody = await statusBeforeReconcile.json<PostCloseBody>();
    expect(beforeBody.offerExpired).toBe(true);
    expect(beforeBody.offerId ?? null).toBeNull();
    expect(beforeBody.rsvp?.offerId ?? null).toBeNull();

    // Race reconcilePaidOffers at 18:00 against claim attempt.
    const [reconciled, claimRes] = await Promise.all([
      t.db.transaction(async (tx) => {
        const [locked] = await tx.select().from(event).where(eq(event.id, ev.id)).for("update");
        return reconcilePaidOffers(tx, clock, locked!);
      }),
      send("POST", `/events/${ev.id}/claim`, waiter, { body: { offerId, expectedFeeSek: FEE } }),
    ]);
    expect(reconciled.offeredCount).toBe(0);
    expect(claimRes.status).toBe(409);
    expect(await claimRes.json()).toEqual({ error: "event_ended" });

    const after = await rowOf(ev.id, waiter.id);
    expect(after?.status).toBe("waitlisted");
    expect(after?.offerId).toBeNull();
    expect(await chargesFor(ev.id, waiter.id)).toHaveLength(0);
  });

  it("A04: vacancies at 10:00 and 17:59 for an 18:00 start never auto-promote on v2 (member cancel, guest cancel, capacity raise, member exit, organizer remove)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    for (const [label, vacancyTime] of [
      ["10:00", T_1000],
      ["17:59", T_1759],
    ] as const) {
      clock.set(new Date(T_SETUP));
      const host = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      const w1 = await makeMember(t.db);
      const w2 = await makeMember(t.db);
      const ev = await seedSeriesEvent(admin.id, { capacity: 3 });

      await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: ["G1"] } });
      clock.advance(1_000);
      await send("PUT", `/events/${ev.id}/rsvp`, m2, { body: { guests: [] } });
      clock.set(new Date(T_CLOSE));
      await closeEvent(t.db, clock, ev.id);

      // Join w1 & w2 onto the waitlist after close so host + G1 + m2 hold all 3 confirmed seats.
      clock.set(new Date(T_CLOSE));
      clock.advance(1_000);
      await send("PUT", `/events/${ev.id}/rsvp/late`, w1, {
        body: { action: "waitlist_join", guests: [] },
      });
      await send("PUT", `/events/${ev.id}/rsvp/late`, w2, {
        body: { action: "waitlist_join", guests: [] },
      });

      clock.set(new Date(vacancyTime));
      const hostRow = await rowOf(ev.id, host.id);
      const [g1] = await t.db.select().from(guest).where(eq(guest.rsvpId, hostRow!.id));

      // 1) Guest cancel -> w1 & w2 offered, none charged.
      await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
        body: { action: "late_cancel", guestId: g1!.id },
      });
      expect((await rowOf(ev.id, w1.id))?.status, `${label} guest cancel w1`).toBe("offered");
      expect((await rowOf(ev.id, w2.id))?.status, `${label} guest cancel w2`).toBe("offered");
      expect(await chargesFor(ev.id, w1.id)).toHaveLength(0);
      expect(await chargesFor(ev.id, w2.id)).toHaveLength(0);

      // 2) Capacity increase -> still offered, zero auto-promotion.
      const capPrev = await (
        await send("POST", `/events/${ev.id}/capacity/preview`, admin, { body: { capacity: 4 } })
      ).json<{ preview: { expected: unknown } }>();
      await send("PATCH", `/events/${ev.id}/capacity`, admin, {
        body: { capacity: 4, expected: capPrev.preview.expected },
      });
      expect((await rowOf(ev.id, w1.id))?.status, `${label} cap raise w1`).toBe("offered");
      expect((await rowOf(ev.id, w2.id))?.status, `${label} cap raise w2`).toBe("offered");
      expect(await chargesFor(ev.id, w1.id)).toHaveLength(0);

      // 3) Member cancel, member exit (realRsvpCancel), organizer remove on separate fresh events.
      for (const path of ["member_cancel", "member_exit", "organizer_remove"] as const) {
        clock.set(new Date(T_SETUP));
        const p = await makeMember(t.db);
        const w = await makeMember(t.db);
        const e2 = await seedSeriesEvent(admin.id, { capacity: 1 });
        await send("PUT", `/events/${e2.id}/rsvp`, p, { body: { guests: [] } });
        clock.advance(1_000);
        await send("PUT", `/events/${e2.id}/rsvp`, w, { body: { guests: [] } });
        clock.set(new Date(T_CLOSE));
        await closeEvent(t.db, clock, e2.id);

        clock.set(new Date(vacancyTime));
        if (path === "member_cancel") {
          await send("POST", `/events/${e2.id}/rsvp/late-cancel`, p, {
            body: { action: "late_cancel" },
          });
        } else if (path === "member_exit") {
          await realRsvpCancel.cancelFutureRsvps({
            db: t.db,
            clock,
            memberId: p.id,
            at: clock.now(),
            idempotencyKey: `exit-${label}`,
          });
        } else {
          const remPrev = await (
            await send("POST", `/events/${e2.id}/roster/remove/preview`, admin, {
              body: { memberId: p.id, reason: "player_cancelled" },
            })
          ).json<{ preview: { expected: unknown } }>();
          await send("POST", `/events/${e2.id}/roster/remove`, admin, {
            body: {
              memberId: p.id,
              reason: "player_cancelled",
              expected: remPrev.preview.expected,
            },
          });
        }

        const wr = await rowOf(e2.id, w.id);
        expect(wr?.status, `${label} ${path}`).toBe("offered");
        expect(wr?.offerId, `${label} ${path}`).toMatch(/^off_/);
        expect(await chargesFor(e2.id, w.id), `${label} ${path}`).toHaveLength(0);
      }
    }
  });

  it("A04: linked self-service guest is offered only after host confirms, requires its own claim, and offer is withdrawn if host loses confirmed status", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const h1 = await makeMember(t.db);
    const h2 = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 2 });

    await send("PUT", `/events/${ev.id}/rsvp`, h1, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, h2, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: ["LinkedGuest"] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Two vacancies open: host offered, guest MUST remain waitlisted (not offered).
    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, h1, {
      body: { action: "late_cancel" },
    });
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, h2, {
      body: { action: "late_cancel" },
    });
    const wRow = (await rowOf(ev.id, waiter.id))!;
    const [gBefore] = await t.db.select().from(guest).where(eq(guest.rsvpId, wRow.id));
    expect(wRow.status).toBe("offered");
    expect(gBefore?.status).toBe("waitlisted");
    expect(gBefore?.offerId).toBeNull();

    // Host claims -> 1 spot still open -> guest is NOW offered with its own fresh offerId (0 charge yet).
    const claimHost = await send("POST", `/events/${ev.id}/claim`, waiter, {
      body: { offerId: wRow.offerId, expectedFeeSek: FEE },
    });
    expect(claimHost.status).toBe(200);
    const [gOffered] = await t.db.select().from(guest).where(eq(guest.id, gBefore!.id));
    expect(gOffered?.status).toBe("offered");
    expect(gOffered?.offerId).toMatch(/^off_/);
    expect(gOffered?.offerId).not.toBe(wRow.offerId);
    expect(await chargesFor(ev.id, waiter.id)).toHaveLength(1);

    // If host loses confirmed status while guest is offered and spot remains open, reconcile withdraws guest offer.
    await t.db.update(rsvp).set({ status: "waitlisted" }).where(eq(rsvp.id, wRow.id));
    await t.db.transaction(async (tx) => reconcilePaidOffers(tx, clock, await eventRow(ev.id)));
    const [gWithdrawn] = await t.db.select().from(guest).where(eq(guest.id, gBefore!.id));
    expect(gWithdrawn?.status).toBe("waitlisted");
    expect(gWithdrawn?.offerId).toBeNull();
  });

  it("A05: direct self-join (action: join) works until start only when eligible queue is empty, rejects queue_exists & price_changed", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const joiner = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1759));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
      body: { action: "late_cancel" },
    });

    // Eligible waiter exists -> direct join rejected with queue_exists.
    const statusQueued = await (
      await send("GET", `/events/${ev.id}/rsvp/postclose`, joiner)
    ).json<PostCloseBody>();
    expect(statusQueued.eligibleQueueCount).toBe(1);
    expect(statusQueued.canDirectJoin).toBe(false);

    const blocked = await send("PUT", `/events/${ev.id}/rsvp/late`, joiner, {
      body: { action: "join", guests: [], expectedFeeSek: FEE },
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: "stale_action", reason: "queue_exists" });

    // Waiter leaves while offered (free, zero charge, zero firstLateCancelledAt).
    const leaveRes = await send("POST", `/events/${ev.id}/rsvp/late-cancel`, waiter, {
      body: { action: "leave", expectedStatus: "offered" },
    });
    expect(leaveRes.status).toBe(200);
    const waiterAfter = await rowOf(ev.id, waiter.id);
    expect(waiterAfter?.status).toBe("cancelled");
    expect(waiterAfter?.offerId).toBeNull();
    expect(waiterAfter?.firstLateCancelledAt).toBeNull();
    expect(await chargesFor(ev.id, waiter.id)).toHaveLength(0);

    // Queue is now empty at 17:59 -> wrong expectedFeeSek fails, right expectedFeeSek direct-joins!
    const statusOpen = await (
      await send("GET", `/events/${ev.id}/rsvp/postclose`, joiner)
    ).json<PostCloseBody>();
    expect(statusOpen.eligibleQueueCount).toBe(0);
    expect(statusOpen.canDirectJoin).toBe(true);
    expect(statusOpen.unitFeeSek).toBe(FEE);

    const wrongFee = await send("PUT", `/events/${ev.id}/rsvp/late`, joiner, {
      body: { action: "join", guests: [], expectedFeeSek: 0 },
    });
    expect(wrongFee.status).toBe(409);
    expect(await wrongFee.json()).toMatchObject({
      error: "stale_action",
      reason: "price_changed",
      actualFeeSek: FEE,
    });

    const okJoin = await send("PUT", `/events/${ev.id}/rsvp/late`, joiner, {
      body: { action: "join", guests: [], expectedFeeSek: FEE },
    });
    expect(okJoin.status).toBe(200);
    expect((await rowOf(ev.id, joiner.id))?.status).toBe("confirmed");
    expect(await chargesFor(ev.id, joiner.id)).toHaveLength(1);
  });

  it("A06: capacity reduction withdraws offers with exact message; notifications deduplicate per offerId and respect push mute while staying visible in postclose", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await t.db.insert(notificationPref).values({
      memberId: waiter.id,
      category: "rsvp_status",
      muted: true,
    });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
      body: { action: "late_cancel" },
    });
    const firstOfferId = (await rowOf(ev.id, waiter.id))!.offerId!;

    // Push suppressed by mute preference, yet offer is visible in GET postclose!
    const pushes = await t.db
      .select()
      .from(outboundPush)
      .innerJoin(notification, eq(notification.id, outboundPush.notificationId))
      .where(eq(notification.memberId, waiter.id));
    expect(pushes).toHaveLength(0);

    const view = await (
      await send("GET", `/events/${ev.id}/rsvp/postclose`, waiter)
    ).json<PostCloseBody>();
    expect(view.rsvp?.status).toBe("offered");
    expect(view.rsvp?.offerId).toBe(firstOfferId);

    // Repeated reconcile while offer stays active sends NO second notification.
    await t.db.transaction(async (tx) => reconcilePaidOffers(tx, clock, await eventRow(ev.id)));
    const offerNotifs1 = (
      await t.db.select().from(notification).where(eq(notification.memberId, waiter.id))
    ).filter((n) => n.title === "Spot available");
    expect(offerNotifs1).toHaveLength(1);

    // Capacity cut withdraws offer with exact message (separate event with capacity 2 -> 1).
    const ev2 = await seedSeriesEvent(admin.id, { capacity: 2 });
    clock.set(new Date(T_SETUP));
    const p1 = await makeMember(t.db);
    const p2 = await makeMember(t.db);
    const w = await makeMember(t.db);
    await send("PUT", `/events/${ev2.id}/rsvp`, p1, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev2.id}/rsvp`, p2, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev2.id}/rsvp`, w, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev2.id);
    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev2.id}/rsvp/late-cancel`, p2, {
      body: { action: "late_cancel" },
    });
    const cutPrev2 = await (
      await send("POST", `/events/${ev2.id}/capacity/preview`, admin, { body: { capacity: 1 } })
    ).json<{ preview: { expected: unknown } }>();
    await send("PATCH", `/events/${ev2.id}/capacity`, admin, {
      body: { capacity: 1, expected: cutPrev2.preview.expected },
    });

    const cutNotifs = await t.db.select().from(notification).where(eq(notification.memberId, w.id));
    expect(
      cutNotifs.some((n) => n.body === "The organizer reduced capacity. You're still waiting."),
    ).toBe(true);

    // Raising capacity reissues a fresh offer and sends exactly 1 new offer notification.
    const raisePrev2 = await (
      await send("POST", `/events/${ev2.id}/capacity/preview`, admin, { body: { capacity: 2 } })
    ).json<{ preview: { expected: unknown } }>();
    await send("PATCH", `/events/${ev2.id}/capacity`, admin, {
      body: { capacity: 2, expected: raisePrev2.preview.expected },
    });
    const reissuedNotifs = (
      await t.db.select().from(notification).where(eq(notification.memberId, w.id))
    ).filter((n) => n.title === "Spot available");
    expect(reissuedNotifs).toHaveLength(2);
  });

  it("A01/A06: stale PWA contract guard blocks v2 booking mutations without X-Booking-Contract: 2 while legacy events remain unaffected", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const v2Ev = await seedSeriesEvent(admin.id, { bookingPolicy: "v2" });
    const legacyEv = await seedSeriesEvent(admin.id, { bookingPolicy: "legacy" });

    for (const contract of [null, "1"] as const) {
      const checks = [
        send("PUT", `/events/${v2Ev.id}/rsvp`, player, { body: { guests: [] }, contract }),
        send("DELETE", `/events/${v2Ev.id}/rsvp`, player, { contract }),
        send("POST", `/events/${v2Ev.id}/rsvp/decline`, player, { contract }),
        send("PUT", `/events/${v2Ev.id}/rsvp/late`, player, { body: { guests: [] }, contract }),
        send("POST", `/events/${v2Ev.id}/rsvp/late-cancel`, player, {
          body: { action: "late_cancel" },
          contract,
        }),
        send("POST", `/events/${v2Ev.id}/claim`, player, { body: {}, contract }),
      ];
      const responses = await Promise.all(checks);
      for (const res of responses) {
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "refresh_required", minBookingContract: "2" });
      }
    }

    // Legacy event works cleanly with no X-Booking-Contract header.
    const legPut = await send("PUT", `/events/${legacyEv.id}/rsvp`, player, {
      body: { guests: [] },
      contract: null,
    });
    expect(legPut.status).toBe(200);
    const legDel = await send("DELETE", `/events/${legacyEv.id}/rsvp`, player, { contract: null });
    expect(legDel.status).toBe(200);
  });

  it("Review fix 1: v2 claimSpot requires offerId & expectedFeeSek and putLateRsvp requires action & expectedFeeSek on join", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
      body: { action: "late_cancel" },
    });
    const offerId = (await rowOf(ev.id, waiter.id))!.offerId!;

    expect((await send("POST", `/events/${ev.id}/claim`, waiter, { body: {} })).status).toBe(400);
    expect(
      (await send("POST", `/events/${ev.id}/claim`, waiter, { body: { offerId } })).status,
    ).toBe(400);
    expect(
      (await send("POST", `/events/${ev.id}/claim`, waiter, { body: { expectedFeeSek: FEE } }))
        .status,
    ).toBe(400);

    expect(
      (await send("PUT", `/events/${ev.id}/rsvp/late`, waiter, { body: { guests: [] } })).status,
    ).toBe(400);
    expect(
      (
        await send("PUT", `/events/${ev.id}/rsvp/late`, waiter, {
          body: { action: "join", guests: [] },
        })
      ).status,
    ).toBe(400);
  });

  it("Review fix 2: same-millisecond claim -> free cancel -> re-offer -> re-claim uses fresh offerId key and charges 85 kr", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Open a material-change free-cancel window and keep FixedClock frozen at T_1000 throughout.
    clock.set(new Date(T_1000));
    await t.db
      .update(event)
      .set({ materialChangeAt: new Date(T_1000) })
      .where(eq(event.id, ev.id));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host, {
      body: { action: "late_cancel" },
    });

    const offer1 = (await rowOf(ev.id, waiter.id))!.offerId!;
    const c1 = await send("POST", `/events/${ev.id}/claim`, waiter, {
      body: { offerId: offer1, expectedFeeSek: FEE },
    });
    expect(c1.status).toBe(200);
    expect(await c1.json()).toMatchObject({ chargedSek: FEE });
    const firstChargeEntryId = (await rowOf(ev.id, waiter.id))!.activeChargeEntryId!;

    expect(
      (
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, waiter, {
          body: { action: "late_cancel" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await send("PUT", `/events/${ev.id}/rsvp/late`, waiter, {
          body: { action: "waitlist_join", guests: [] },
        })
      ).status,
    ).toBe(200);

    const offer2 = (await rowOf(ev.id, waiter.id))!.offerId!;
    expect(offer2).toMatch(/^off_/);
    expect(offer2).not.toBe(offer1);

    const c2 = await send("POST", `/events/${ev.id}/claim`, waiter, {
      body: { offerId: offer2, expectedFeeSek: FEE },
    });
    expect(c2.status).toBe(200);
    expect(await c2.json()).toMatchObject({ chargedSek: FEE });

    const finalRow = (await rowOf(ev.id, waiter.id))!;
    expect(finalRow.activeChargeEntryId).toBeTruthy();
    expect(finalRow.activeChargeEntryId).not.toBe(firstChargeEntryId);

    const entries = await t.db
      .select()
      .from(ledgerEntry)
      .where(and(eq(ledgerEntry.eventId, ev.id), eq(ledgerEntry.memberId, waiter.id)));
    const balance = entries.reduce((acc, e) => acc + e.amountSek, 0);
    expect(balance).toBe(FEE);
    const secondCharge = entries.find((e) => e.id === finalRow.activeChargeEntryId);
    expect(secondCharge?.idempotencyKey).toContain(offer2);
  });

  it("Review fix 3: waitlist_join rejects an already-active RSVP with 409 stale_action (status_changed) and preserves existing guests", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter, { body: { guests: ["KeepMe"] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    const res = await send("PUT", `/events/${ev.id}/rsvp/late`, waiter, {
      body: { action: "waitlist_join", guests: [] },
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "stale_action",
      reason: "status_changed",
      actualStatus: "waitlisted",
    });

    const wRow = (await rowOf(ev.id, waiter.id))!;
    const gs = await t.db.select().from(guest).where(eq(guest.rsvpId, wRow.id));
    expect(gs).toHaveLength(1);
    expect(gs[0]?.name).toBe("KeepMe");
    expect(gs[0]?.status).toBe("waitlisted");
  });

  it("Review fix 4a: durable replay after idempotency_record deletion covers join, waitlist_join, guest_edit (live rename hydration), leave, late_cancel and rejects action mismatch", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const p1 = await makeMember(t.db);
    const p2 = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // 1) join
    clock.set(new Date(T_1000));
    const joinBody = { action: "join", guests: [], expectedFeeSek: FEE };
    expect(
      (await send("PUT", `/events/${ev.id}/rsvp/late`, p1, { key: "act-join", body: joinBody }))
        .status,
    ).toBe(200);

    // 2) waitlist_join
    const wlBody = { action: "waitlist_join", guests: ["OldGuestName"] };
    expect(
      (await send("PUT", `/events/${ev.id}/rsvp/late`, p2, { key: "act-wl", body: wlBody })).status,
    ).toBe(200);

    // 3) guest_edit
    const editBody = { action: "guest_edit", guests: ["EditedGuestName"] };
    expect(
      (await send("PUT", `/events/${ev.id}/rsvp/late`, p2, { key: "act-edit", body: editBody }))
        .status,
    ).toBe(200);

    // 4) leave (p2) and late_cancel (p1)
    const leaveBody = { action: "leave", expectedStatus: "waitlisted" };
    expect(
      (
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, p2, {
          key: "act-leave",
          body: leaveBody,
        })
      ).status,
    ).toBe(200);
    const lcBody = { action: "late_cancel", expectedStatus: "confirmed" };
    expect(
      (
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, p1, {
          key: "act-lc",
          body: lcBody,
        })
      ).status,
    ).toBe(200);

    // Verify zero guest PII in booking_action.response_json, rename guest in DB, delete HTTP cache, advance past start!
    const p2Row = (await rowOf(ev.id, p2.id))!;
    await t.db.update(guest).set({ name: "LiveRenamedGuest" }).where(eq(guest.rsvpId, p2Row.id));
    const acts = await t.db.select().from(bookingAction).where(eq(bookingAction.eventId, ev.id));
    expect(acts).toHaveLength(5);
    for (const a of acts) {
      const jsonText = JSON.stringify(a.responseJson);
      expect(jsonText).not.toContain("OldGuestName");
      expect(jsonText).not.toContain("EditedGuestName");
      expect(jsonText).not.toContain("LiveRenamedGuest");
    }
    await t.db.delete(idempotencyRecord);
    clock.set(new Date(T_1801));

    const rJoin = await send("PUT", `/events/${ev.id}/rsvp/late`, p1, {
      key: "act-join",
      body: joinBody,
    });
    expect(rJoin.status).toBe(200);
    expect(rJoin.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await rJoin.json<PostCloseBody>()).rsvp?.status).toBe("confirmed");

    const rWl = await send("PUT", `/events/${ev.id}/rsvp/late`, p2, {
      key: "act-wl",
      body: wlBody,
    });
    expect(rWl.status).toBe(200);
    expect(rWl.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await rWl.json<PostCloseBody>()).rsvp?.guests[0]?.name).toBe("LiveRenamedGuest");

    const rEdit = await send("PUT", `/events/${ev.id}/rsvp/late`, p2, {
      key: "act-edit",
      body: editBody,
    });
    expect(rEdit.status).toBe(200);
    expect(rEdit.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await rEdit.json<PostCloseBody>()).rsvp?.guests[0]?.name).toBe("LiveRenamedGuest");

    const rLeave = await send("POST", `/events/${ev.id}/rsvp/late-cancel`, p2, {
      key: "act-leave",
      body: leaveBody,
    });
    expect(rLeave.status).toBe(200);
    expect(rLeave.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await rLeave.json<PostCloseBody>()).rsvp?.status).toBe("cancelled");

    const rLc = await send("POST", `/events/${ev.id}/rsvp/late-cancel`, p1, {
      key: "act-lc",
      body: lcBody,
    });
    expect(rLc.status).toBe(200);
    expect(rLc.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await rLc.json<PostCloseBody>()).rsvp?.status).toBe("late_cancelled");

    // Reusing the same Idempotency-Key with a different action must return 409 idempotency_key_payload_mismatch.
    const mismatch = await send("POST", `/events/${ev.id}/rsvp/late-cancel`, p1, {
      key: "act-join",
      body: lcBody,
    });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({ error: "idempotency_key_payload_mismatch" });
  });

  it("Review fix 4b: real pass rows enforce exact rsvpCloseAt boundary and charge guest 85 kr even when host has active pass", async () => {
    configureRsvpDeps({});
    const admin = await makeMember(t.db, { role: "admin" });
    const h1 = await makeMember(t.db);
    const exactBuyer = await makeMember(t.db);
    const passHost = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 2 });

    // Real active pass bought strictly before close covers passHost (0 kr), NOT passHost's guest (85 kr).
    await t.db.insert(pass).values({
      id: "pas_before_close",
      memberId: passHost.id,
      seriesId: "ser_1",
      priceCharged: 1000,
      eventsCovered: 5,
      status: "active",
      purchasedAt: new Date(T_SETUP),
    });
    // Real pass bought at exact rsvpCloseAt does NOT cover exactBuyer (85 kr).
    await t.db.insert(pass).values({
      id: "pas_exact_close",
      memberId: exactBuyer.id,
      seriesId: "ser_1",
      priceCharged: 1000,
      eventsCovered: 5,
      status: "active",
      purchasedAt: new Date(T_CLOSE),
    });

    await send("PUT", `/events/${ev.id}/rsvp`, passHost, { body: { guests: ["HostGuest"] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, h1, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, exactBuyer, { body: { guests: [] } });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // At T_1000, h1 cancels -> exactBuyer and passHost's guest are both offered!
    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, h1, {
      body: { action: "late_cancel" },
    });

    const exactStatus = await (
      await send("GET", `/events/${ev.id}/rsvp/postclose`, exactBuyer)
    ).json<PostCloseBody>();
    expect(exactStatus.unitFeeSek).toBe(FEE);

    const exactRow = (await rowOf(ev.id, exactBuyer.id))!;
    const exactWrong = await send("POST", `/events/${ev.id}/claim`, exactBuyer, {
      body: { offerId: exactRow.offerId, expectedFeeSek: 0 },
    });
    expect(exactWrong.status).toBe(409);
    expect(await exactWrong.json()).toMatchObject({
      error: "stale_action",
      reason: "price_changed",
      actualFeeSek: FEE,
    });

    const hostStatus = await (
      await send("GET", `/events/${ev.id}/rsvp/postclose`, passHost)
    ).json<PostCloseBody>();
    expect(hostStatus.unitFeeSek).toBe(0);
    expect(hostStatus.guestUnitFeeSek).toBe(FEE);

    const hostRow = (await rowOf(ev.id, passHost.id))!;
    const [hostGuest] = await t.db.select().from(guest).where(eq(guest.rsvpId, hostRow.id));
    expect(hostGuest?.status).toBe("offered");
    const guestWrong = await send("POST", `/events/${ev.id}/claim`, passHost, {
      body: { guestId: hostGuest!.id, offerId: hostGuest!.offerId, expectedFeeSek: 0 },
    });
    expect(guestWrong.status).toBe(409);
    expect(await guestWrong.json()).toMatchObject({
      error: "stale_action",
      reason: "price_changed",
      actualFeeSek: FEE,
    });

    const guestOk = await send("POST", `/events/${ev.id}/claim`, passHost, {
      body: { guestId: hostGuest!.id, offerId: hostGuest!.offerId, expectedFeeSek: FEE },
    });
    expect(guestOk.status).toBe(200);
    expect(await guestOk.json()).toMatchObject({ chargedSek: FEE });
    const hostCharges = await chargesFor(ev.id, passHost.id);
    expect(hostCharges).toHaveLength(1);
    expect(hostCharges[0]?.guestId).toBe(hostGuest!.id);
    expect(hostCharges[0]?.amountSek).toBe(FEE);
  });
});
