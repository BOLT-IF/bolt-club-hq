import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  auditLog,
  bookingAction,
  clubSettings,
  event,
  guest,
  idempotencyRecord,
  ledgerEntry,
  member,
  notification,
  rsvp,
  series,
  seriesCaptain,
  seriesInvitedMember,
  term,
} from "../../../db/schema";
import { meAttendanceRoutes } from "../attendance/me";
import { putAttendance } from "../attendance/model";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import eventsRoutes from "../events/routes";
import { createLedgerService } from "../ledger/service";
import { requestIdMiddleware } from "../ops/logging";
import { listOffersAndPasses } from "../passes/model";
import {
  createTestDatabase,
  waitForBlockedTransaction,
  type TestDatabase,
} from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { changeEventCapacity } from "./capacity";
import { closeEvent } from "./close";
import { BOOKING_CONTRACT_HEADER } from "./contracts";
import { configureRsvpDeps } from "./deps";
import { cancelEvent, updateEventDetails } from "./eventchange";
import { organizerAddMember, organizerRemoveMember } from "./organizer";
import type { CapacityPreview } from "./organizer-preview";
import rsvpRoutes from "./routes";

const T_SETUP = "2027-04-01T08:00:00Z";
const T_CLOSE = "2027-04-01T09:00:00Z";
const T_1000 = "2027-04-01T10:00:00Z";
const T_AFTER_START = "2027-04-01T18:30:00Z";
const T_STARTS = "2027-04-01T18:00:00Z";
const T_ENDS = "2027-04-01T19:30:00Z";
const FEE = 85;
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

interface AddPreviewBody {
  preview: {
    policy: "v2" | "legacy";
    eventStatus: string;
    memberId: string;
    payerMemberId: string;
    chargeSek: number;
    coveredByPass: boolean;
    hasRetainedCharge: boolean;
    currentConfirmed: number;
    currentCapacity: number;
    finalConfirmed: number;
    finalCapacity: number;
    isFull: boolean;
    beforeStart: boolean;
    requiresWaiterClaim: boolean;
    eligibleQueueCount: number;
    requiresOverride: boolean;
    displacedOfferCount: number;
    displacedSeats: Array<{ seatId: string; kind: "member" | "guest"; displayName: string }>;
    expected: {
      chargeSek: number;
      finalCapacity: number;
      displacedOfferCount: number;
      displacedSeatIds: string[];
      currentConfirmed: number;
    };
  };
}

interface RemovePreviewBody {
  preview: {
    policy: "v2" | "legacy";
    eventStatus: string;
    isAdmin: boolean;
    canAdminCorrect: boolean;
    targetKind: "member" | "guest";
    targetStatus: string;
    isSimpleRemoval: boolean;
    reason: string;
    payerMemberId: string;
    reversedSek: number;
    retainedSek: number;
    reviewNeededCount: number;
    hasReusedCharge: boolean;
    currentConfirmed: number;
    capacityBefore: number;
    capacityAfter: number;
    canReduceHeadcount: boolean;
    cannotReduceToZero: boolean;
    affectedSeats: Array<{ seatId: string; kind: "member" | "guest"; displayName: string }>;
    withdrawnOfferCount: number;
    expected: {
      reason: string;
      reversedSek: number;
      retainedSek: number;
      reviewNeededCount: number;
      finalCapacity: number;
      affectedSeatIds: string[];
      withdrawnOfferCount: number;
    };
  };
}

describe("S14.3 organizer roster v2 (captain scope, removals, overrides, corrections, concurrency)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", eventsRoutes)
      .route("/", rsvpRoutes)
      .route("/", meAttendanceRoutes);

  const send = async (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string; contract?: string | null } = {},
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (opts.contract !== null) {
      headers[BOOKING_CONTRACT_HEADER] = opts.contract ?? "2";
    }
    if (method !== "GET" && !path.endsWith("/preview")) {
      headers["Idempotency-Key"] = opts.key ?? `s143-k-${String(++keySeq)}`;
    }
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    return app().request(
      path,
      {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      },
      testEnv,
    );
  };

  async function seedSeriesEvent(
    adminId: string,
    opts: {
      seriesId?: string;
      slug?: string;
      capacity?: number;
      adhocFee?: number;
      maxGuestsPerMember?: number;
      bookingPolicy?: "v2" | "legacy";
      accessMode?: "open" | "restricted";
    } = {},
  ) {
    const serId = opts.seriesId ?? "ser_v2";
    await t.db
      .insert(term)
      .values({
        id: "trm_v2",
        name: "Spring 2027",
        startsOn: "2027-01-01",
        endsOn: "2027-06-30",
        status: "active",
      })
      .onConflictDoNothing();
    await t.db
      .insert(series)
      .values({
        id: serId,
        termId: "trm_v2",
        name: serId === "ser_v2" ? "Thursday Doubles" : "Tuesday Singles",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "18:00",
        durationMin: 90,
        location: "Hall A",
        capacity: opts.capacity ?? 12,
        passPrice: 1000,
        adhocFee: opts.adhocFee ?? FEE,
        maxGuestsDefault: 3,
        rsvpCloseOffsetMin: 540,
        shareSlug: opts.slug ?? serId,
        passCap: 12,
        accessMode: opts.accessMode ?? "open",
      })
      .onConflictDoNothing();

    const ev = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: serId,
        kind: "series",
        title: "Thursday Doubles",
        format: "Mixed Doubles",
        startsAt: new Date(T_STARTS),
        endsAt: new Date(T_ENDS),
        location: "Hall A",
        capacity: opts.capacity ?? 12,
        adhocFee: opts.adhocFee ?? FEE,
        maxGuestsPerMember: opts.maxGuestsPerMember ?? 3,
        rsvpCloseAt: new Date(T_CLOSE),
        allocationMode: "tiered",
        bookingPolicy: opts.bookingPolicy ?? "v2",
        createdBy: adminId,
      },
    );
    return { ev, seriesId: serId };
  }

  async function rowOf(eventId: string, memberId: string) {
    const [row] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, eventId), eq(rsvp.memberId, memberId)));
    return row;
  }

  async function ledgerNet(eventId: string, memberId: string) {
    const rows = await t.db
      .select()
      .from(ledgerEntry)
      .where(and(eq(ledgerEntry.eventId, eventId), eq(ledgerEntry.memberId, memberId)));
    return rows.reduce((sum, r) => sum + r.amountSek, 0);
  }

  async function previewAdd(
    eventId: string,
    clerkUserId: string,
    body: { memberId: string; overrideQueue?: boolean },
  ) {
    const res = await send("POST", `/events/${eventId}/roster/add/preview`, clerkUserId, { body });
    expect(res.status).toBe(200);
    return (await res.json<AddPreviewBody>()).preview;
  }

  async function previewRemove(
    eventId: string,
    clerkUserId: string,
    body: { memberId: string; guestId?: string; reason?: string; note?: string },
  ) {
    const res = await send("POST", `/events/${eventId}/roster/remove/preview`, clerkUserId, {
      body,
    });
    expect(res.status).toBe(200);
    return (await res.json<RemovePreviewBody>()).preview;
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(T_SETUP);
    prepaid = new FakePrepaid();
    keySeq = 0;
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
    configureRsvpDeps({ prepaid: () => prepaid });
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", autoPromoteCutoffMin: 180 })
      .onConflictDoNothing();
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  it("scopes captain authorization strictly to the assigned series (403 for unassigned captain)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captainA = await makeMember(t.db, { displayName: "Captain A" });
    const captainB = await makeMember(t.db, { displayName: "Captain B" });
    const target = await makeMember(t.db, { displayName: "Target" });

    const { ev: evA, seriesId: serA } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_a",
      slug: "ser-a",
      capacity: 4,
    });
    const { seriesId: serB } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_b",
      slug: "ser-b",
      capacity: 4,
    });
    await t.db.insert(seriesCaptain).values([
      { seriesId: serA, memberId: captainA.id },
      { seriesId: serB, memberId: captainB.id },
    ]);

    await send("PUT", `/events/${evA.id}/rsvp`, target.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, evA.id);
    clock.set(new Date(T_1000));

    // Captain B (assigned to series B only) cannot preview or mutate series A.
    expect(
      (
        await send("POST", `/events/${evA.id}/roster/add/preview`, captainB.clerkUserId, {
          body: { memberId: captainB.id },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send("POST", `/events/${evA.id}/roster/remove/preview`, captainB.clerkUserId, {
          body: { memberId: target.id, reason: "player_cancelled" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send("POST", `/events/${evA.id}/roster/remove`, captainB.clerkUserId, {
          body: {
            memberId: target.id,
            reason: "player_cancelled",
            expected: {
              reason: "player_cancelled",
              reversedSek: 0,
              retainedSek: 0,
              reviewNeededCount: 0,
              finalCapacity: 4,
              affectedSeatIds: [],
              withdrawnOfferCount: 0,
            },
          },
        })
      ).status,
    ).toBe(403);

    // Captain A (assigned to series A) succeeds.
    const prev = await previewRemove(evA.id, captainA.clerkUserId, {
      memberId: target.id,
      reason: "player_cancelled",
    });
    expect(prev.isAdmin).toBe(false);
    expect(prev.canAdminCorrect).toBe(false);
  });

  it("captain self-removal works for both player_cancelled and reduce_headcount with selfBenefiting audit", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db, {
      displayName: "Captain",
    });
    await t.db
      .update(member)
      .set({ email: "captain-self@example.test" })
      .where(eq(member.id, captain.id));
    const peer = await makeMember(t.db, { displayName: "Peer" });
    const waiter = await makeMember(t.db, { displayName: "Waiter" });

    // Case 1: player_cancelled -> charge retained, firstLateCancelledAt stamped, vacancy offered before start.
    const { ev: ev1, seriesId: ser1 } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_self_1",
      slug: "ser-self-1",
      capacity: 2,
    });
    await t.db.insert(seriesCaptain).values({ seriesId: ser1, memberId: captain.id });
    await send("PUT", `/events/${ev1.id}/rsvp`, captain.clerkUserId, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev1.id}/rsvp`, peer.clerkUserId, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev1.id}/rsvp`, waiter.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev1.id);

    clock.set(new Date(T_1000));
    const pCancel = await previewRemove(ev1.id, captain.clerkUserId, {
      memberId: captain.id,
      reason: "player_cancelled",
    });
    expect(pCancel.reversedSek).toBe(0);
    expect(pCancel.retainedSek).toBe(FEE);
    expect(pCancel.capacityAfter).toBe(2);

    const resCancel = await send("POST", `/events/${ev1.id}/roster/remove`, captain.clerkUserId, {
      body: {
        memberId: captain.id,
        reason: "player_cancelled",
        expected: pCancel.expected,
      },
    });
    expect(resCancel.status).toBe(200);
    expect(await ledgerNet(ev1.id, captain.id)).toBe(FEE);
    const capRow = await rowOf(ev1.id, captain.id);
    expect(capRow?.status).toBe("late_cancelled");
    expect(capRow?.firstLateCancelledAt).not.toBeNull();
    expect((await rowOf(ev1.id, waiter.id))?.status).toBe("offered");

    // Case 2: reduce_headcount -> charge reversed, capacity cut 2 -> 1, selfBenefiting: true audited (zero PII).
    clock.set(new Date(T_SETUP));
    const { ev: ev2, seriesId: ser2 } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_self_2",
      slug: "ser-self-2",
      capacity: 2,
    });
    await t.db.insert(seriesCaptain).values({ seriesId: ser2, memberId: captain.id });
    await send("PUT", `/events/${ev2.id}/rsvp`, captain.clerkUserId, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev2.id}/rsvp`, peer.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev2.id);

    clock.set(new Date(T_1000));
    const pCut = await previewRemove(ev2.id, captain.clerkUserId, {
      memberId: captain.id,
      reason: "reduce_headcount",
    });
    expect(pCut.reversedSek).toBe(FEE);
    expect(pCut.retainedSek).toBe(0);
    expect(pCut.capacityBefore).toBe(2);
    expect(pCut.capacityAfter).toBe(1);

    const resCut = await send("POST", `/events/${ev2.id}/roster/remove`, captain.clerkUserId, {
      body: {
        memberId: captain.id,
        reason: "reduce_headcount",
        expected: pCut.expected,
      },
    });
    expect(resCut.status).toBe(200);
    expect(await ledgerNet(ev2.id, captain.id)).toBe(0);
    const [ev2After] = await t.db.select().from(event).where(eq(event.id, ev2.id));
    expect(ev2After?.capacity).toBe(1);
    const capRow2 = await rowOf(ev2.id, captain.id);
    expect(capRow2?.status).toBe("cancelled");
    expect(capRow2?.firstLateCancelledAt).toBeNull();

    const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, ev2.id));
    const auditRow = audits.find((a) => a.action === "event.roster_remove");
    const after = JSON.parse(auditRow?.after ?? "{}") as Record<string, unknown>;
    expect(after).toMatchObject({
      beneficiaryMemberId: captain.id,
      selfBenefiting: true,
      reason: "reduce_headcount",
      capacityBefore: 2,
      capacityAfter: 1,
      reversedSek: FEE,
      retainedSek: 0,
      withdrawnOfferCount: 0,
    });
    expect(auditRow?.after).not.toContain("Captain");
    expect(auditRow?.after).not.toContain("captain-self@example.test");
  });

  it("captain removes their own confirmed guest (player_cancelled vs reduce_headcount) with zero PII in audit and booking_action", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db, {
      displayName: "Captain Host",
    });
    await t.db
      .update(member)
      .set({ email: "captain-host@example.test" })
      .where(eq(member.id, captain.id));
    const waiter = await makeMember(t.db, { displayName: "Waiter" });

    const { ev, seriesId } = await seedSeriesEvent(admin.id, { capacity: 2 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    const put = await send("PUT", `/events/${ev.id}/rsvp`, captain.clerkUserId, {
      body: { guests: ["SecretGuestName"] },
    });
    const guestId = (await put.json<{ rsvp: { guests: Array<{ id: string }> } }>()).rsvp.guests[0]!
      .id;
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Waiter joins waitlist after close so captain + SecretGuestName are both confirmed (2/2).
    clock.set(new Date(T_1000));
    await send("PUT", `/events/${ev.id}/rsvp/late`, waiter.clerkUserId, {
      body: { action: "waitlist_join", guests: [] },
    });

    // player_cancelled on guest keeps capacity=2, keeps host confirmed, retains guest 85 kr, offers waiter.
    const p1 = await previewRemove(ev.id, captain.clerkUserId, {
      memberId: captain.id,
      guestId,
      reason: "player_cancelled",
    });
    expect(p1.targetKind).toBe("guest");
    expect(p1.retainedSek).toBe(FEE);
    expect(p1.capacityAfter).toBe(2);

    const res1 = await send("POST", `/events/${ev.id}/roster/remove`, captain.clerkUserId, {
      body: { memberId: captain.id, guestId, reason: "player_cancelled", expected: p1.expected },
    });
    expect(res1.status).toBe(200);
    expect(await ledgerNet(ev.id, captain.id)).toBe(2 * FEE);
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("offered");
    const [gRow1] = await t.db.select().from(guest).where(eq(guest.id, guestId));
    expect(gRow1?.status).toBe("late_cancelled");
    expect(gRow1?.firstLateCancelledAt).not.toBeNull();

    // Second event: reduce_headcount on own confirmed guest reverses only guest charge, cuts capacity 2 -> 1.
    clock.set(new Date(T_SETUP));
    const { ev: ev2, seriesId: ser2 } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_g2",
      slug: "ser-g2",
      capacity: 2,
    });
    await t.db.insert(seriesCaptain).values({ seriesId: ser2, memberId: captain.id });
    const put2 = await send("PUT", `/events/${ev2.id}/rsvp`, captain.clerkUserId, {
      body: { guests: ["PrivateGuestTwo"] },
    });
    const guestId2 = (await put2.json<{ rsvp: { guests: Array<{ id: string }> } }>()).rsvp
      .guests[0]!.id;
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev2.id);

    clock.set(new Date(T_1000));
    const p2 = await previewRemove(ev2.id, captain.clerkUserId, {
      memberId: captain.id,
      guestId: guestId2,
      reason: "reduce_headcount",
    });
    expect(p2.reversedSek).toBe(FEE);
    expect(p2.capacityAfter).toBe(1);

    const res2 = await send("POST", `/events/${ev2.id}/roster/remove`, captain.clerkUserId, {
      body: {
        memberId: captain.id,
        guestId: guestId2,
        reason: "reduce_headcount",
        expected: p2.expected,
      },
    });
    expect(res2.status).toBe(200);
    expect(await ledgerNet(ev2.id, captain.id)).toBe(FEE);
    const [ev2After] = await t.db.select().from(event).where(eq(event.id, ev2.id));
    expect(ev2After?.capacity).toBe(1);

    const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, ev2.id));
    expect(JSON.stringify(audits)).not.toContain("PrivateGuestTwo");
    expect(JSON.stringify(audits)).not.toContain("captain-host@example.test");
    const actions = await t.db
      .select()
      .from(bookingAction)
      .where(eq(bookingAction.eventId, ev2.id));
    expect(actions).toHaveLength(1);
    expect(JSON.stringify(actions)).not.toContain("PrivateGuestTwo");
    expect(JSON.stringify(actions)).not.toContain("captain-host@example.test");
  });

  it("removes a waiting player cleanly with simple removal (0 ledger writes, firstLateCancelledAt untouched)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const confirmed = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, confirmed.clerkUserId, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    const prev = await previewRemove(ev.id, admin.clerkUserId, { memberId: waiter.id });
    expect(prev.isSimpleRemoval).toBe(true);
    expect(prev.reversedSek).toBe(0);
    expect(prev.retainedSek).toBe(0);

    const res = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: waiter.id, reason: "simple", expected: prev.expected },
    });
    expect(res.status).toBe(200);
    expect(await ledgerNet(ev.id, waiter.id)).toBe(0);
    const wRow = await rowOf(ev.id, waiter.id);
    expect(wRow?.status).toBe("cancelled");
    expect(wRow?.firstLateCancelledAt).toBeNull();
  });

  it("reduces headcount with unused spots (10/12 -> 9/9) and withdraws open offers with capacity_reduced message", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 12 });
    const players = await Promise.all(Array.from({ length: 10 }, () => makeMember(t.db)));
    const waiter = await makeMember(t.db);

    for (const p of players) {
      await send("PUT", `/events/${ev.id}/rsvp`, p.clerkUserId, { body: { guests: [] } });
      clock.advance(1_000);
    }
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Waiter joins waitlist and gets an offer because 2 spots are open (10/12).
    clock.set(new Date(T_1000));
    await send("PUT", `/events/${ev.id}/rsvp/late`, waiter.clerkUserId, {
      body: { action: "waitlist_join", guests: [] },
    });
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("offered");

    const prev = await previewRemove(ev.id, admin.clerkUserId, {
      memberId: players[0]!.id,
      reason: "reduce_headcount",
    });
    expect(prev.capacityBefore).toBe(12);
    expect(prev.capacityAfter).toBe(9);
    expect(prev.reversedSek).toBe(FEE);
    expect(prev.withdrawnOfferCount).toBe(1);

    const res = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: players[0]!.id,
        reason: "reduce_headcount",
        expected: prev.expected,
      },
    });
    expect(res.status).toBe(200);
    expect(await ledgerNet(ev.id, players[0]!.id)).toBe(0);
    const [evAfter] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evAfter?.capacity).toBe(9);
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("waitlisted");
    expect((await rowOf(ev.id, waiter.id))?.offerId).toBeNull();
    const notes = await t.db
      .select()
      .from(notification)
      .where(eq(notification.memberId, waiter.id));
    expect(
      notes.some((n) => n.body === "The organizer reduced capacity. You're still waiting."),
    ).toBe(true);
  });

  it("reduces headcount affecting linked guests (10/12 removing host + 1 confirmed guest + 1 waiting guest -> 8/8)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 12, maxGuestsPerMember: 2 });
    const host = await makeMember(t.db, { displayName: "Host" });
    const others = await Promise.all(Array.from({ length: 8 }, () => makeMember(t.db)));

    // Host + 1 confirmed guest + 8 others = 10/12 confirmed.
    await send("PUT", `/events/${ev.id}/rsvp`, host.clerkUserId, {
      body: { guests: ["ConfirmedGuest"] },
    });
    for (const o of others) {
      clock.advance(1_000);
      await send("PUT", `/events/${ev.id}/rsvp`, o.clerkUserId, { body: { guests: [] } });
    }
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Add 1 waiting guest on host after close.
    clock.set(new Date(T_1000));
    await send("PUT", `/events/${ev.id}/rsvp/late`, host.clerkUserId, {
      body: { action: "guest_edit", guests: ["ConfirmedGuest", "WaitingGuest"] },
    });

    const prev = await previewRemove(ev.id, admin.clerkUserId, {
      memberId: host.id,
      reason: "reduce_headcount",
    });
    expect(prev.capacityBefore).toBe(12);
    expect(prev.capacityAfter).toBe(8);
    expect(prev.reversedSek).toBe(2 * FEE);
    expect(prev.affectedSeats).toHaveLength(3);

    const res = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: host.id, reason: "reduce_headcount", expected: prev.expected },
    });
    expect(res.status).toBe(200);
    expect(await ledgerNet(ev.id, host.id)).toBe(0);
    const [evAfter] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evAfter?.capacity).toBe(8);
    const hostRow = await rowOf(ev.id, host.id);
    const hostGuests = await t.db.select().from(guest).where(eq(guest.rsvpId, hostRow!.id));
    expect(hostGuests.every((g) => g.status === "cancelled")).toBe(true);
  });

  it("blocks reducing the last remaining confirmed seat to zero (409 cannot_reduce_to_zero) and never increases capacity implicitly (409 event_full)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const solo = await makeMember(t.db);
    const newcomer = await makeMember(t.db);
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, solo.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    const prevRem = await previewRemove(ev.id, admin.clerkUserId, {
      memberId: solo.id,
      reason: "reduce_headcount",
    });
    expect(prevRem.canReduceHeadcount).toBe(false);
    expect(prevRem.cannotReduceToZero).toBe(true);

    const zeroRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: solo.id, reason: "reduce_headcount", expected: prevRem.expected },
    });
    expect(zeroRes.status).toBe(409);
    expect(await zeroRes.json()).toMatchObject({ error: "cannot_reduce_to_zero" });

    // No implicit capacity increase when adding to a full event.
    const prevAdd = await previewAdd(ev.id, admin.clerkUserId, { memberId: newcomer.id });
    expect(prevAdd.isFull).toBe(true);
    const fullRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: newcomer.id, expected: prevAdd.expected },
    });
    expect(fullRes.status).toBe(409);
    expect(await fullRes.json()).toMatchObject({ error: "event_full" });
    const [evAfter] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evAfter?.capacity).toBe(1);
  });

  it("allows captain override displacing both member and guest offers with exact expected approval, rejecting missing override or stale expected", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db, { displayName: "Captain" });
    const host = await makeMember(t.db, { displayName: "Host" });
    const drop = await makeMember(t.db, { displayName: "Dropper" });
    const waiter = await makeMember(t.db, { displayName: "Waiter" });
    const newcomer = await makeMember(t.db, { displayName: "Newcomer" });

    const { ev, seriesId } = await seedSeriesEvent(admin.id, { capacity: 2 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    await send("PUT", `/events/${ev.id}/rsvp`, host.clerkUserId, {
      body: { guests: ["GuestOffer"] },
    });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, drop.clerkUserId, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Drop cancels -> opens 1 spot (1/2) -> BOTH waiter AND host's GuestOffer get offers.
    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, drop.clerkUserId, {
      body: { action: "late_cancel" },
    });
    const hostRow = await rowOf(ev.id, host.id);
    const [guestRow] = await t.db.select().from(guest).where(eq(guest.rsvpId, hostRow!.id));
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("offered");
    expect(guestRow?.status).toBe("offered");

    // Preview shows exact displacement of 2 offers (1 member + 1 guest).
    const prev = await previewAdd(ev.id, captain.clerkUserId, {
      memberId: newcomer.id,
      overrideQueue: true,
    });
    expect(prev.requiresOverride).toBe(true);
    expect(prev.displacedOfferCount).toBe(2);
    expect(prev.displacedSeats.map((s) => s.kind).sort()).toEqual(["guest", "member"]);

    // Without overrideQueue -> 409 override_required.
    const noOverride = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: newcomer.id, expected: prev.expected },
    });
    expect(noOverride.status).toBe(409);
    expect(await noOverride.json()).toMatchObject({ error: "override_required" });

    // With stale displacedOfferCount -> 409 stale_action with fresh preview.
    const stale = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: {
        memberId: newcomer.id,
        overrideQueue: true,
        expected: { ...prev.expected, displacedOfferCount: 1 },
      },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: "stale_action",
      reason: "consequence_changed",
      preview: { displacedOfferCount: 2 },
    });

    // With exact expected + overrideQueue: true -> succeeds, charges newcomer, withdraws both offers.
    const ok = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: newcomer.id, overrideQueue: true, expected: prev.expected },
    });
    expect(ok.status).toBe(200);
    expect(await ledgerNet(ev.id, newcomer.id)).toBe(FEE);
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("waitlisted");
    expect((await rowOf(ev.id, waiter.id))?.offerId).toBeNull();
    const [guestAfter] = await t.db.select().from(guest).where(eq(guest.id, guestRow!.id));
    expect(guestAfter?.status).toBe("waitlisted");
    expect(guestAfter?.offerId).toBeNull();
  });

  it("blocks Add Member on an existing waiter before start (409 waiter_must_claim) and allows recording them after start within edit window", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const confirmed = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 2 });

    await send("PUT", `/events/${ev.id}/rsvp`, confirmed.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Waiter joins waitlist (and receives offer because capacity is 2).
    clock.set(new Date(T_1000));
    await send("PUT", `/events/${ev.id}/rsvp/late`, waiter.clerkUserId, {
      body: { action: "waitlist_join", guests: [] },
    });
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("offered");

    // Before start: blocked!
    const prePrev = await previewAdd(ev.id, admin.clerkUserId, { memberId: waiter.id });
    expect(prePrev.requiresWaiterClaim).toBe(true);
    const blocked = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: waiter.id, overrideQueue: true, expected: prePrev.expected },
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: "waiter_must_claim" });

    // After start (within edit window endsAt = 19:30): allowed and charged!
    clock.set(new Date(T_AFTER_START));
    const postPrev = await previewAdd(ev.id, admin.clerkUserId, { memberId: waiter.id });
    expect(postPrev.beforeStart).toBe(false);
    expect(postPrev.requiresWaiterClaim).toBe(false);
    expect(postPrev.chargeSek).toBe(FEE);

    const ok = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: waiter.id, expected: postPrev.expected },
    });
    expect(ok.status).toBe(200);
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("confirmed");
    expect(await ledgerNet(ev.id, waiter.id)).toBe(FEE);
  });

  it("enforces separate admin_correction (admin only, note required, preserves reused fee & capacity, respects partial waiver, offers pre-start vacancy)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db);
    const returned = await makeMember(t.db);
    const mistaken = await makeMember(t.db);
    const waiter = await makeMember(t.db);
    const waived = await makeMember(t.db);

    const { ev, seriesId } = await seedSeriesEvent(admin.id, { capacity: 3 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    await send("PUT", `/events/${ev.id}/rsvp`, returned.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev.id}/rsvp`, mistaken.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev.id}/rsvp`, waived.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Partial waiver on waived (30 kr on 85 kr charge).
    const ledger = createLedgerService({ db: t.db, clock });
    await ledger.adjust({
      memberId: waived.id,
      amountSek: -30,
      reason: "waiver",
      note: "Partial waiver",
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "waive-s143",
    });

    // returned late-cancels (retains 85 kr), waiter joins waitlist, then returned rejoins (reused charge).
    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, returned.clerkUserId, {
      body: { action: "late_cancel" },
    });
    await send("PUT", `/events/${ev.id}/rsvp/late`, waiter.clerkUserId, {
      body: { action: "waitlist_join", guests: [] },
    });
    const wOffer = (await rowOf(ev.id, waiter.id))!.offerId!;
    const retRejoin = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: {
        memberId: returned.id,
        overrideQueue: true,
        expected: (await previewAdd(ev.id, admin.clerkUserId, { memberId: returned.id })).expected,
      },
    });
    expect(retRejoin.status).toBe(200);
    expect(wOffer).toBeTruthy();
    expect((await rowOf(ev.id, returned.id))?.activeChargeReused).toBe(true);

    // Non-admin captain -> 403 admin_required.
    const capPrev = await previewRemove(ev.id, captain.clerkUserId, {
      memberId: mistaken.id,
      reason: "admin_correction",
      note: "Wrong player",
    });
    expect(capPrev.canAdminCorrect).toBe(false);
    const nonAdmin = await send("POST", `/events/${ev.id}/roster/remove`, captain.clerkUserId, {
      body: {
        memberId: mistaken.id,
        reason: "admin_correction",
        note: "Wrong player",
        expected: capPrev.expected,
      },
    });
    expect(nonAdmin.status).toBe(403);
    expect(await nonAdmin.json()).toMatchObject({ error: "admin_required" });

    // Missing note -> 400 note_required.
    const mistPrev = await previewRemove(ev.id, admin.clerkUserId, {
      memberId: mistaken.id,
      reason: "admin_correction",
    });
    const noNote = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: mistaken.id,
        reason: "admin_correction",
        note: "   ",
        expected: mistPrev.expected,
      },
    });
    expect(noNote.status).toBe(400);
    expect(await noNote.json()).toMatchObject({ error: "note_required" });

    // Admin corrects mistaken entry -> reverses 85 kr, preserves capacity=3, offers waiter!
    const okMist = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: mistaken.id,
        reason: "admin_correction",
        note: "Duplicate entry",
        expected: mistPrev.expected,
      },
    });
    expect(okMist.status).toBe(200);
    expect(await ledgerNet(ev.id, mistaken.id)).toBe(0);
    expect((await t.db.select().from(event).where(eq(event.id, ev.id)))[0]?.capacity).toBe(3);
    expect((await rowOf(ev.id, waiter.id))?.status).toBe("offered");

    // Admin corrects returned entry -> preserves earlier retained 85 kr (activeChargeReused = true).
    const retPrev = await previewRemove(ev.id, admin.clerkUserId, {
      memberId: returned.id,
      reason: "admin_correction",
      note: "Logged wrong return",
    });
    expect(retPrev.reversedSek).toBe(0);
    expect(retPrev.retainedSek).toBe(FEE);
    expect(retPrev.hasReusedCharge).toBe(true);
    const okRet = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: returned.id,
        reason: "admin_correction",
        note: "Logged wrong return",
        expected: retPrev.expected,
      },
    });
    expect(okRet.status).toBe(200);
    expect(await ledgerNet(ev.id, returned.id)).toBe(FEE);
    expect((await rowOf(ev.id, returned.id))?.firstLateCancelledAt).not.toBeNull();

    // Admin corrects partially waived entry -> does NOT auto-reverse, audits reversal_review_needed.
    const wPrev = await previewRemove(ev.id, admin.clerkUserId, {
      memberId: waived.id,
      reason: "admin_correction",
      note: "Mistaken waived booking",
    });
    expect(wPrev.reversedSek).toBe(0);
    expect(wPrev.retainedSek).toBe(FEE);
    expect(wPrev.reviewNeededCount).toBe(1);
    const okWaived = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: waived.id,
        reason: "admin_correction",
        note: "Mistaken waived booking",
        expected: wPrev.expected,
      },
    });
    expect(okWaived.status).toBe(200);
    expect(await ledger.balance(waived.id)).toBe(55);
    const reviews = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "ledger.reversal_review_needed"));
    expect(reviews).toHaveLength(1);
  });

  it.each(["roster removal", "capacity reduction"] as const)(
    "refreshes the %s quote when a concurrent waiver changes it",
    async (action) => {
      const admin = await makeMember(t.db, { role: "admin" });
      const first = await makeMember(t.db);
      const player = await makeMember(t.db);
      const { ev } = await seedSeriesEvent(admin.id, { capacity: 2 });
      expect(
        (await send("PUT", `/events/${ev.id}/rsvp`, first.clerkUserId, { body: { guests: [] } }))
          .status,
      ).toBe(200);
      clock.set("2027-04-01T08:01:00Z");
      expect(
        (await send("PUT", `/events/${ev.id}/rsvp`, player.clerkUserId, { body: { guests: [] } }))
          .status,
      ).toBe(200);
      clock.set(T_CLOSE);
      await closeEvent(t.db, clock, ev.id);
      clock.set(T_1000);
      async function prepareUpdate() {
        if (action === "roster removal") {
          const quote = await previewRemove(ev.id, admin.clerkUserId, {
            memberId: player.id,
            reason: "admin_correction",
          });
          expect(quote.reversedSek).toBe(FEE);
          return () =>
            send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
              body: {
                memberId: player.id,
                reason: "admin_correction",
                note: "Correct the roster",
                expected: quote.expected,
              },
            });
        }

        const preview = await send("POST", `/events/${ev.id}/capacity/preview`, admin.clerkUserId, {
          body: { capacity: 1 },
        });
        expect(preview.status).toBe(200);
        const { preview: quote } = await preview.json<{ preview: CapacityPreview }>();
        expect(quote.bumpedSeats.map((seat) => seat.memberId)).toEqual([player.id]);
        expect(quote.reversedSek).toBe(FEE);
        return () =>
          send("PATCH", `/events/${ev.id}/capacity`, admin.clerkUserId, {
            body: { capacity: 1, override: true, expected: quote.expected },
          });
      }

      const update = await prepareUpdate();

      let removing!: Promise<Response>;
      await t.db.transaction(async (tx) => {
        await tx
          .select({ id: member.id })
          .from(member)
          .where(eq(member.id, player.id))
          .for("update");
        removing = update();
        await waitForBlockedTransaction(tx);
        await createLedgerService({ db: tx, clock }).adjust({
          memberId: player.id,
          amountSek: -30,
          reason: "waiver",
          note: "Concurrent balance waiver",
          actor: { ...admin, seriesIds: [] },
          idempotencyKey: "waiver-during-roster-removal",
        });
      });

      const response = await removing;
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: "stale_action",
        reason: "consequence_changed",
        preview: { reversedSek: 0, retainedSek: FEE, reviewNeededCount: 1 },
      });
      expect((await rowOf(ev.id, player.id))?.status).toBe("confirmed");
      expect(await createLedgerService({ db: t.db, clock }).balance(player.id)).toBe(FEE - 30);
    },
  );

  it("handles two concurrent organizers racing for the last open spot: one 200, second 409 stale_action with fresh preview", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db);
    const existing = await makeMember(t.db);
    const n1 = await makeMember(t.db);
    const n2 = await makeMember(t.db);
    const { ev, seriesId } = await seedSeriesEvent(admin.id, { capacity: 2 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });

    await send("PUT", `/events/${ev.id}/rsvp`, existing.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    const [p1, p2] = await Promise.all([
      previewAdd(ev.id, admin.clerkUserId, { memberId: n1.id }),
      previewAdd(ev.id, captain.clerkUserId, { memberId: n2.id }),
    ]);

    const [r1, r2] = await Promise.all([
      send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
        body: { memberId: n1.id, expected: p1.expected },
      }),
      send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
        body: { memberId: n2.id, expected: p2.expected },
      }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    expect(await loser.json()).toMatchObject({
      error: "stale_action",
      reason: "consequence_changed",
      preview: { isFull: true },
    });
  });

  it("blocks stale PWA clients without X-Booking-Contract: 2 on v2 organizer routes while leaving legacy untouched", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const p1 = await makeMember(t.db);
    const p2 = await makeMember(t.db);
    const { ev: v2Ev } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_c_v2",
      slug: "ser-c-v2",
      bookingPolicy: "v2",
      capacity: 4,
    });
    const { ev: legacyEv } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_c_leg",
      slug: "ser-c-leg",
      bookingPolicy: "legacy",
      capacity: 4,
    });

    for (const contract of [null, "1"] as const) {
      const addRes = await send("POST", `/events/${v2Ev.id}/roster/add`, admin.clerkUserId, {
        body: { memberId: p1.id },
        contract,
      });
      const remRes = await send("POST", `/events/${v2Ev.id}/roster/remove`, admin.clerkUserId, {
        body: { memberId: p1.id },
        contract,
      });
      expect(addRes.status).toBe(409);
      expect(await addRes.json()).toEqual({ error: "refresh_required", minBookingContract: "2" });
      expect(remRes.status).toBe(409);
      expect(await remRes.json()).toEqual({ error: "refresh_required", minBookingContract: "2" });
    }

    // Legacy works without X-Booking-Contract header or expected field.
    expect(
      (
        await send("POST", `/events/${legacyEv.id}/roster/add`, admin.clerkUserId, {
          body: { memberId: p2.id },
          contract: null,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await send("POST", `/events/${legacyEv.id}/roster/remove`, admin.clerkUserId, {
          body: { memberId: p2.id },
          contract: null,
        })
      ).status,
    ).toBe(200);
  });

  it("reduce_headcount on a host with a reused retained charge AND a confirmed guest preserves the host charge and reverses only the guest", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db, { displayName: "Returning Host" });
    const peer = await makeMember(t.db, { displayName: "Peer" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 3, maxGuestsPerMember: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, host.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev.id}/rsvp`, peer.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Host late-cancels (retains 85 kr), rejoins (activeChargeReused = true), and adds + claims a confirmed guest (+85 kr).
    clock.set(new Date(T_1000));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, host.clerkUserId, {
      body: { action: "late_cancel" },
    });
    const retPrev = await previewAdd(ev.id, admin.clerkUserId, { memberId: host.id });
    expect(retPrev.hasRetainedCharge).toBe(true);
    expect(
      (
        await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
          body: { memberId: host.id, expected: retPrev.expected },
        })
      ).status,
    ).toBe(200);
    expect((await rowOf(ev.id, host.id))?.activeChargeReused).toBe(true);

    await send("PUT", `/events/${ev.id}/rsvp/late`, host.clerkUserId, {
      body: { action: "guest_edit", guests: ["GuestOfRet"] },
    });
    const hostRow = await rowOf(ev.id, host.id);
    const [gRow] = await t.db.select().from(guest).where(eq(guest.rsvpId, hostRow!.id));
    expect(gRow?.status).toBe("offered");
    expect(
      (
        await send("POST", `/events/${ev.id}/claim`, host.clerkUserId, {
          body: { guestId: gRow!.id, offerId: gRow!.offerId, expectedFeeSek: FEE },
        })
      ).status,
    ).toBe(200);
    expect(await ledgerNet(ev.id, host.id)).toBe(2 * FEE);

    // Reduce headcount removes host (reused 85 kr kept) + confirmed guest (85 kr reversed); capacity 3 -> 1.
    const remPrev = await previewRemove(ev.id, admin.clerkUserId, {
      memberId: host.id,
      reason: "reduce_headcount",
    });
    expect(remPrev.hasReusedCharge).toBe(true);
    expect(remPrev.reversedSek).toBe(FEE);
    expect(remPrev.retainedSek).toBe(FEE);
    expect(remPrev.capacityBefore).toBe(3);
    expect(remPrev.capacityAfter).toBe(1);
    expect(remPrev.affectedSeats.map((s) => s.displayName)).toContain(
      "GuestOfRet (guest of Returning Host)",
    );

    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: host.id, reason: "reduce_headcount", expected: remPrev.expected },
    });
    expect(remRes.status).toBe(200);
    expect(await ledgerNet(ev.id, host.id)).toBe(FEE);
    const [evAfter] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evAfter?.capacity).toBe(1);
  });

  it("replays /roster/add and /roster/remove from booking_action after idempotency deletion, after endsAt, and with stuck responseBody=null claim", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const p1 = await makeMember(t.db, { displayName: "Player One" });
    const p2 = await makeMember(t.db, { displayName: "Player Two" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 3 });

    await send("PUT", `/events/${ev.id}/rsvp`, p1.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_1000));
    const addPrev = await previewAdd(ev.id, admin.clerkUserId, { memberId: p2.id });
    const addBody = { memberId: p2.id, expected: addPrev.expected };
    const addOk = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: addBody,
      key: "dur-add-1",
    });
    expect(addOk.status).toBe(200);

    const remPrev = await previewRemove(ev.id, admin.clerkUserId, {
      memberId: p1.id,
      reason: "reduce_headcount",
    });
    const remBody = { memberId: p1.id, reason: "reduce_headcount", expected: remPrev.expected };
    const remOk = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: remBody,
      key: "dur-rem-1",
    });
    expect(remOk.status).toBe(200);

    // Move clock past endsAt AND clear idempotency_record -> replay still recovers 200 (not 409 event_read_only).
    clock.set(new Date("2027-04-01T21:00:00Z"));
    await t.db.delete(idempotencyRecord);

    const addReplayAfterEnd = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: addBody,
      key: "dur-add-1",
    });
    expect(addReplayAfterEnd.status).toBe(200);
    expect(addReplayAfterEnd.headers.get("Idempotent-Replayed")).toBe("true");

    const remReplayAfterEnd = await send(
      "POST",
      `/events/${ev.id}/roster/remove`,
      admin.clerkUserId,
      { body: remBody, key: "dur-rem-1" },
    );
    expect(remReplayAfterEnd.status).toBe(200);
    expect(remReplayAfterEnd.headers.get("Idempotent-Replayed")).toBe("true");

    // Simulate stuck idempotency_record with responseBody=null -> recovers committed booking_action.
    const { sha256 } = await import("../core/idempotency");
    const addHash = await sha256(`POST\n/events/${ev.id}/roster/add\n${JSON.stringify(addBody)}`);
    const remHash = await sha256(
      `POST\n/events/${ev.id}/roster/remove\n${JSON.stringify(remBody)}`,
    );
    await t.db.insert(idempotencyRecord).values([
      {
        key: "dur-add-1",
        actorId: admin.id,
        route: "POST /api/v1/events/:id/roster/add",
        requestHash: addHash,
        responseBody: null,
        responseStatus: null,
        createdAt: clock.now(),
      },
      {
        key: "dur-rem-1",
        actorId: admin.id,
        route: "POST /api/v1/events/:id/roster/remove",
        requestHash: remHash,
        responseBody: null,
        responseStatus: null,
        createdAt: clock.now(),
      },
    ]);

    const addRecovered = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: addBody,
      key: "dur-add-1",
    });
    expect(addRecovered.status).toBe(200);
    expect(addRecovered.headers.get("Idempotent-Replayed")).toBe("true");

    const remRecovered = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: remBody,
      key: "dur-rem-1",
    });
    expect(remRecovered.status).toBe(200);
    expect(remRecovered.headers.get("Idempotent-Replayed")).toBe("true");

    // Uncommitted stuck claim with no booking_action row still returns 409 idempotency_key_in_progress.
    const uncommittedBody = { memberId: p2.id, expected: addPrev.expected };
    const uncommittedHash = await sha256(
      `POST\n/events/${ev.id}/roster/add\n${JSON.stringify(uncommittedBody)}`,
    );
    await t.db.insert(idempotencyRecord).values({
      key: "dur-add-uncommitted",
      actorId: admin.id,
      route: "POST /api/v1/events/:id/roster/add",
      requestHash: uncommittedHash,
      responseBody: null,
      responseStatus: null,
      createdAt: clock.now(),
    });
    const inProgress = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: uncommittedBody,
      key: "dur-add-uncommitted",
    });
    expect(inProgress.status).toBe(409);
    expect(await inProgress.json()).toMatchObject({ error: "idempotency_key_in_progress" });
  });

  it("final polish: enforces 403 before 409 refresh_required, rejects displacedOfferCount without displacedSeatIds, and returns 409 stale_action on waitlisted->confirmed remove without reason", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const outsider = await makeMember(t.db);
    const p1 = await makeMember(t.db);
    const { ev } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_fp_org",
      slug: "ser-fp-org",
      bookingPolicy: "v2",
      capacity: 4,
    });

    // 1. Unauthorized caller omitting X-Booking-Contract gets 403, not 409 refresh_required oracle.
    const unauthAdd = await send("POST", `/events/${ev.id}/roster/add`, outsider.clerkUserId, {
      body: { memberId: p1.id },
      contract: null,
    });
    expect(unauthAdd.status).toBe(403);
    const unauthRem = await send("POST", `/events/${ev.id}/roster/remove`, outsider.clerkUserId, {
      body: { memberId: p1.id },
      contract: null,
    });
    expect(unauthRem.status).toBe(403);

    // 2. displacedOfferCount > 0 without displacedSeatIds rejected with 400 invalid_body.
    const missingIds = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: {
        memberId: p1.id,
        overrideQueue: true,
        expected: { chargeSek: 120, finalCapacity: 4, displacedOfferCount: 1 },
      },
    });
    expect(missingIds.status).toBe(400);

    // 3. Stale remove (no reason) on a confirmed post-close seat returns 409 stale_action with live preview.
    await t.db
      .update(event)
      .set({ status: "closed", closedProcessedAt: new Date(T_CLOSE) })
      .where(eq(event.id, ev.id));
    clock.set(T_1000);
    await t.db.insert(rsvp).values({
      id: "rsv_fp_conf",
      eventId: ev.id,
      memberId: p1.id,
      status: "confirmed",
      tier: 2,
      requestedAt: clock.now(),
      confirmedAt: clock.now(),
    });
    const staleRem = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: p1.id },
    });
    expect(staleRem.status).toBe(409);
    const staleBody = await staleRem.json<{
      error: string;
      reason: string;
      preview: { reason: string } | null;
    }>();
    expect(staleBody.error).toBe("stale_action");
    expect(staleBody.reason).toBe("consequence_changed");
    expect(staleBody.preview?.reason).toBe("player_cancelled");

    // Also covers the UI race where RosterRemoveSheet sends reason: "simple" for a waitlisted->confirmed seat.
    const staleSimple = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: p1.id, reason: "simple" },
    });
    expect(staleSimple.status).toBe(409);
    const staleSimpleBody = await staleSimple.json<{
      error: string;
      reason: string;
      preview: { reason: string } | null;
    }>();
    expect(staleSimpleBody.error).toBe("stale_action");
    expect(staleSimpleBody.reason).toBe("consequence_changed");
    expect(staleSimpleBody.preview?.reason).toBe("player_cancelled");
  });

  it("S15.2: singleEventAccess adds uninvited player to one restricted-series date only (pre/post-close), exposes eventOnlyAccess, and blocks other dates/passes", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db, { displayName: "Captain Carl" });
    const invited = await makeMember(t.db, { displayName: "Invited Iris" });
    const eventOnly = await makeMember(t.db, { displayName: "EventOnly Eve" });
    const outsider = await makeMember(t.db, { displayName: "Outsider Otto" });

    await t.db.insert(term).values({
      id: "trm_rest",
      name: "Spring 2027",
      startsOn: "2027-01-01",
      endsOn: "2027-06-30",
      status: "open_for_passes",
    });
    await t.db.insert(series).values({
      id: "ser_rest",
      termId: "trm_rest",
      name: "Invite-Only Doubles",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "18:00",
      durationMin: 90,
      location: "Hall A",
      capacity: 8,
      passPrice: 1000,
      adhocFee: FEE,
      maxGuestsDefault: 0,
      rsvpCloseOffsetMin: 540,
      shareSlug: "ser-rest-slug",
      passCap: 8,
      accessMode: "restricted",
    });
    await t.db.insert(seriesCaptain).values({ seriesId: "ser_rest", memberId: captain.id });
    await t.db.insert(seriesInvitedMember).values({ seriesId: "ser_rest", memberId: invited.id });

    const ev1 = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_rest",
        kind: "series",
        createdBy: admin.id,
        title: "Invite-Only Week 1",
        format: "Mixed Doubles",
        startsAt: new Date(T_STARTS),
        endsAt: new Date(T_ENDS),
        location: "Hall A",
        capacity: 8,
        adhocFee: FEE,
        maxGuestsPerMember: 0,
        rsvpCloseAt: new Date(T_CLOSE),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );
    const ev2 = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_rest",
        kind: "series",
        createdBy: admin.id,
        title: "Invite-Only Week 2",
        format: "Mixed Doubles",
        startsAt: new Date("2027-04-08T18:00:00Z"),
        endsAt: new Date("2027-04-08T19:30:00Z"),
        location: "Hall A",
        capacity: 8,
        adhocFee: FEE,
        maxGuestsPerMember: 0,
        rsvpCloseAt: new Date("2027-04-08T09:00:00Z"),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );

    // Without singleEventAccess: true, preview & add reject uninvited member with 403 not_eligible.
    const deniedPrev = await send(
      "POST",
      `/events/${ev1.id}/roster/add/preview`,
      captain.clerkUserId,
      {
        body: { memberId: eventOnly.id },
      },
    );
    expect(deniedPrev.status).toBe(403);
    const deniedAdd = await send("POST", `/events/${ev1.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: eventOnly.id },
    });
    expect(deniedAdd.status).toBe(403);

    // Restricted one-off event rejects singleEventAccess: true (keeps S15.1 one-off audiences intact).
    const oneoff = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Members Only One-Off",
        format: "Open",
        startsAt: new Date(T_STARTS),
        endsAt: new Date(T_ENDS),
        capacity: 8,
        adhocFee: FEE,
        maxGuestsPerMember: 0,
        rsvpCloseAt: new Date(T_CLOSE),
        allocationMode: "tiered",
        audienceKind: "members",
        eligibleMemberIds: [invited.id],
        bookingPolicy: "v2",
      },
    );
    const oneoffDenied = await send(
      "POST",
      `/events/${oneoff.id}/roster/add/preview`,
      admin.clerkUserId,
      { body: { memberId: eventOnly.id, singleEventAccess: true } },
    );
    expect(oneoffDenied.status).toBe(403);

    // Pre-close preview & add with singleEventAccess: true adds tiered request without writing series_invited_member.
    const prePrev = await send(
      "POST",
      `/events/${ev1.id}/roster/add/preview`,
      captain.clerkUserId,
      {
        body: { memberId: eventOnly.id, singleEventAccess: true },
      },
    );
    expect(prePrev.status).toBe(200);
    const prePrevBody = await prePrev.json<{
      preview: { singleEventAccess: boolean; eventStatus: string };
    }>();
    expect(prePrevBody.preview).toMatchObject({
      singleEventAccess: true,
      eventStatus: "scheduled",
    });

    const preAdd = await send("POST", `/events/${ev1.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: eventOnly.id, singleEventAccess: true },
    });
    expect(preAdd.status).toBe(200);
    const preAddBody = await preAdd.json<{ rsvp: { status: string; tier: number } }>();
    expect(preAddBody.rsvp).toMatchObject({ status: "requested", tier: 2 });

    // Never writes to series_invited_member; eventOnly still cannot see week 2 or pass offers.
    const invites = await t.db
      .select()
      .from(seriesInvitedMember)
      .where(eq(seriesInvitedMember.seriesId, "ser_rest"));
    expect(invites.map((i) => i.memberId)).toEqual([invited.id]);

    expect((await send("GET", `/events/${ev2.id}`, eventOnly.clerkUserId)).status).toBe(403);
    const offers = await listOffersAndPasses(
      t.db,
      { id: eventOnly.id, role: "member", status: "active", seriesIds: [] },
      clock,
    );
    expect(offers.offers).toHaveLength(0);
    const invitedOffers = await listOffersAndPasses(
      t.db,
      { id: invited.id, role: "member", status: "active", seriesIds: [] },
      clock,
    );
    expect(invitedOffers.offers[0]).toMatchObject({
      seriesId: "ser_rest",
      accessMode: "restricted",
    });

    // Event detail DTO exposes seriesAccessMode and viewer.eventOnlyAccess accurately.
    const evOnlyDetail = await send(
      "GET",
      `/events/by-slug/${ev1.shareSlug}`,
      eventOnly.clerkUserId,
    );
    expect(evOnlyDetail.status).toBe(200);
    expect(await evOnlyDetail.json()).toMatchObject({
      event: { seriesAccessMode: "restricted" },
      viewer: { canManage: false, canSeeAttendees: true, eventOnlyAccess: true },
    });

    const invitedDetail = await send("GET", `/events/${ev1.id}`, invited.clerkUserId);
    expect(await invitedDetail.json()).toMatchObject({
      event: { seriesAccessMode: "restricted" },
      viewer: { canManage: false, canSeeAttendees: true, eventOnlyAccess: false },
    });

    const nextSeriesDetail = await send(
      "GET",
      "/series/by-slug/ser-rest-slug/next",
      eventOnly.clerkUserId,
    );
    expect(nextSeriesDetail.status).toBe(200);
    expect(await nextSeriesDetail.json()).toMatchObject({
      event: { seriesAccessMode: "restricted" },
      viewer: { eventOnlyAccess: true },
    });

    // Post-close singleEventAccess add confirms & charges drop-in, and audits singleEventAccess: true.
    clock.set(T_1000);
    const postPrev = await send(
      "POST",
      `/events/${ev1.id}/roster/add/preview`,
      captain.clerkUserId,
      {
        body: { memberId: outsider.id, singleEventAccess: true },
      },
    );
    expect(postPrev.status).toBe(200);
    const postPrevBody = await postPrev.json<{
      preview: { singleEventAccess: boolean; chargeSek: number; expected: unknown };
    }>();
    expect(postPrevBody.preview.singleEventAccess).toBe(true);
    expect(postPrevBody.preview.chargeSek).toBe(FEE);

    const postAdd = await send("POST", `/events/${ev1.id}/roster/add`, captain.clerkUserId, {
      body: {
        memberId: outsider.id,
        singleEventAccess: true,
        expected: postPrevBody.preview.expected,
      },
    });
    expect(postAdd.status).toBe(200);

    const addAudits = await t.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "event.roster_add"), eq(auditLog.entityId, ev1.id)));
    expect(addAudits.some((a) => (a.after ?? "").includes('"singleEventAccess":true'))).toBe(true);
  });

  it("S15.2: preview-before-close confirmed after close returns 409 stale_action with new closed preview, and final event-only cancel revokes event access while preserving attendance history", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db);
    const lateMember = await makeMember(t.db);
    const preCancelPlayer = await makeMember(t.db);
    const postCancelPlayer = await makeMember(t.db);
    const { ev } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_rest_2",
      slug: "ser-rest-2",
      accessMode: "restricted",
      capacity: 8,
      adhocFee: FEE,
    });
    await t.db.insert(seriesCaptain).values({ seriesId: "ser_rest_2", memberId: captain.id });

    // 1. Pre-close add for preCancelPlayer, then preCancelPlayer self-cancels before close.
    const addPre = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: preCancelPlayer.id, singleEventAccess: true },
    });
    expect(addPre.status).toBe(200);
    expect((await send("GET", `/events/${ev.id}`, preCancelPlayer.clerkUserId)).status).toBe(200);

    const delPre = await send("DELETE", `/events/${ev.id}/rsvp`, preCancelPlayer.clerkUserId);
    expect(delPre.status).toBe(200);
    const deniedAfterPre = await send("GET", `/events/${ev.id}`, preCancelPlayer.clerkUserId);
    expect(deniedAfterPre.status).toBe(403);
    expect(await deniedAfterPre.json()).toMatchObject({ error: "not_eligible" });
    const preHist = await send("GET", "/me/attendance", preCancelPlayer.clerkUserId);
    expect(preHist.status).toBe(200);
    expect(await preHist.json()).toMatchObject({
      items: [{ eventId: ev.id, rsvp: { status: "cancelled" }, netChargedSek: 0 }],
    });

    // 2. Add postCancelPlayer pre-close, preview lateMember pre-close, then advance past rsvpCloseAt.
    await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: postCancelPlayer.id, singleEventAccess: true },
    });
    const preClosePrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add/preview`,
      captain.clerkUserId,
      { body: { memberId: lateMember.id, singleEventAccess: true } },
    );
    expect(preClosePrevRes.status).toBe(200);
    const preClosePrev = (await preClosePrevRes.json<AddPreviewBody>()).preview;
    expect(preClosePrev.eventStatus).toBe("scheduled");
    expect(preClosePrev.expected.chargeSek).toBe(0);

    // Cross rsvpCloseAt between preview and confirm -> 409 stale_action with new closed preview (not 400).
    clock.set(new Date(T_1000));
    const staleSubmit = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: {
        memberId: lateMember.id,
        singleEventAccess: true,
        expected: preClosePrev.expected,
      },
    });
    expect(staleSubmit.status).toBe(409);
    const staleBody = await staleSubmit.json<{
      error: string;
      preview: AddPreviewBody["preview"];
    }>();
    expect(staleBody.error).toBe("stale_action");
    expect(staleBody.preview).toMatchObject({
      eventStatus: "closed",
      chargeSek: FEE,
    });

    // Confirming with the refreshed closed preview succeeds.
    const confirmedSubmit = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: {
        memberId: lateMember.id,
        singleEventAccess: true,
        expected: staleBody.preview.expected,
      },
    });
    expect(confirmedSubmit.status).toBe(200);

    // 3. Post-close event-only player late-cancels -> 403 not_eligible on event, history + charge retained.
    const lateCancel = await send(
      "POST",
      `/events/${ev.id}/rsvp/late-cancel`,
      postCancelPlayer.clerkUserId,
      { body: { action: "late_cancel", expectedFreeCancel: false } },
    );
    expect(lateCancel.status).toBe(200);
    const deniedAfterPost = await send("GET", `/events/${ev.id}`, postCancelPlayer.clerkUserId);
    expect(deniedAfterPost.status).toBe(403);
    expect(await deniedAfterPost.json()).toMatchObject({ error: "not_eligible" });
    const postHist = await send("GET", "/me/attendance", postCancelPlayer.clerkUserId);
    expect(postHist.status).toBe(200);
    expect(await postHist.json()).toMatchObject({
      items: [{ eventId: ev.id, rsvp: { status: "late_cancelled" }, netChargedSek: FEE }],
    });
  });

  it("B-2: removed captain with stale actor.seriesIds is rejected (403) across organizer/capacity/eventchange/attendance mutators and serializes on series lock for legacy events", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db);
    const player = await makeMember(t.db);
    const { ev: legacyEv } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_b2_leg",
      slug: "ser-b2-leg",
      bookingPolicy: "legacy",
      capacity: 6,
      adhocFee: 0,
    });
    const { ev: v2Ev } = await seedSeriesEvent(admin.id, {
      seriesId: "ser_b2_v2",
      slug: "ser-b2-v2",
      bookingPolicy: "v2",
      capacity: 6,
      adhocFee: FEE,
    });

    await t.db.insert(rsvp).values({
      id: "rsv_b2_existing",
      eventId: v2Ev.id,
      memberId: player.id,
      status: "requested",
      tier: 2,
      requestedAt: new Date(T_SETUP),
    });

    // Captain is NOT in series_captain, yet caller passes stale actor.seriesIds!
    const staleLegacyCaptain = {
      id: captain.id,
      role: "member" as const,
      status: "active" as const,
      seriesIds: ["ser_b2_leg", "ser_b2_v2"],
    };
    const og = new FakePublishOg();

    for (const ev of [legacyEv, v2Ev]) {
      expect(
        await organizerAddMember(t.db, clock, prepaid, {
          eventId: ev.id,
          actor: staleLegacyCaptain,
          memberId: player.id,
        }),
      ).toMatchObject({ ok: false, error: "forbidden" });
      expect(
        await organizerRemoveMember(t.db, clock, {
          eventId: ev.id,
          actor: staleLegacyCaptain,
          memberId: player.id,
        }),
      ).toMatchObject({ ok: false, error: "forbidden" });
      expect(
        await changeEventCapacity(t.db, clock, {
          eventId: ev.id,
          actor: staleLegacyCaptain,
          capacity: 8,
          override: false,
        }),
      ).toMatchObject({ ok: false, error: "forbidden" });
      expect(
        await updateEventDetails(t.db, clock, {
          eventId: ev.id,
          actor: staleLegacyCaptain,
          patch: { location: "Stale" },
          publishOg: og,
        }),
      ).toMatchObject({ ok: false, error: "forbidden" });
      expect(
        await cancelEvent(t.db, clock, {
          eventId: ev.id,
          actor: staleLegacyCaptain,
          publishOg: og,
        }),
      ).toMatchObject({ ok: false, error: "forbidden" });
      expect(
        await putAttendance(t.db, clock, ev.id, staleLegacyCaptain, { rsvps: [], guests: [] }),
      ).toMatchObject({ ok: false, error: "forbidden" });
    }
    expect(og.calls).toHaveLength(0);

    // Real concurrent race: captain IS in series_captain on legacy series, another tx locks series
    // FOR UPDATE and deletes the captain row, while organizerAddMember starts concurrently.
    await t.db.insert(seriesCaptain).values({ seriesId: "ser_b2_leg", memberId: captain.id });
    let addPromise!: ReturnType<typeof organizerAddMember>;
    await t.db.transaction(async (tx) => {
      await tx
        .select({ id: series.id })
        .from(series)
        .where(eq(series.id, "ser_b2_leg"))
        .for("update");
      await tx.delete(seriesCaptain).where(eq(seriesCaptain.seriesId, "ser_b2_leg"));

      addPromise = organizerAddMember(t.db, clock, prepaid, {
        eventId: legacyEv.id,
        actor: staleLegacyCaptain,
        memberId: player.id,
      });
      await waitForBlockedTransaction(tx);
    });
    const raceResult = await addPromise;
    expect(raceResult).toEqual({ ok: false, error: "forbidden" });

    const rsvpsAfter = await t.db.select().from(rsvp).where(eq(rsvp.eventId, legacyEv.id));
    expect(rsvpsAfter).toHaveLength(0);
  });
});
