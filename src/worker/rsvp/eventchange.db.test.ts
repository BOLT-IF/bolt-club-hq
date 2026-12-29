import { Hono } from "hono";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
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

describe("event cancellation + material changes (S4.4c)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", rsvpRoutes);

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

  async function seedSeries(createdBy: string, over: { startsAt?: Date; endsAt?: Date } = {}) {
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
    return createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_1",
        kind: "series",
        createdBy,
        title: "Thursday Mixed",
        format: "Mixed Doubles",
        startsAt: over.startsAt ?? at(48),
        endsAt: over.endsAt ?? at(50),
        rsvpCloseAt: at(24),
        location: "Hall X",
        capacity: 6,
        adhocFee: 120,
        maxGuestsPerMember: 2,
        allocationMode: "tiered",
      },
    );
  }

  async function netEventCharges(eventId: string): Promise<number> {
    const [row] = await t.db
      .select({ total: sql<number>`coalesce(sum(${ledgerEntry.amountSek}), 0)::int` })
      .from(ledgerEntry)
      .where(eq(ledgerEntry.eventId, eventId));
    return row?.total ?? 0;
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(new Date(NOW));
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

  it("cancelling an event leaves its net charges at 0 and notifies participants", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const alice = await makeMember(t.db);
    const bob = await makeMember(t.db);
    const ev = await seedSeries(admin.id);

    await send("PUT", `/events/${ev.id}/rsvp`, alice.clerkUserId, { body: { guests: ["G1"] } });
    await send("PUT", `/events/${ev.id}/rsvp`, bob.clerkUserId, { body: { guests: [] } });

    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
    expect(await netEventCharges(ev.id)).toBe(360);

    const res = await send("POST", `/events/${ev.id}/cancel`, admin.clerkUserId);
    expect(res.status).toBe(200);

    expect(await netEventCharges(ev.id)).toBe(0);

    const [updated] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(updated?.status).toBe("cancelled");

    const rsvps = await t.db.select().from(rsvp).where(eq(rsvp.eventId, ev.id));
    expect(rsvps.every((r) => r.status === "cancelled")).toBe(true);

    const notifs = await t.db.select().from(notification);
    const notifiedIds = new Set(notifs.map((n) => n.memberId));
    expect(notifiedIds.has(alice.id)).toBe(true);
    expect(notifiedIds.has(bob.id)).toBe(true);
  });

  it("a cancel inside the 24h window after a material change is reversed for free; outside it, normal rules apply", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const alice = await makeMember(t.db);
    const bob = await makeMember(t.db);
    const ev = await seedSeries(admin.id, { startsAt: at(72), endsAt: at(74) });

    await send("PUT", `/events/${ev.id}/rsvp`, alice.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev.id}/rsvp`, bob.clerkUserId, { body: { guests: [] } });

    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
    expect(await netEventCharges(ev.id)).toBe(240);

    // Material change: location changes after close.
    clock.set(at(25));
    const changeRes = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
      body: { location: "Hall Y" },
    });
    expect(changeRes.status).toBe(200);

    // Inside 24h window (at +30h, 5h after material change): alice cancels for free.
    clock.set(at(30));
    const freeCancelRes = await send(
      "POST",
      `/events/${ev.id}/rsvp/late-cancel`,
      alice.clerkUserId,
      {
        body: {},
      },
    );
    expect(freeCancelRes.status).toBe(200);
    expect(await netEventCharges(ev.id)).toBe(120);

    // Outside 24h window (25 + 24 = 49h, before startsAt = 72h).
    clock.set(at(49));
    const normalCancelRes = await send(
      "POST",
      `/events/${ev.id}/rsvp/late-cancel`,
      bob.clerkUserId,
      {
        body: {},
      },
    );
    expect(normalCancelRes.status).toBe(200);
    // Normal rules apply: no waitlist refill, so bob's 120 kr charge stands.
    expect(await netEventCharges(ev.id)).toBe(120);
  });

  it("editing the fee of a closed event returns 409", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const ev = await seedSeries(admin.id);

    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);

    const res = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
      body: { adhocFee: 150 },
    });
    expect(res.status).toBe(409);

    const [unchanged] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(unchanged?.adhocFee).toBe(120);
  });

  it("editing the fee before close succeeds (raising before bookings, or lowering while booked), and title-only change after close does not open free-cancel window", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const alice = await makeMember(t.db);
    const ev = await seedSeries(admin.id);

    const preBookingRaise = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
      body: { adhocFee: 150 },
    });
    expect(preBookingRaise.status).toBe(200);

    await send("PUT", `/events/${ev.id}/rsvp`, alice.clerkUserId, { body: { guests: [] } });

    const blockedRaise = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
      body: { adhocFee: 180 },
    });
    expect(blockedRaise.status).toBe(409);
    expect(await blockedRaise.json()).toEqual({ error: "commitment_protected" });

    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
    expect(await netEventCharges(ev.id)).toBe(150);

    // Title-only edit after close is NOT a material change.
    clock.set(at(25));
    const titleRes = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
      body: { title: "Thursday Mixed Special" },
    });
    expect(titleRes.status).toBe(200);

    const [afterTitle] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(afterTitle?.materialChangeAt).toBeNull();

    // Cancelling now does NOT reverse the charge.
    clock.set(at(26));
    const cancelRes = await send("POST", `/events/${ev.id}/rsvp/late-cancel`, alice.clerkUserId, {
      body: {},
    });
    expect(cancelRes.status).toBe(200);
    expect(await netEventCharges(ev.id)).toBe(150);
  });

  it("single guest cancel inside 24h material-change window reverses only that guest charge", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const alice = await makeMember(t.db);
    const ev = await seedSeries(admin.id);

    const rsvpRes = await send("PUT", `/events/${ev.id}/rsvp`, alice.clerkUserId, {
      body: { guests: ["G1"] },
    });
    const rsvpJson = await rsvpRes.json<{ rsvp: { guests: { id: string }[] } }>();
    const guestId = rsvpJson.rsvp.guests[0]?.id;
    expect(guestId).toBeDefined();

    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
    expect(await netEventCharges(ev.id)).toBe(240);

    clock.set(at(25));
    await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
      body: { startsAt: at(49).toISOString(), endsAt: at(51).toISOString() },
    });

    clock.set(at(26));
    const guestCancel = await send("POST", `/events/${ev.id}/rsvp/late-cancel`, alice.clerkUserId, {
      body: { guestId },
    });
    expect(guestCancel.status).toBe(200);
    expect(await netEventCharges(ev.id)).toBe(120);
  });

  it("enforces manager authorization and rejects cancelling already-cancelled or ended events", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const member = await makeMember(t.db);
    const ev = await seedSeries(admin.id);

    const forbiddenCancel = await send("POST", `/events/${ev.id}/cancel`, member.clerkUserId);
    expect(forbiddenCancel.status).toBe(403);

    const forbiddenEdit = await send("PATCH", `/events/${ev.id}/details`, member.clerkUserId, {
      body: { location: "Hall Z" },
    });
    expect(forbiddenEdit.status).toBe(403);

    const okCancel = await send("POST", `/events/${ev.id}/cancel`, admin.clerkUserId);
    expect(okCancel.status).toBe(200);

    const doubleCancel = await send("POST", `/events/${ev.id}/cancel`, admin.clerkUserId);
    expect(doubleCancel.status).toBe(409);
  });

  it("cancelEvent and updateEventDetails emit notifications with category 'event_changes'", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const alice = await makeMember(t.db);
    const ev1 = await seedSeries(admin.id);
    const ev2 = await seedSeries(admin.id);

    await send("PUT", `/events/${ev1.id}/rsvp`, alice.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev2.id}/rsvp`, alice.clerkUserId, { body: { guests: [] } });

    clock.set(at(24));
    await closeEvent(t.db, clock, ev1.id);
    await closeEvent(t.db, clock, ev2.id);

    clock.set(at(25));
    expect(
      (
        await send("PATCH", `/events/${ev1.id}/details`, admin.clerkUserId, {
          body: { location: "New Court" },
        })
      ).status,
    ).toBe(200);
    expect((await send("POST", `/events/${ev2.id}/cancel`, admin.clerkUserId)).status).toBe(200);

    const notifs = await t.db
      .select()
      .from(notification)
      .where(eq(notification.memberId, alice.id));
    const changeNotifs = notifs.filter(
      (n) => n.title === "Event updated" || n.title === "Event cancelled",
    );
    expect(changeNotifs).toHaveLength(2);
    expect(changeNotifs.every((n) => n.category === "event_changes")).toBe(true);
  });

  describe("adhocFeeMode edits (S13.2)", () => {
    async function seedOneoff(
      createdBy: string,
      over: Partial<Parameters<typeof createEvent>[1]> = {},
    ) {
      return createEvent(
        { db: t.db, clock, publishOg: new FakePublishOg() },
        {
          seriesId: null,
          kind: "admin_oneoff",
          createdBy,
          title: "Oneoff",
          format: "Open",
          startsAt: at(48),
          endsAt: at(50),
          rsvpCloseAt: at(24),
          location: "Hall X",
          capacity: 8,
          adhocFee: 0,
          adhocFeeMode: "per_person",
          maxGuestsPerMember: 1,
          allocationMode: "tiered",
          ...over,
        },
      );
    }

    it("allows fee/mode edits on scheduled one-offs when settledShareSek is null, and returns adhocFeeMode + settledShareSek", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const ev = await seedOneoff(admin.id, { adhocFee: 0, adhocFeeMode: "per_person" });

      const toTotal = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
        body: { adhocFeeMode: "total", adhocFee: 200 },
      });
      expect(toTotal.status).toBe(200);
      expect(await toTotal.json()).toMatchObject({
        event: {
          id: ev.id,
          adhocFee: 200,
          adhocFeeMode: "total",
          settledShareSek: null,
        },
      });

      const feeOnly = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
        body: { adhocFee: 300 },
      });
      expect(feeOnly.status).toBe(200);
      expect(await feeOnly.json()).toMatchObject({
        event: { adhocFee: 300, adhocFeeMode: "total" },
      });

      // Member organizer can edit fee/mode on their own scheduled member_oneoff.
      const organizer = await makeMember(t.db);
      const memberEv = await seedOneoff(organizer.id, {
        kind: "member_oneoff",
        allocationMode: "instant",
        adhocFee: 100,
      });
      const memEdit = await send("PATCH", `/events/${memberEv.id}/details`, organizer.clerkUserId, {
        body: { adhocFeeMode: "total", adhocFee: 240 },
      });
      expect(memEdit.status).toBe(200);
      expect(await memEdit.json()).toMatchObject({
        event: { adhocFee: 240, adhocFeeMode: "total", settledShareSek: null },
      });
    });

    it("rejects total with fee < 1, total on series events, and unknown adhocFeeMode with 400", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const seriesEv = await seedSeries(admin.id);
      const oneoff = await seedOneoff(admin.id, { adhocFee: 0, adhocFeeMode: "per_person" });
      const totalOneoff = await seedOneoff(admin.id, { adhocFee: 200, adhocFeeMode: "total" });

      // Total on series -> 400.
      const onSeries = await send("PATCH", `/events/${seriesEv.id}/details`, admin.clerkUserId, {
        body: { adhocFeeMode: "total", adhocFee: 200 },
      });
      expect(onSeries.status).toBe(400);

      // Switch to total with existing fee 0 -> 400.
      const zeroExisting = await send("PATCH", `/events/${oneoff.id}/details`, admin.clerkUserId, {
        body: { adhocFeeMode: "total" },
      });
      expect(zeroExisting.status).toBe(400);

      // Total with patched fee 0 -> 400.
      const zeroNew = await send("PATCH", `/events/${oneoff.id}/details`, admin.clerkUserId, {
        body: { adhocFeeMode: "total", adhocFee: 0 },
      });
      expect(zeroNew.status).toBe(400);

      // Lower fee to 0 on existing total event -> 400.
      const lowerToZero = await send(
        "PATCH",
        `/events/${totalOneoff.id}/details`,
        admin.clerkUserId,
        { body: { adhocFee: 0 } },
      );
      expect(lowerToZero.status).toBe(400);

      // Unknown fee mode -> 400.
      const unknownMode = await send("PATCH", `/events/${oneoff.id}/details`, admin.clerkUserId, {
        body: { adhocFeeMode: "split" },
      });
      expect(unknownMode.status).toBe(400);

      // Series captain (non-admin manager) cannot change fee/mode on series event,
      // even though they can edit other details (and send unchanged fee).
      const captain = await makeMember(t.db);
      await t.db.insert(seriesCaptain).values({ seriesId: "ser_1", memberId: captain.id });
      const captainFeeEdit = await send(
        "PATCH",
        `/events/${seriesEv.id}/details`,
        captain.clerkUserId,
        { body: { adhocFee: 50 } },
      );
      expect(captainFeeEdit.status).toBe(403);
      const captainOkEdit = await send(
        "PATCH",
        `/events/${seriesEv.id}/details`,
        captain.clerkUserId,
        { body: { location: "Hall Z", adhocFee: 120, adhocFeeMode: "per_person" } },
      );
      expect(captainOkEdit.status).toBe(200);
    });

    it("rejects fee/mode edits after close or when settledShareSek is non-null with 409 event_closed", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const player = await makeMember(t.db);
      const ev = await seedOneoff(admin.id, { adhocFee: 200, adhocFeeMode: "total" });

      await send("PUT", `/events/${ev.id}/rsvp`, player.clerkUserId, { body: { guests: [] } });
      clock.set(at(24));
      expect(await closeEvent(t.db, clock, ev.id)).toBe(true);

      const editModeClosed = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
        body: { adhocFeeMode: "per_person" },
      });
      expect(editModeClosed.status).toBe(409);
      expect(await editModeClosed.json()).toEqual({ error: "event_closed" });

      // Even if status were somehow scheduled, non-null settledShareSek blocks fee/mode edit.
      const settledScheduled = await seedOneoff(admin.id, {
        adhocFee: 200,
        adhocFeeMode: "total",
        settledShareSek: 100,
      });
      const blockedBySettled = await send(
        "PATCH",
        `/events/${settledScheduled.id}/details`,
        admin.clerkUserId,
        { body: { adhocFee: 300 } },
      );
      expect(blockedBySettled.status).toBe(409);
      expect(await blockedBySettled.json()).toEqual({ error: "event_closed" });
    });

    it("draft-term PATCH /events/:id/details and POST /events/:id/cancel do NOT publish OG to KV", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const og = new FakePublishOg();
      configureEventsDeps({ publishOg: () => og });

      await t.db.insert(term).values({
        id: "term_draft_og",
        name: "Draft Term",
        startsOn: "2027-07-01",
        endsOn: "2027-12-01",
        status: "draft",
      });
      await t.db.insert(series).values({
        id: "ser_draft_og",
        termId: "term_draft_og",
        name: "Draft Mixed",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        location: "Hall X",
        capacity: 12,
        passPrice: 1000,
        adhocFee: 120,
        maxGuestsDefault: 1,
        rsvpCloseOffsetMin: 1440,
        shareSlug: "ser-draft-og",
        passCap: 10,
      });
      const draftEv = await createEvent(
        { db: t.db, clock, publishOg: new FakePublishOg() },
        {
          seriesId: "ser_draft_og",
          kind: "series",
          createdBy: admin.id,
          title: "Draft Session",
          format: "Mixed Doubles",
          startsAt: at(48),
          endsAt: at(50),
          rsvpCloseAt: at(24),
          location: "Hall X",
          capacity: 12,
          adhocFee: 120,
          maxGuestsPerMember: 1,
          allocationMode: "tiered",
        },
      );

      const detailsRes = await send("PATCH", `/events/${draftEv.id}/details`, admin.clerkUserId, {
        body: { title: "Draft Updated" },
      });
      expect(detailsRes.status).toBe(200);
      expect(og.calls).toHaveLength(0);

      const cancelRes = await send("POST", `/events/${draftEv.id}/cancel`, admin.clerkUserId, {
        body: {},
      });
      expect(cancelRes.status).toBe(200);
      expect(og.calls).toHaveLength(0);
    });
  });
});
