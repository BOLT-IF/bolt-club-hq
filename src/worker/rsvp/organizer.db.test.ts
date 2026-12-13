import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  auditLog,
  clubSettings,
  event,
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
import { closeEvent } from "./close";
import { configureRsvpDeps } from "./deps";
import rsvpRoutes from "./routes";

const NOW = "2027-04-01T12:00:00Z";
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(new Date(NOW).getTime() + hours * HOUR);
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

describe("organizer roster management (add & remove)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", rsvpRoutes);

  const send = async (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string } = {},
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (method !== "GET") {
      headers["Idempotency-Key"] = opts.key ?? `k-${String(++keySeq)}`;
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

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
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

  async function seedSeriesEvent(
    adminId: string,
    opts: {
      capacity?: number;
      adhocFee?: number;
      startsAt?: Date;
      rsvpCloseAt?: Date;
      allocationMode?: "tiered" | "instant";
    } = {},
  ) {
    const [trm] = await t.db
      .insert(term)
      .values({
        id: "trm_1",
        name: "Spring 2027",
        startsOn: "2027-01-01",
        endsOn: "2027-06-30",
        status: "active",
      })
      .returning();
    const [ser] = await t.db
      .insert(series)
      .values({
        id: "ser_1",
        termId: trm!.id,
        name: "Thursday Doubles",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        location: "Hall A",
        capacity: opts.capacity ?? 2,
        passPrice: 1200,
        adhocFee: opts.adhocFee ?? 120,
        maxGuestsDefault: 1,
        rsvpCloseOffsetMin: 60,
        shareSlug: "thu-doubles",
        passCap: 12,
      })
      .returning();

    const startsAt = opts.startsAt ?? at(4);
    const ev = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: ser!.id,
        kind: "series",
        title: "Thursday Doubles",
        format: "Mixed Doubles",
        startsAt,
        endsAt: new Date(startsAt.getTime() + 90 * 60_000),
        location: "Hall A",
        capacity: opts.capacity ?? 2,
        adhocFee: opts.adhocFee ?? 120,
        maxGuestsPerMember: 1,
        rsvpCloseAt: opts.rsvpCloseAt ?? at(2),
        allocationMode: opts.allocationMode ?? "tiered",
        createdBy: adminId,
      },
    );
    return { ser: ser!, ev };
  }

  it("enforces organizer permissions (admin, series captain, one-off creator vs plain member)", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin" });
    const captain = await makeMember(t.db, { displayName: "Captain" });
    const plain = await makeMember(t.db, { displayName: "Plain" });
    const target = await makeMember(t.db, { displayName: "Target" });

    const { ser, ev } = await seedSeriesEvent(admin.id, { capacity: 4 });
    await t.db.insert(seriesCaptain).values({ seriesId: ser.id, memberId: captain.id });

    // Plain member cannot add or remove.
    const forbiddenAdd = await send("POST", `/events/${ev.id}/roster/add`, plain.clerkUserId, {
      body: { memberId: target.id },
    });
    expect(forbiddenAdd.status).toBe(403);

    const forbiddenRem = await send("POST", `/events/${ev.id}/roster/remove`, plain.clerkUserId, {
      body: { memberId: target.id },
    });
    expect(forbiddenRem.status).toBe(403);

    // Series captain can add and remove.
    const okAdd = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: target.id },
    });
    expect(okAdd.status).toBe(200);

    const okRem = await send("POST", `/events/${ev.id}/roster/remove`, captain.clerkUserId, {
      body: { memberId: target.id },
    });
    expect(okRem.status).toBe(200);
  });

  it("requires an open spot (409 event_full when full) and succeeds after removing someone", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const m1 = await makeMember(t.db, { displayName: "Alice" });
    const m2 = await makeMember(t.db, { displayName: "Bob" });
    const m3 = await makeMember(t.db, { displayName: "Charlie" });

    const { ev } = await seedSeriesEvent(admin.id, { capacity: 2, adhocFee: 120 });
    await send("PUT", `/events/${ev.id}/rsvp`, m1.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev.id}/rsvp`, m2.clerkUserId, { body: { guests: [] } });

    // Close the event -> m1 & m2 confirmed (capacity 2/2).
    clock.set(at(2.5));
    await closeEvent(t.db, clock, ev.id);

    // Past cutoff (startsAt is T+4, cutoff is 180m -> T+1).
    const fullRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: m3.id },
    });
    expect(fullRes.status).toBe(409);
    expect(await fullRes.json()).toMatchObject({ error: "event_full" });

    // Remove Alice -> opens 1 spot (does NOT auto-promote because past cutoff).
    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: m1.id },
    });
    expect(remRes.status).toBe(200);

    // Now organizer can add Charlie into the open spot.
    const addRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: m3.id },
    });
    expect(addRes.status).toBe(200);
    expect(await addRes.json()).toMatchObject({ rsvp: { status: "confirmed" } });
  });

  it("charges adhocFee on closed paid event for non-pass members, reverses on remove, and audits + notifies", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Coach" });
    const passHolder = await makeMember(t.db, { displayName: "Pass Holder" });
    const adhocPlayer = await makeMember(t.db, { displayName: "Adhoc Player" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 3, adhocFee: 120 });
    prepaid.markPrepaid(passHolder.id, ev.id);
    // Close immediately with 0 RSVPs.
    clock.set(at(2.5));
    await closeEvent(t.db, clock, ev.id);

    // Add pass holder -> confirmed, 0 ledger entries.
    const resPass = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: passHolder.id },
      key: "add-pass-1",
    });
    expect(resPass.status).toBe(200);
    const passEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, passHolder.id));
    expect(passEntries).toHaveLength(0);

    // Add ad-hoc player -> confirmed + charged 120 kr.
    const resAdhoc = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: adhocPlayer.id },
      key: "add-adhoc-1",
    });
    expect(resAdhoc.status).toBe(200);
    const adhocEntries1 = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, adhocPlayer.id));
    expect(adhocEntries1.reduce((s, r) => s + r.amountSek, 0)).toBe(120);

    // Idempotent replay with same key does not double-charge.
    const replay = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: adhocPlayer.id },
      key: "add-adhoc-1",
    });
    expect(replay.status).toBe(200);
    const adhocEntries2 = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, adhocPlayer.id));
    expect(adhocEntries2.reduce((s, r) => s + r.amountSek, 0)).toBe(120);

    // Remove ad-hoc player -> cancels RSVP & reverses the 120 kr charge.
    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: adhocPlayer.id },
    });
    expect(remRes.status).toBe(200);
    const adhocEntries3 = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, adhocPlayer.id));
    expect(adhocEntries3.reduce((s, r) => s + r.amountSek, 0)).toBe(0);

    const [rsvpRow] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, adhocPlayer.id));
    expect(rsvpRow?.status).toBe("cancelled");

    const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, ev.id));
    expect(audits.map((a) => a.action)).toContain("event.roster_add");
    expect(audits.map((a) => a.action)).toContain("event.roster_remove");

    const notes = await t.db
      .select()
      .from(notification)
      .where(eq(notification.memberId, adhocPlayer.id));
    expect(notes.map((n) => n.title)).toEqual(["You've been added", "Removed from event"]);
  });

  it("promotes waitlisted/declined members to confirmed and rejects inactive members", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const active = await makeMember(t.db, { displayName: "Decliner" });
    const inactive = await makeMember(t.db, { displayName: "Inactive", status: "inactive" });

    const { ev } = await seedSeriesEvent(admin.id, { capacity: 2 });

    // Inactive member rejected.
    const badRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: inactive.id },
    });
    expect(badRes.status).toBe(409);

    // Member declines before close, then event closes.
    await send("POST", `/events/${ev.id}/rsvp/decline`, active.clerkUserId);
    clock.set(at(2.5));
    await closeEvent(t.db, clock, ev.id);

    // Organizer adds them after close -> overrides declined -> confirmed.
    const addRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: active.id },
    });
    expect(addRes.status).toBe(200);
    expect(await addRes.json()).toMatchObject({ rsvp: { status: "confirmed" } });

    // Removing on a cancelled event is 409 event_read_only.
    await t.db.update(event).set({ status: "cancelled" }).where(eq(event.id, ev.id));
    const cancelledRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: active.id },
    });
    expect(cancelledRes.status).toBe(409);
  });
});
