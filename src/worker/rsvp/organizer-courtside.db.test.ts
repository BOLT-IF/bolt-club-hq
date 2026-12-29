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
  pass,
  rsvp,
  series,
  seriesCaptain,
  term,
} from "../../../db/schema";
import attendanceRoutes from "../attendance/routes";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { sha256 } from "../core/idempotency";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import { requestIdMiddleware } from "../ops/logging";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { closeEvent } from "./close";
import { BOOKING_CONTRACT_HEADER } from "./contracts";
import { configureRsvpDeps } from "./deps";
import rsvpRoutes from "./routes";

const T_SETUP = "2027-05-01T08:00:00Z";
const T_CLOSE = "2027-05-01T09:00:00Z";
const T_1000 = "2027-05-01T10:00:00Z";
const T_STARTS = "2027-05-01T18:00:00Z";
const T_AFTER_START = "2027-05-01T18:30:00Z";
const T_ENDS = "2027-05-01T19:30:00Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const FEE = 95;
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

interface AddMemberPreviewDto {
  preview: {
    policy: "v2" | "legacy";
    eventStatus: string;
    chargeSek: number;
    currentConfirmed: number;
    currentCapacity: number;
    finalConfirmed: number;
    finalCapacity: number;
    isFull: boolean;
    requiresCapacityBump: boolean;
    requiresWaiterClaim: boolean;
    closedTerm: boolean;
    expected: {
      chargeSek: number;
      currentCapacity?: number;
      finalCapacity: number;
      displacedOfferCount: number;
      displacedSeatIds: string[];
      currentConfirmed: number;
    };
  };
}

interface AddGuestPreviewDto {
  preview: {
    policy: "v2" | "legacy";
    eventStatus: string;
    guestName: string;
    payerMemberId: string;
    payerDisplayName: string;
    payerHasRsvp: boolean;
    chargeSek: number;
    currentConfirmed: number;
    currentCapacity: number;
    isFull: boolean;
    finalConfirmed: number;
    finalCapacity: number;
    requiresCapacityBump: boolean;
    beforeStart: boolean;
    closedTerm: boolean;
    eligibleQueueCount: number;
    requiresOverride: boolean;
    displacedOfferCount: number;
    displacedSeats: Array<{ seatId: string; kind: "member" | "guest"; displayName: string }>;
    expected: {
      chargeSek: number;
      currentCapacity: number;
      finalCapacity: number;
      currentConfirmed: number;
      displacedOfferCount: number;
      displacedSeatIds: string[];
    };
  };
}

describe("S16.2 court-side add-guest, capacity bump, authority windows & closed term (C02, C03)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/api/v1", rsvpRoutes)
      .route("/api/v1", attendanceRoutes);

  const send = async (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string; contract?: string | null } = {},
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (opts.contract !== null) {
      headers[BOOKING_CONTRACT_HEADER] = opts.contract ?? "2";
    }
    if (method !== "GET" && !path.endsWith("/preview")) {
      headers["Idempotency-Key"] = opts.key ?? `s162-k-${String(++keySeq)}`;
    }
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    return app().request(
      `/api/v1${path}`,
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
      termId?: string;
      termStatus?: "active" | "closed";
      seriesId?: string;
      slug?: string;
      capacity?: number;
      adhocFee?: number;
      maxGuestsPerMember?: number;
      bookingPolicy?: "v2" | "legacy";
      accessMode?: "open" | "restricted";
    } = {},
  ) {
    const termId = opts.termId ?? "trm_s162";
    const serId = opts.seriesId ?? "ser_s162";
    await t.db
      .insert(term)
      .values({
        id: termId,
        name: "Spring 2027",
        startsOn: "2027-01-01",
        endsOn: "2027-06-30",
        status: opts.termStatus ?? "active",
      })
      .onConflictDoNothing();
    await t.db
      .insert(series)
      .values({
        id: serId,
        termId,
        name: "Thursday Courtside",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "18:00",
        durationMin: 90,
        location: "Hall A",
        capacity: opts.capacity ?? 8,
        passPrice: 1000,
        adhocFee: opts.adhocFee ?? FEE,
        maxGuestsDefault: opts.maxGuestsPerMember ?? 0,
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
        title: "Thursday Courtside #1",
        format: "Mixed Doubles",
        startsAt: new Date(T_STARTS),
        endsAt: new Date(T_ENDS),
        location: "Hall A",
        capacity: opts.capacity ?? 8,
        adhocFee: opts.adhocFee ?? FEE,
        maxGuestsPerMember: opts.maxGuestsPerMember ?? 0,
        rsvpCloseAt: new Date(T_CLOSE),
        allocationMode: "tiered",
        createdBy: adminId,
        bookingPolicy: opts.bookingPolicy ?? "v2",
      },
    );
    return { termId, seriesId: serId, ev };
  }

  async function fillEventWithConfirmedMembers(eventId: string, count: number) {
    const players = [];
    for (let i = 0; i < count; i++) {
      const m = await makeMember(t.db, { displayName: `Player ${String(i + 1)}` });
      players.push(m);
      const res = await send("PUT", `/events/${eventId}/rsvp`, m.clerkUserId, {
        body: { guests: [] },
      });
      expect(res.status).toBe(200);
    }
    return players;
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

  it("C02: two captains racing capacity bump 8 -> 9 on /roster/add-guest produce one 200 (cap 9) and one 409 stale_action (9 -> 10), never 10", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const cap1 = await makeMember(t.db, { displayName: "Captain One" });
    const cap2 = await makeMember(t.db, { displayName: "Captain Two" });
    const payer1 = await makeMember(t.db, { displayName: "Payer One" });
    const payer2 = await makeMember(t.db, { displayName: "Payer Two" });
    const { seriesId, ev } = await seedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesCaptain).values([
      { seriesId, memberId: cap1.id },
      { seriesId, memberId: cap2.id },
    ]);

    await fillEventWithConfirmedMembers(ev.id, 8);
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_AFTER_START));
    const p1Res = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      cap1.clerkUserId,
      {
        body: { hostMemberId: payer1.id, guestName: "Walkin A", bumpCapacity: true },
      },
    );
    const p2Res = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      cap2.clerkUserId,
      {
        body: { hostMemberId: payer2.id, guestName: "Walkin B", bumpCapacity: true },
      },
    );
    expect(p1Res.status).toBe(200);
    expect(p2Res.status).toBe(200);
    const prev1 = (await p1Res.json<AddGuestPreviewDto>()).preview;
    const prev2 = (await p2Res.json<AddGuestPreviewDto>()).preview;
    expect(prev1).toMatchObject({
      isFull: true,
      currentConfirmed: 8,
      currentCapacity: 8,
      finalCapacity: 9,
      requiresCapacityBump: true,
    });

    const [r1, r2] = await Promise.all([
      send("POST", `/events/${ev.id}/roster/add-guest`, cap1.clerkUserId, {
        body: {
          hostMemberId: payer1.id,
          guestName: "Walkin A",
          bumpCapacity: true,
          expected: prev1.expected,
        },
        key: "race-guest-1",
      }),
      send("POST", `/events/${ev.id}/roster/add-guest`, cap2.clerkUserId, {
        body: {
          hostMemberId: payer2.id,
          guestName: "Walkin B",
          bumpCapacity: true,
          expected: prev2.expected,
        },
        key: "race-guest-2",
      }),
    ]);

    const sorted = [r1, r2].sort((a, b) => a.status - b.status);
    expect(sorted.map((r) => r.status)).toEqual([200, 409]);

    const winBody = await sorted[0]!.json<{ capacityBefore: number; capacityAfter: number }>();
    expect(winBody).toMatchObject({ capacityBefore: 8, capacityAfter: 9 });

    const loseBody = await sorted[1]!.json<{
      error: string;
      reason: string;
      preview: AddGuestPreviewDto["preview"];
    }>();
    expect(loseBody.error).toBe("stale_action");
    expect(loseBody.preview).toMatchObject({
      currentCapacity: 9,
      finalCapacity: 10,
      currentConfirmed: 9,
      requiresCapacityBump: true,
    });

    const [evRow] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evRow?.capacity).toBe(9);
    const confirmedGuests = await t.db
      .select()
      .from(guest)
      .where(and(eq(guest.eventId, ev.id), eq(guest.status, "confirmed")));
    expect(confirmedGuests).toHaveLength(1);
  });

  it("C02: two captains racing capacity bump 8 -> 9 on /roster/add produce one 200 (cap 9) and one 409 stale_action (9 -> 10), never 10", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const cap1 = await makeMember(t.db, { displayName: "Captain One" });
    const cap2 = await makeMember(t.db, { displayName: "Captain Two" });
    const m1 = await makeMember(t.db, { displayName: "Late Member 1" });
    const m2 = await makeMember(t.db, { displayName: "Late Member 2" });
    const { seriesId, ev } = await seedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesCaptain).values([
      { seriesId, memberId: cap1.id },
      { seriesId, memberId: cap2.id },
    ]);

    await fillEventWithConfirmedMembers(ev.id, 8);
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_AFTER_START));
    const p1Res = await send("POST", `/events/${ev.id}/roster/add/preview`, cap1.clerkUserId, {
      body: { memberId: m1.id, bumpCapacity: true },
    });
    const p2Res = await send("POST", `/events/${ev.id}/roster/add/preview`, cap2.clerkUserId, {
      body: { memberId: m2.id, bumpCapacity: true },
    });
    expect(p1Res.status).toBe(200);
    expect(p2Res.status).toBe(200);
    const prev1 = (await p1Res.json<AddMemberPreviewDto>()).preview;
    const prev2 = (await p2Res.json<AddMemberPreviewDto>()).preview;
    expect(prev1).toMatchObject({
      isFull: true,
      currentCapacity: 8,
      finalCapacity: 9,
      requiresCapacityBump: true,
    });

    // Without bumpCapacity: true -> still 409 event_full and capacity stays 8.
    const noBump = await send("POST", `/events/${ev.id}/roster/add`, cap1.clerkUserId, {
      body: { memberId: m1.id, expected: prev1.expected },
    });
    expect(noBump.status).toBe(409);
    expect(await noBump.json()).toMatchObject({ error: "event_full" });

    const [r1, r2] = await Promise.all([
      send("POST", `/events/${ev.id}/roster/add`, cap1.clerkUserId, {
        body: { memberId: m1.id, bumpCapacity: true, expected: prev1.expected },
        key: "race-mem-1",
      }),
      send("POST", `/events/${ev.id}/roster/add`, cap2.clerkUserId, {
        body: { memberId: m2.id, bumpCapacity: true, expected: prev2.expected },
        key: "race-mem-2",
      }),
    ]);

    const sorted = [r1, r2].sort((a, b) => a.status - b.status);
    expect(sorted.map((r) => r.status)).toEqual([200, 409]);

    const loseBody = await sorted[1]!.json<{
      error: string;
      preview: AddMemberPreviewDto["preview"];
    }>();
    expect(loseBody.error).toBe("stale_action");
    expect(loseBody.preview).toMatchObject({
      currentCapacity: 9,
      finalCapacity: 10,
      currentConfirmed: 9,
      requiresCapacityBump: true,
    });

    const [evRow] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evRow?.capacity).toBe(9);
  });

  it("C02: lost-response retry on /roster/add-guest recovers past endsAt+7d & after idempotency deletion, creates 1 guest/charge/notice/bump, and rejects mismatched payload", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db, { displayName: "Captain Kai" });
    const payer = await makeMember(t.db, { displayName: "Absent Payer" });
    const { seriesId, ev } = await seedSeriesEvent(admin.id, { capacity: 1 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    await fillEventWithConfirmedMembers(ev.id, 1);

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_AFTER_START));
    const prevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      captain.clerkUserId,
      { body: { hostMemberId: payer.id, guestName: "Secret Guest Name", bumpCapacity: true } },
    );
    expect(prevRes.status).toBe(200);
    const prev = (await prevRes.json<AddGuestPreviewDto>()).preview;
    const submitBody = {
      hostMemberId: payer.id,
      guestName: "Secret Guest Name",
      bumpCapacity: true,
      expected: prev.expected,
    };

    const first = await send("POST", `/events/${ev.id}/roster/add-guest`, captain.clerkUserId, {
      body: submitBody,
      key: "lost-guest-1",
    });
    expect(first.status).toBe(200);
    const firstJson = await first.json<{
      guest: { id: string; hostMemberId: string; status: string };
      chargedSek: number;
      capacityBefore: number;
      capacityAfter: number;
    }>();
    expect(firstJson).toMatchObject({
      guest: { hostMemberId: payer.id, status: "confirmed" },
      chargedSek: FEE,
      capacityBefore: 1,
      capacityAfter: 2,
    });

    // Advance past endsAt + 7 days and delete idempotency_record -> replay still recovers!
    clock.set(new Date(new Date(T_ENDS).getTime() + 8 * DAY_MS));
    await t.db.delete(idempotencyRecord);

    const replay1 = await send("POST", `/events/${ev.id}/roster/add-guest`, captain.clerkUserId, {
      body: submitBody,
      key: "lost-guest-1",
    });
    expect(replay1.status).toBe(200);
    expect(replay1.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await replay1.json()).toEqual(firstJson);

    // Stuck idempotency_record (responseBody: null) also recovers from booking_action.
    const reqHash = await sha256(
      `POST\n/api/v1/events/${ev.id}/roster/add-guest\n${JSON.stringify(submitBody)}`,
    );
    await t.db.insert(idempotencyRecord).values({
      key: "lost-guest-1",
      actorId: captain.id,
      route: "POST /api/v1/events/:id/roster/add-guest",
      requestHash: reqHash,
      responseBody: null,
      responseStatus: null,
      createdAt: clock.now(),
    });
    const replay2 = await send("POST", `/events/${ev.id}/roster/add-guest`, captain.clerkUserId, {
      body: submitBody,
      key: "lost-guest-1",
    });
    expect(replay2.status).toBe(200);
    expect(replay2.headers.get("Idempotent-Replayed")).toBe("true");

    // Reusing the key with different payload -> 409 idempotency_key_payload_mismatch.
    await t.db.delete(idempotencyRecord);
    const mismatch = await send("POST", `/events/${ev.id}/roster/add-guest`, captain.clerkUserId, {
      body: { ...submitBody, guestName: "Different Name" },
      key: "lost-guest-1",
    });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ error: "idempotency_key_payload_mismatch" });

    expect(await t.db.select().from(guest).where(eq(guest.eventId, ev.id))).toHaveLength(1);
    expect(
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, payer.id)),
    ).toHaveLength(1);
    expect(
      await t.db.select().from(notification).where(eq(notification.memberId, payer.id)),
    ).toHaveLength(1);
    const [evRow] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evRow?.capacity).toBe(2);
  });

  it("C02: retry after admin_correction returns original recorded result without recreating guest or re-charging", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Ada" });
    const payer = await makeMember(t.db, { displayName: "Payer Pat" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 4 });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_AFTER_START));
    const addPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      admin.clerkUserId,
      { body: { hostMemberId: payer.id, guestName: "Wrong Guest" } },
    );
    const addPrev = (await addPrevRes.json<AddGuestPreviewDto>()).preview;
    const addBody = {
      hostMemberId: payer.id,
      guestName: "Wrong Guest",
      expected: addPrev.expected,
    };
    const addRes = await send("POST", `/events/${ev.id}/roster/add-guest`, admin.clerkUserId, {
      body: addBody,
      key: "corr-add-guest-1",
    });
    expect(addRes.status).toBe(200);
    const addJson = await addRes.json<{
      guest: { id: string; hostMemberId: string; status: string };
      chargedSek: number;
      capacityBefore: number;
      capacityAfter: number;
    }>();

    // Admin corrects/removes the guest.
    const remPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      { body: { memberId: payer.id, guestId: addJson.guest.id, reason: "admin_correction" } },
    );
    expect(remPrevRes.status).toBe(200);
    const remPrev = (await remPrevRes.json<{ preview: { expected: unknown } }>()).preview;

    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: payer.id,
        guestId: addJson.guest.id,
        reason: "admin_correction",
        note: "Wrong guest added",
        expected: remPrev.expected,
      },
    });
    expect(remRes.status).toBe(200);

    // Replay original add-guest key -> 200 Idempotent-Replayed, does NOT recreate or re-charge!
    const replay = await send("POST", `/events/${ev.id}/roster/add-guest`, admin.clerkUserId, {
      body: addBody,
      key: "corr-add-guest-1",
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    const replayJson = await replay.json<{
      guest: { id: string; hostMemberId: string; status: string };
      chargedSek: number;
      capacityBefore: number;
      capacityAfter: number;
    }>();
    expect(replayJson.guest.id).toBe(addJson.guest.id);
    expect(replayJson.guest.hostMemberId).toBe(payer.id);
    expect(replayJson.chargedSek).toBe(FEE);
    expect(replayJson.capacityBefore).toBe(4);
    expect(replayJson.capacityAfter).toBe(4);

    const guests = await t.db.select().from(guest).where(eq(guest.eventId, ev.id));
    expect(guests).toHaveLength(1);
    expect(guests[0]?.status).toBe("cancelled");

    const ledger = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, payer.id));
    expect(ledger.reduce((s, r) => s + r.amountSek, 0)).toBe(0);
    expect(ledger).toHaveLength(2); // 1 charge + 1 reversal
  });

  it("C02: two intentional same-name guests ('Ravi', 'Ravi') succeed with distinct IDs and charges", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db, { displayName: "Host Ravi" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 4 });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_AFTER_START));
    const p1 = (
      await (
        await send("POST", `/events/${ev.id}/roster/add-guest/preview`, admin.clerkUserId, {
          body: { hostMemberId: payer.id, guestName: "Ravi" },
        })
      ).json<AddGuestPreviewDto>()
    ).preview;
    const g1 = await send("POST", `/events/${ev.id}/roster/add-guest`, admin.clerkUserId, {
      body: { hostMemberId: payer.id, guestName: "Ravi", expected: p1.expected },
      key: "ravi-1",
    });
    expect(g1.status).toBe(200);

    const p2 = (
      await (
        await send("POST", `/events/${ev.id}/roster/add-guest/preview`, admin.clerkUserId, {
          body: { hostMemberId: payer.id, guestName: "Ravi" },
        })
      ).json<AddGuestPreviewDto>()
    ).preview;
    const g2 = await send("POST", `/events/${ev.id}/roster/add-guest`, admin.clerkUserId, {
      body: { hostMemberId: payer.id, guestName: "Ravi", expected: p2.expected },
      key: "ravi-2",
    });
    expect(g2.status).toBe(200);

    const j1 = await g1.json<{ guest: { id: string } }>();
    const j2 = await g2.json<{ guest: { id: string } }>();
    expect(j1.guest.id).not.toBe(j2.guest.id);

    const rows = await t.db.select().from(guest).where(eq(guest.eventId, ev.id));
    expect(rows).toHaveLength(2);
    const ledger = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, payer.id));
    expect(ledger.filter((e) => e.kind === "charge")).toHaveLength(2);
    expect(ledger.reduce((s, r) => s + r.amountSek, 0)).toBe(2 * FEE);
  });

  it("C02: supports absent & playing payers on restricted series (maxGuestsPerMember=0), notifies with contact name, and stores NO guestName PII in booking_action/audit_log/idempotency_record/HTTP response", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Alice" });
    const captain = await makeMember(t.db, { displayName: "Captain Carla" });
    const absentPayer = await makeMember(t.db, { displayName: "Absent Payer" });
    const playingPayer = await makeMember(t.db, { displayName: "Playing Payer" });

    const { seriesId, ev } = await seedSeriesEvent(admin.id, {
      capacity: 6,
      maxGuestsPerMember: 0,
      accessMode: "restricted",
    });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    // Even a pass on the series does NOT cover a guest.
    await t.db.insert(pass).values({
      id: "pas_absent",
      memberId: absentPayer.id,
      seriesId,
      priceCharged: 1000,
      eventsCovered: 10,
      status: "active",
    });
    prepaid.markPrepaid(absentPayer.id, ev.id);

    // Playing payer has an active RSVP; absent payer has NO RSVP and NO series invite.
    await t.db.insert(rsvp).values({
      id: "rsvp_playing",
      eventId: ev.id,
      memberId: playingPayer.id,
      status: "confirmed",
      tier: 2,
      requestedAt: new Date(T_SETUP),
      confirmedAt: new Date(T_SETUP),
    });

    // Scheduled event rejects add-guest with 409 rsvp_not_closed.
    const preCloseRes = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      captain.clerkUserId,
      { body: { hostMemberId: absentPayer.id, guestName: "Too Early" } },
    );
    expect(preCloseRes.status).toBe(409);
    expect(await preCloseRes.json()).toMatchObject({ error: "rsvp_not_closed" });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);
    clock.set(new Date(T_AFTER_START));

    // Absent payer preview & add
    const absPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      captain.clerkUserId,
      { body: { hostMemberId: absentPayer.id, guestName: "Classified Name One" } },
    );
    expect(absPrevRes.status).toBe(200);
    const absPrev = (await absPrevRes.json<AddGuestPreviewDto>()).preview;
    expect(absPrev.payerHasRsvp).toBe(false);
    expect(absPrev.chargeSek).toBe(FEE);

    const absAddRes = await send("POST", `/events/${ev.id}/roster/add-guest`, captain.clerkUserId, {
      body: {
        hostMemberId: absentPayer.id,
        guestName: "Classified Name One",
        expected: absPrev.expected,
      },
    });
    expect(absAddRes.status).toBe(200);
    const absAddText = await absAddRes.clone().text();
    expect(absAddText).not.toContain("Classified Name One");

    // Playing payer preview & add
    const playPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      admin.clerkUserId,
      { body: { hostMemberId: playingPayer.id, guestName: "Classified Name Two" } },
    );
    expect(playPrevRes.status).toBe(200);
    const playPrev = (await playPrevRes.json<AddGuestPreviewDto>()).preview;
    expect(playPrev.payerHasRsvp).toBe(true);
    expect(playPrev.chargeSek).toBe(FEE);

    const playAddRes = await send("POST", `/events/${ev.id}/roster/add-guest`, admin.clerkUserId, {
      body: {
        hostMemberId: playingPayer.id,
        guestName: "Classified Name Two",
        expected: playPrev.expected,
      },
    });
    expect(playAddRes.status).toBe(200);
    const playAddText = await playAddRes.clone().text();
    expect(playAddText).not.toContain("Classified Name Two");

    // Immediate payer notification contains actor displayName, guestName, chargeSek, and live captain contact name.
    const absNotes = await t.db
      .select()
      .from(notification)
      .where(eq(notification.memberId, absentPayer.id));
    expect(absNotes).toHaveLength(1);
    expect(absNotes[0]?.body).toContain("Captain Carla");
    expect(absNotes[0]?.body).toContain("Classified Name One");
    expect(absNotes[0]?.body).toContain(String(FEE));

    // Zero guestName PII in booking_action, audit_log, idempotency_record.
    const actions = await t.db.select().from(bookingAction).where(eq(bookingAction.eventId, ev.id));
    expect(actions.length).toBeGreaterThanOrEqual(2);
    for (const a of actions) {
      const s = JSON.stringify(a.responseJson);
      expect(s).not.toContain("Classified Name One");
      expect(s).not.toContain("Classified Name Two");
    }
    const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, ev.id));
    for (const a of audits) {
      expect(a.before ?? "").not.toContain("Classified Name");
      expect(a.after ?? "").not.toContain("Classified Name");
    }
    const idem = await t.db.select().from(idempotencyRecord);
    for (const r of idem) {
      expect(r.responseBody ?? "").not.toContain("Classified Name");
    }
  });

  it("C03: records a formerly waiting/offered member after startsAt (including on completed events) without issuing offers, and resets refilled=false on reactivation", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const waiter = await makeMember(t.db, { displayName: "Former Waiter" });
    const returning = await makeMember(t.db, { displayName: "Former LateCanceller" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 4 });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    await t.db.insert(rsvp).values([
      {
        id: "rsvp_waiter",
        eventId: ev.id,
        memberId: waiter.id,
        status: "offered",
        tier: 2,
        requestedAt: new Date(T_1000),
        offerId: "off_1",
      },
      {
        id: "rsvp_returning",
        eventId: ev.id,
        memberId: returning.id,
        status: "late_cancelled",
        tier: 2,
        requestedAt: new Date(T_1000),
        cancelledAt: new Date(T_1000),
        refilled: true,
      },
    ]);

    // Mark event completed and move clock after startsAt.
    await t.db.update(event).set({ status: "completed" }).where(eq(event.id, ev.id));
    clock.set(new Date(T_AFTER_START));

    const prevWaitRes = await send(
      "POST",
      `/events/${ev.id}/roster/add/preview`,
      admin.clerkUserId,
      { body: { memberId: waiter.id } },
    );
    expect(prevWaitRes.status).toBe(200);
    const prevWait = (await prevWaitRes.json<AddMemberPreviewDto>()).preview;
    expect(prevWait.requiresWaiterClaim).toBe(false);

    const addWaitRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: waiter.id, expected: prevWait.expected },
    });
    expect(addWaitRes.status).toBe(200);
    const [waiterRow] = await t.db.select().from(rsvp).where(eq(rsvp.id, "rsvp_waiter"));
    expect(waiterRow?.status).toBe("confirmed");
    expect(waiterRow?.offerId).toBeNull();

    const prevRetRes = await send(
      "POST",
      `/events/${ev.id}/roster/add/preview`,
      admin.clerkUserId,
      {
        body: { memberId: returning.id },
      },
    );
    const prevRet = (await prevRetRes.json<AddMemberPreviewDto>()).preview;
    const addRetRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: returning.id, expected: prevRet.expected },
    });
    expect(addRetRes.status).toBe(200);
    const [retRow] = await t.db.select().from(rsvp).where(eq(rsvp.id, "rsvp_returning"));
    expect(retRow?.status).toBe("confirmed");
    expect(retRow?.refilled).toBe(false);
  });

  it("C03: enforces authority windows (captain 7d add vs endsAt remove; admin anytime non-cancelled), closedTerm flags, cancelled rejection, and inactive payer rejection", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db, { displayName: "Captain" });
    const pBefore7d = await makeMember(t.db, { displayName: "Added At 7d-1ms" });
    const pAfter7d = await makeMember(t.db, { displayName: "Added After 7d" });
    const payer = await makeMember(t.db, { displayName: "Payer" });
    const deactivatedPayer = await makeMember(t.db, { displayName: "Deactivated Payer" });

    const { seriesId, ev } = await seedSeriesEvent(admin.id, {
      capacity: 6,
      termStatus: "closed",
    });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Closed term surfaces closedTerm: true on attendees (organizerCapabilities), AddMemberPreview, AddGuestPreview, and attendance.
    const attGet = await send("GET", `/events/${ev.id}/attendance`, captain.clerkUserId);
    expect(attGet.status).toBe(200);
    expect(await attGet.json()).toMatchObject({ closedTerm: true, canAddPlayer: true });

    const attendeesGet = await send("GET", `/events/${ev.id}/attendees`, captain.clerkUserId);
    expect(attendeesGet.status).toBe(200);
    expect(await attendeesGet.json()).toMatchObject({
      organizerCapabilities: {
        canAdd: true,
        canRemove: true,
        canAdminCorrect: false,
        closedTerm: true,
      },
    });

    // At endsAt + 7d - 1ms: captain add & add-guest succeed; captain remove is rejected (past endsAt).
    const endsMs = new Date(T_ENDS).getTime();
    clock.set(new Date(endsMs + 7 * DAY_MS - 1));

    const capAddPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add/preview`,
      captain.clerkUserId,
      { body: { memberId: pBefore7d.id } },
    );
    expect(capAddPrevRes.status).toBe(200);
    const capAddPrev = (await capAddPrevRes.json<AddMemberPreviewDto>()).preview;
    expect(capAddPrev.closedTerm).toBe(true);

    const capAdd = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: pBefore7d.id, expected: capAddPrev.expected },
    });
    expect(capAdd.status).toBe(200);

    const capGuestPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      captain.clerkUserId,
      { body: { hostMemberId: payer.id, guestName: "Last Second Guest" } },
    );
    expect(capGuestPrevRes.status).toBe(200);
    const capGuestPrev = (await capGuestPrevRes.json<AddGuestPreviewDto>()).preview;
    expect(capGuestPrev.closedTerm).toBe(true);

    const capGuest = await send("POST", `/events/${ev.id}/roster/add-guest`, captain.clerkUserId, {
      body: {
        hostMemberId: payer.id,
        guestName: "Last Second Guest",
        expected: capGuestPrev.expected,
      },
    });
    expect(capGuest.status).toBe(200);
    const capGuestId = (await capGuest.json<{ guest: { id: string } }>()).guest.id;

    // Audits logged closedTerm: true.
    const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, ev.id));
    expect(
      audits.some(
        (a) => a.action === "event.roster_add" && (a.after ?? "").includes('"closedTerm":true'),
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.action === "event.roster_add_guest" && (a.after ?? "").includes('"closedTerm":true'),
      ),
    ).toBe(true);

    // Captain remove after endsAt -> 409 event_read_only.
    const capRem = await send("POST", `/events/${ev.id}/roster/remove`, captain.clerkUserId, {
      body: { memberId: pBefore7d.id, reason: "player_cancelled" },
    });
    expect(capRem.status).toBe(409);
    expect(await capRem.json()).toMatchObject({ error: "event_read_only" });

    // At exactly endsAt + 7d: captain add & add-guest return 409 event_read_only.
    clock.set(new Date(endsMs + 7 * DAY_MS));
    expect(
      (
        await send("POST", `/events/${ev.id}/roster/add/preview`, captain.clerkUserId, {
          body: { memberId: pAfter7d.id },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await send("POST", `/events/${ev.id}/roster/add-guest/preview`, captain.clerkUserId, {
          body: { hostMemberId: payer.id, guestName: "Too Late" },
        })
      ).status,
    ).toBe(409);

    // Admin add, add-guest, and admin_correction succeed past endsAt + 7d even on completed event!
    await t.db.update(event).set({ status: "completed" }).where(eq(event.id, ev.id));
    const admAddPrev = (
      await (
        await send("POST", `/events/${ev.id}/roster/add/preview`, admin.clerkUserId, {
          body: { memberId: pAfter7d.id },
        })
      ).json<AddMemberPreviewDto>()
    ).preview;
    expect(
      (
        await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
          body: { memberId: pAfter7d.id, expected: admAddPrev.expected },
        })
      ).status,
    ).toBe(200);

    const admCorPrev = (
      await (
        await send("POST", `/events/${ev.id}/roster/remove/preview`, admin.clerkUserId, {
          body: { memberId: payer.id, guestId: capGuestId, reason: "admin_correction" },
        })
      ).json<{ preview: { canAdminCorrect: boolean; expected: unknown } }>()
    ).preview;
    expect(admCorPrev.canAdminCorrect).toBe(true);
    expect(
      (
        await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
          body: {
            memberId: payer.id,
            guestId: capGuestId,
            reason: "admin_correction",
            note: "Admin fix on completed event",
            expected: admCorPrev.expected,
          },
        })
      ).status,
    ).toBe(200);

    // Payer deactivated between preview and submit -> 409 member_inactive.
    const deactPrev = (
      await (
        await send("POST", `/events/${ev.id}/roster/add-guest/preview`, admin.clerkUserId, {
          body: { hostMemberId: deactivatedPayer.id, guestName: "Guest X" },
        })
      ).json<AddGuestPreviewDto>()
    ).preview;
    await t.db.update(member).set({ status: "inactive" }).where(eq(member.id, deactivatedPayer.id));
    const deactSubmit = await send("POST", `/events/${ev.id}/roster/add-guest`, admin.clerkUserId, {
      body: {
        hostMemberId: deactivatedPayer.id,
        guestName: "Guest X",
        expected: deactPrev.expected,
      },
    });
    expect(deactSubmit.status).toBe(409);
    expect(await deactSubmit.json()).toMatchObject({ error: "member_inactive" });

    // Cancelled event rejects add, add-guest, and remove for both captain and admin.
    await t.db.update(event).set({ status: "cancelled" }).where(eq(event.id, ev.id));
    clock.set(new Date(T_AFTER_START));
    for (const caller of [captain, admin]) {
      expect(
        (
          await send("POST", `/events/${ev.id}/roster/add/preview`, caller.clerkUserId, {
            body: { memberId: pAfter7d.id },
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await send("POST", `/events/${ev.id}/roster/add-guest/preview`, caller.clerkUserId, {
            body: { hostMemberId: payer.id, guestName: "Cancelled" },
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await send("POST", `/events/${ev.id}/roster/remove`, caller.clerkUserId, {
            body: { memberId: pBefore7d.id, reason: "admin_correction", note: "test" },
          })
        ).status,
      ).toBe(409);
    }
  });
});
