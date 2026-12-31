/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- response bodies are asserted field by field. */
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  auditLog,
  clubFee,
  clubSettings,
  domainEventOutbox,
  ledgerEntry,
  member as memberTable,
  notification,
  pass,
  rsvp,
  series,
  seriesDiscountEligible,
  term,
} from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { createEvent } from "../events/model";
import ledgerRoutes from "../ledger/routes";
import { createLedgerService } from "../ledger/service";
import { requestIdMiddleware } from "../ops/logging";
import { configureRsvpDeps } from "../rsvp/deps";
import rsvpRoutes from "../rsvp/routes";
import termsRoutes from "../terms/routes";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import passesRoutes from "./routes";

const NOW = "2027-03-01T10:00:00Z";
const DAY_MS = 86_400_000;
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

type Member = Awaited<ReturnType<typeof makeMember>>;

describe("passes routes (S5.3)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let admin: Member;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", passesRoutes)
      .route("/", ledgerRoutes)
      .route("/", rsvpRoutes)
      .route("/", termsRoutes);

  async function call(
    as: Member | null,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: { body?: unknown; key?: string | null } = {},
  ) {
    const headers: Record<string, string> = {};
    if (as) headers[TEST_IDENTITY_HEADER] = as.clerkUserId;
    if (method !== "GET" && opts.key !== null) {
      headers["Idempotency-Key"] = opts.key ?? `k_${String(++keySeq)}`;
    }
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await app().request(path, init, testEnv);
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test response bodies are loosely typed
    let parsed: any = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: res.status, headers: res.headers, body: parsed };
  }

  async function seedSeriesWithDates(opts: {
    termId?: string;
    termStatus?: "draft" | "open_for_passes" | "active" | "closed";
    startsOn?: string;
    endsOn?: string;
    seriesId?: string;
    passPrice?: number;
    capacity?: number;
    passCap?: number;
    eventDates?: Array<{
      date: string;
      status?: "scheduled" | "closed" | "cancelled" | "completed";
    }>;
  }) {
    const termId = opts.termId ?? "term_1";
    const seriesId = opts.seriesId ?? "ser_1";
    await t.db.insert(term).values({
      id: termId,
      name: "Spring 2027",
      startsOn: opts.startsOn ?? "2027-03-04",
      endsOn: opts.endsOn ?? "2027-03-25",
      status: opts.termStatus ?? "open_for_passes",
    });
    const capacity = opts.capacity ?? 4;
    await t.db.insert(series).values({
      id: seriesId,
      termId,
      name: "Thursday XD",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      location: "Hall A",
      capacity,
      passPrice: opts.passPrice ?? 1000,
      adhocFee: 120,
      maxGuestsDefault: 1,
      rsvpCloseOffsetMin: 1440,
      shareSlug: `slug-${seriesId}`,
      skipDatesLocked: true,
      passCap: opts.passCap ?? capacity,
    });
    const createdEvents = [];
    for (const item of opts.eventDates ?? []) {
      const startsAt = new Date(`${item.date}T18:00:00Z`);
      const endsAt = new Date(`${item.date}T19:30:00Z`);
      const rsvpCloseAt = new Date(`${item.date}T18:00:00Z`);
      rsvpCloseAt.setUTCDate(rsvpCloseAt.getUTCDate() - 1);
      const ev = await createEvent(
        { db: t.db, clock, publishOg: new FakePublishOg() },
        {
          seriesId,
          kind: "series",
          createdBy: admin.id,
          title: "Thursday XD",
          format: "Mixed Doubles",
          startsAt,
          endsAt,
          location: "Hall A",
          capacity,
          adhocFee: 120,
          maxGuestsPerMember: 1,
          rsvpCloseAt,
          allocationMode: "tiered",
          status: item.status ?? "scheduled",
        },
      );
      createdEvents.push(ev);
    }
    return { termId, seriesId, events: createdEvents };
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    // Intentionally reset rsvpDeps to production default (real isPrepaid, no fake!).
    configureRsvpDeps({});
    admin = await makeMember(t.db, { role: "admin" });
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  describe("bulk pass assignment", () => {
    it("quotes discounts and club fees, issues one pass per selected member, and replays safely", async () => {
      const returning = await makeMember(t.db);
      const regular = await makeMember(t.db);
      const { seriesId, events } = await seedSeriesWithDates({
        passPrice: 1000,
        passCap: 2,
        eventDates: [{ date: "2027-03-04" }],
      });
      await t.db.insert(rsvp).values(
        [returning, regular].map(({ id }) => ({
          id: `bulk-rsvp-${id}`,
          eventId: events[0]!.id,
          memberId: id,
          status: "requested" as const,
          tier: 2,
          requestedAt: clock.now(),
        })),
      );
      await t.db.update(series).set({ discountedPassPrice: 700 }).where(eq(series.id, seriesId));
      await t.db.insert(seriesDiscountEligible).values({ seriesId, memberId: returning.id });
      expect((await call(regular, "GET", "/admin/passes/assignable")).status).toBe(403);
      expect((await call(admin, "GET", "/admin/passes/assignable")).body.offers).toEqual([
        expect.objectContaining({ seriesId, seatsRemaining: 2 }),
      ]);
      const review = await call(admin, "GET", `/admin/passes/assignable/${seriesId}`);
      expect(review.status).toBe(200);
      expect(review.body).toMatchObject({ remainingEvents: 4, seatsRemaining: 2 });
      expect(review.body.members).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            memberId: returning.id,
            passPriceSek: 700,
            clubFeeSek: 85,
            discounted: true,
          }),
          expect.objectContaining({
            memberId: regular.id,
            passPriceSek: 1000,
            clubFeeSek: 85,
            discounted: false,
          }),
        ]),
      );
      const body = {
        seriesId,
        eventsCovered: 4,
        assignments: [
          { memberId: returning.id, passPriceSek: 700, clubFeeSek: 85 },
          { memberId: regular.id, passPriceSek: 1000, clubFeeSek: 85 },
        ],
      };
      expect((await call(regular, "POST", "/admin/passes/bulk", { body })).status).toBe(403);
      const result = await call(admin, "POST", "/admin/passes/bulk", { body, key: "bulk-first" });
      expect(result).toMatchObject({ status: 201, body: { assigned: 2, totalChargedSek: 1870 } });
      const replay = await call(admin, "POST", "/admin/passes/bulk", { body, key: "bulk-first" });
      expect(replay.body).toEqual(result.body);
      expect(await t.db.select().from(pass)).toHaveLength(2);
      expect(await t.db.select().from(clubFee)).toHaveLength(2);
      expect(await t.db.select().from(notification)).toHaveLength(2);
      expect(
        (await t.db.select().from(rsvp)).map(({ status, tier }) => ({ status, tier })),
      ).toEqual([
        { status: "confirmed", tier: 1 },
        { status: "confirmed", tier: 1 },
      ]);
    });

    it("lets only one of two competing batches take the last seats", async () => {
      const members = await Promise.all(Array.from({ length: 4 }, () => makeMember(t.db)));
      const { seriesId } = await seedSeriesWithDates({ passPrice: 1000, passCap: 2 });
      const attempts = await Promise.all(
        [members.slice(0, 2), members.slice(2)].map((group) =>
          call(admin, "POST", "/admin/passes/bulk", {
            body: {
              seriesId,
              eventsCovered: 4,
              assignments: group.map(({ id }) => ({
                memberId: id,
                passPriceSek: 1000,
                clubFeeSek: 85,
              })),
            },
          }),
        ),
      );
      expect(attempts.map(({ status }) => status).sort()).toEqual([201, 409]);
      expect(attempts.find(({ status }) => status === 409)?.body).toEqual({
        error: "pass_assignment_stale",
      });
      expect(await t.db.select().from(pass)).toHaveLength(2);
      expect(await t.db.select().from(ledgerEntry)).toHaveLength(4);
    });

    it.each(["price", "club fee", "capacity", "eligibility"])(
      "refreshes a stale %s review with zero partial writes",
      async (change) => {
        const first = await makeMember(t.db);
        const second = await makeMember(t.db);
        const { seriesId } = await seedSeriesWithDates({ passPrice: 1000, passCap: 2 });
        const body = {
          seriesId,
          eventsCovered: 4,
          assignments: [first, second].map(({ id }) => ({
            memberId: id,
            passPriceSek: 1000,
            clubFeeSek: 85,
          })),
        };
        if (change === "price")
          await t.db.update(series).set({ passPrice: 1250 }).where(eq(series.id, seriesId));
        if (change === "club fee")
          await t.db
            .insert(clubSettings)
            .values({ id: 1, clubName: "BOLT IF", clubFeeSpringSek: 100 });
        if (change === "capacity")
          await t.db.update(series).set({ passCap: 1 }).where(eq(series.id, seriesId));
        if (change === "eligibility")
          await t.db
            .update(memberTable)
            .set({ status: "inactive" })
            .where(eq(memberTable.id, second.id));
        const result = await call(admin, "POST", "/admin/passes/bulk", { body });
        expect(result).toMatchObject({ status: 409, body: { error: "pass_assignment_stale" } });
        expect(await t.db.select().from(pass)).toHaveLength(0);
        expect(await t.db.select().from(ledgerEntry)).toHaveLength(0);
        expect(await t.db.select().from(notification)).toHaveLength(0);
      },
    );
  });

  describe("offers & proration", () => {
    it("returns the live term status for owned passes after a term closes", async () => {
      const buyer = await makeMember(t.db);
      const { termId, seriesId } = await seedSeriesWithDates({ termStatus: "active" });
      const purchase = await call(buyer, "POST", "/passes", { body: { seriesId } });
      expect(purchase.status).toBe(201);

      const before = await call(buyer, "GET", "/passes/offers");
      expect(before.status).toBe(200);
      expect(before.body.passes[0]).toMatchObject({
        seriesId,
        status: "active",
        termStatus: "active",
      });

      expect(
        (await call(admin, "PATCH", `/terms/${termId}`, { body: { status: "closed" } })).status,
      ).toBe(200);
      const after = await call(buyer, "GET", "/passes/offers");
      expect(after.status).toBe(200);
      expect(after.body.offers).toHaveLength(0);
      expect(after.body.passes).toHaveLength(1);
      expect(after.body.passes[0]).toMatchObject({
        id: purchase.body.pass.id,
        seriesId,
        status: "active",
        termStatus: "closed",
      });
    });

    it("offers active/open_for_passes series with prorated half-up price, and hides 0-remaining or draft/closed", async () => {
      const member = await makeMember(t.db);
      // 4 Thursdays in 2027-03: 04, 11, 18, 25. Advance clock so 04 and 11 are closed (2 remain).
      await seedSeriesWithDates({
        termId: "t_open",
        termStatus: "active",
        seriesId: "s_open",
        passPrice: 101,
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [{ date: "2027-03-04" }, { date: "2027-03-11" }],
      });
      // Draft term: never offered.
      await seedSeriesWithDates({
        termId: "t_draft",
        termStatus: "draft",
        seriesId: "s_draft",
        startsOn: "2027-04-01",
        endsOn: "2027-04-08",
        eventDates: [{ date: "2027-04-01" }, { date: "2027-04-08" }],
      });
      // Past series with 0 remaining events: not offered.
      await seedSeriesWithDates({
        termId: "t_empty",
        termStatus: "active",
        seriesId: "s_empty",
        startsOn: "2027-02-04",
        endsOn: "2027-02-11",
        eventDates: [{ date: "2027-02-04" }, { date: "2027-02-11" }],
      });

      // Move clock to 2027-03-04T12:00Z (after 03-04 close on 03-03T18:00Z, before 03-11 close).
      clock.set("2027-03-04T12:00:00Z");

      const res = await call(member, "GET", "/passes/offers");
      expect(res.status).toBe(200);
      expect(res.body.offers).toHaveLength(1);
      expect(res.body.offers[0]).toMatchObject({
        seriesId: "s_open",
        passPrice: 101,
        priceSek: 51, // round_half_up(101 * 1 / 2)
        remainingEvents: 1,
        totalEvents: 2,
        termsNotice:
          "Covers up to 1 session; no refunds; cancelled nights not compensated. Covers your own seat only (not guests). Unpaid passes may be revoked; upcoming RSVPs move to requested at the drop-in rate and already-closed sessions are billed once.",
      });

      // Move past the last close: 0 remaining -> not offered.
      clock.set("2027-03-10T18:00:00Z");
      const none = await call(member, "GET", "/passes/offers");
      expect(none.status).toBe(200);
      expect(none.body.offers).toHaveLength(0);
    });

    it("preserves the offer and ledger charge when only the remaining term dates are generated", async () => {
      const buyer = await makeMember(t.db);
      const { seriesId } = await seedSeriesWithDates({ termStatus: "active" });
      clock.set("2027-03-12T10:00:00Z");
      const price = { remainingEvents: 2, totalEvents: 4, priceSek: 500 };

      const before = await call(buyer, "GET", "/passes/offers");
      expect(before.status).toBe(200);
      expect(before.body.offers[0]).toMatchObject(price);

      const generated = await call(admin, "POST", `/series/${seriesId}/generate-events`);
      expect(generated.status).toBe(200);
      expect(generated.body.created).toBe(2);

      const after = await call(buyer, "GET", "/passes/offers");
      expect(after.status).toBe(200);
      const bought = await call(buyer, "POST", "/passes", {
        body: { seriesId, acceptedTerms: true },
      });
      expect(bought.status).toBe(201);
      const [charge] = await t.db
        .select()
        .from(ledgerEntry)
        .where(and(eq(ledgerEntry.memberId, buyer.id), eq(ledgerEntry.reason, "pass")));
      expect({ offer: after.body.offers[0], ledgerChargeSek: charge?.amountSek }).toMatchObject({
        offer: price,
        ledgerChargeSek: price.priceSek,
      });
    });

    it("counts a moved event once and generates only its missing sibling", async () => {
      const m = await makeMember(t.db);
      const { events, seriesId } = await seedSeriesWithDates({
        termId: "t_resched",
        termStatus: "active",
        seriesId: "s_resched",
        passPrice: 1000,
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [{ date: "2027-03-04" }],
      });
      const moved = await call(admin, "PATCH", `/events/${events[0]!.id}/details`, {
        body: {
          startsAt: "2027-03-05T18:00:00Z",
          endsAt: "2027-03-05T19:30:00Z",
          rsvpCloseAt: "2027-03-04T18:00:00Z",
        },
      });
      expect(moved.status).toBe(200);

      const before = await call(m, "GET", "/passes/offers");
      const generated = await call(admin, "POST", `/series/${seriesId}/generate-events`);
      expect(generated.status).toBe(200);
      const after = await call(m, "GET", "/passes/offers");
      expect(before.status).toBe(200);
      expect(after.status).toBe(200);
      const schedule = await call(admin, "GET", `/series/${seriesId}/occurrences`);
      expect(schedule.status).toBe(200);
      const skip = await call(admin, "PUT", `/series/${seriesId}/skip-dates`, {
        body: { skipDates: ["2027-03-04"], overrideLock: true },
      });
      expect(skip.status).toBe(409);
      expect(skip.body).toMatchObject({ error: "skip_date_has_event", dates: ["2027-03-04"] });
      const price = { seriesId, totalEvents: 2, remainingEvents: 2, priceSek: 1000 };
      expect({
        before: before.body.offers[0],
        after: after.body.offers[0],
        created: generated.body.created,
        occurrences: schedule.body.occurrences,
      }).toMatchObject({
        before: price,
        after: price,
        created: 1,
        occurrences: [
          { date: "2027-03-05", event: { id: events[0]!.id } },
          { date: "2027-03-11", event: { status: "scheduled" } },
        ],
      });
    });

    it("excludes cancelled events from remainingEvents and rejects purchase when 0 remain", async () => {
      const member = await makeMember(t.db);
      await seedSeriesWithDates({
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [
          { date: "2027-03-04", status: "cancelled" },
          { date: "2027-03-11", status: "cancelled" },
        ],
      });

      const offers = await call(member, "GET", "/passes/offers");
      expect(offers.status).toBe(200);
      expect(offers.body.offers).toHaveLength(0);

      const buy = await call(member, "POST", "/passes", { body: { seriesId: "ser_1" } });
      expect(buy.status).toBe(409);
      expect(buy.body.error).toBe("no_events_remaining");
    });
  });

  describe("cap concurrency & purchase transaction", () => {
    it("two buyers for one remaining seat: exactly one succeeds", async () => {
      const [m1, m2] = [await makeMember(t.db), await makeMember(t.db)];
      await seedSeriesWithDates({
        capacity: 4,
        passCap: 1,
        passPrice: 1200,
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [{ date: "2027-03-04" }, { date: "2027-03-11" }],
      });

      const [r1, r2] = await Promise.all([
        call(m1, "POST", "/passes", { body: { seriesId: "ser_1" } }),
        call(m2, "POST", "/passes", { body: { seriesId: "ser_1" } }),
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);
      const loser = r1.status === 409 ? r1 : r2;
      expect(loser.body.error).toBe("pass_cap_reached");

      const passes = await t.db.select().from(pass).where(eq(pass.seriesId, "ser_1"));
      expect(passes).toHaveLength(1);
      expect(passes[0]!.status).toBe("active");

      const charges = await t.db
        .select()
        .from(ledgerEntry)
        .where(eq(ledgerEntry.passId, passes[0]!.id));
      expect(charges).toHaveLength(1);
      expect(charges[0]!.amountSek).toBe(1200);
      expect(charges[0]!.reason).toBe("pass");
    });

    it("keeps inactive (exited) member's pass seat occupied so it cannot be resold (PLAN §6.7)", async () => {
      const [exited, newcomer] = [await makeMember(t.db), await makeMember(t.db)];
      await seedSeriesWithDates({
        capacity: 4,
        passCap: 1,
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [{ date: "2027-03-04" }, { date: "2027-03-11" }],
      });

      expect((await call(exited, "POST", "/passes", { body: { seriesId: "ser_1" } })).status).toBe(
        201,
      );
      await t.db
        .update(memberTable)
        .set({ status: "inactive" })
        .where(eq(memberTable.id, exited.id));

      const blocked = await call(newcomer, "POST", "/passes", { body: { seriesId: "ser_1" } });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toBe("pass_cap_reached");
    });

    it("buying a pass upgrades open series RSVPs from requested to confirmed (tier 1), emits rsvp_changed, and wires real isPrepaid", async () => {
      const buyer = await makeMember(t.db);
      const { events } = await seedSeriesWithDates({
        startsOn: "2027-03-04",
        endsOn: "2027-03-18",
        eventDates: [{ date: "2027-03-04" }, { date: "2027-03-11" }, { date: "2027-03-18" }],
      });
      const oneoff = await createEvent(
        { db: t.db, clock, publishOg: new FakePublishOg() },
        {
          seriesId: null,
          kind: "admin_oneoff",
          createdBy: admin.id,
          title: "One-off Open",
          format: "Open",
          startsAt: new Date("2027-03-20T18:00:00Z"),
          endsAt: new Date("2027-03-20T19:30:00Z"),
          capacity: 8,
          adhocFee: 150,
          maxGuestsPerMember: 1,
          rsvpCloseAt: new Date("2027-03-19T18:00:00Z"),
          allocationMode: "tiered",
        },
      );

      // Before buying: RSVP to event 0, event 1, and the admin one-off -> all requested tier 2.
      const r0 = await call(buyer, "PUT", `/events/${events[0]!.id}/rsvp`, {
        body: { guests: ["Kim"] },
      });
      const r1 = await call(buyer, "PUT", `/events/${events[1]!.id}/rsvp`, { body: {} });
      const ro = await call(buyer, "PUT", `/events/${oneoff.id}/rsvp`, { body: {} });
      expect(r0.body.rsvp).toMatchObject({ status: "requested", tier: 2 });
      expect(r1.body.rsvp).toMatchObject({ status: "requested", tier: 2 });
      expect(ro.body.rsvp).toMatchObject({ status: "requested", tier: 2 });

      // Advance past event 0's close so only event 1 (and un-RSVPed event 2) remain open!
      clock.set("2027-03-04T12:00:00Z");

      const buy = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
      expect(buy.status).toBe(201);
      expect(buy.body.upgradedRsvps).toBe(1);

      // Event 1 upgraded to confirmed tier 1; event 0 (past rsvpCloseAt) and one-off stay requested tier 2.
      // Read event 0's RSVP row directly so S4.3 close-on-read via GET doesn't close & confirm it.
      const [rsvp0] = await t.db
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, events[0]!.id), eq(rsvp.memberId, buyer.id)));
      const g1 = await call(buyer, "GET", `/events/${events[1]!.id}/rsvp`);
      const go = await call(buyer, "GET", `/events/${oneoff.id}/rsvp`);
      expect(rsvp0).toMatchObject({ status: "requested", tier: 2 });
      expect(g1.body.rsvp).toMatchObject({ status: "confirmed", tier: 1 });
      expect(go.body.rsvp).toMatchObject({ status: "requested", tier: 2 });

      // Outbox recorded rsvp_changed for the upgrade.
      const outbox = await t.db
        .select()
        .from(domainEventOutbox)
        .where(eq(domainEventOutbox.type, "rsvp_changed"))
        .orderBy(asc(domainEventOutbox.createdAt));
      expect(
        outbox.some(
          (row) =>
            (row.payload as { eventId: string }).eventId === events[1]!.id &&
            (row.payload as { status: string }).status === "confirmed" &&
            (row.payload as { tier: number }).tier === 1,
        ),
      ).toBe(true);

      // Real isPrepaid (production default, no fake!) confirms a new RSVP on event 2 as tier 1.
      const r2 = await call(buyer, "PUT", `/events/${events[2]!.id}/rsvp`, { body: {} });
      expect(r2.status).toBe(200);
      expect(r2.body.rsvp).toMatchObject({ status: "confirmed", tier: 1 });
    });
  });

  describe("revocation & no refund path", () => {
    it("is gated on N days from clubSettings and pass charge still unpaid (FIFO)", async () => {
      const buyer = await makeMember(t.db);
      const otherBuyer = await makeMember(t.db);
      const { events } = await seedSeriesWithDates({
        passCap: 1,
        passPrice: 900,
        startsOn: "2027-03-04",
        endsOn: "2027-05-27",
        eventDates: [{ date: "2027-04-01" }, { date: "2027-04-08" }, { date: "2027-04-15" }],
      });
      await t.db.insert(clubSettings).values({
        id: 1,
        clubName: "BOLT IF",
      });

      const buy = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
      expect(buy.status).toBe(201);
      const passId = buy.body.pass.id as string;

      // Member RSVPs to two future series events -> confirmed tier 1.
      await call(buyer, "PUT", `/events/${events[0]!.id}/rsvp`, { body: {} });
      await call(buyer, "PUT", `/events/${events[1]!.id}/rsvp`, { body: {} });

      // Unpaid pass is immediately revocable without a waiting period.
      const listImmediate = await call(admin, "GET", "/admin/passes");
      expect(listImmediate.status).toBe(200);
      expect(listImmediate.body.passes[0]).toMatchObject({
        id: passId,
        revocable: true,
        unpaidSek: 900,
      });

      // Advance past event 0's close so only event 1 is open before close.
      clock.set("2027-04-01T12:00:00Z"); // after event 0 close (03-31T18Z), before event 1 close (04-07T18Z).

      // Non-admin cannot revoke.
      expect(
        (await call(buyer, "POST", `/admin/passes/${passId}/revoke`, { body: {} })).status,
      ).toBe(403);

      const revoked = await call(admin, "POST", `/admin/passes/${passId}/revoke`, {
        body: {},
        key: "rev-1",
      });
      expect(revoked.status).toBe(200);
      expect(revoked.body.pass.status).toBe("revoked");
      // S14.1: event 0's close deadline passed while still unclosed. Revocation resolves
      // close FIRST (leaving event 0 closed + confirmed tier 1, retro-charged once at 120 kr)
      // and only downgrades event 1 (still open before close) to requested tier 2.
      expect(revoked.body.downgradedRsvps).toBe(1);
      expect(revoked.body.retroChargedRsvps).toBe(1);
      expect(revoked.body.retroChargedSek).toBe(120);
      const buyerRows = await t.db.select().from(rsvp).where(eq(rsvp.memberId, buyer.id));
      expect(buyerRows.filter((row) => row.eventId === events[0]!.id)[0]).toMatchObject({
        status: "confirmed",
        tier: 1,
      });
      expect(buyerRows.filter((row) => row.eventId === events[1]!.id)[0]).toMatchObject({
        status: "requested",
        tier: 2,
      });

      // Replayed idempotent request returns 200 without duplicating effects.
      const replay = await call(admin, "POST", `/admin/passes/${passId}/revoke`, {
        body: {},
        key: "rev-1",
      });
      expect(replay.status).toBe(200);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");

      // A second distinct key gets 409 pass_already_revoked.
      const second = await call(admin, "POST", `/admin/passes/${passId}/revoke`, { body: {} });
      expect(second.status).toBe(409);
      expect(second.body.error).toBe("pass_already_revoked");

      // Ledger: pass charge was reversed with reason "revocation"; Spring club fee (85 kr)
      // plus retro-charge for already-closed event 0 (120 kr) remain = 205 kr.
      const ledger = createLedgerService({ db: t.db, clock });
      expect(await ledger.balance(buyer.id)).toBe(205);
      const entries = await t.db
        .select()
        .from(ledgerEntry)
        .where(eq(ledgerEntry.memberId, buyer.id));
      expect(entries.some((e) => e.kind === "reversal" && e.reason === "revocation")).toBe(true);

      // Seat was freed: another buyer can now buy the remaining pass!
      const nextBuy = await call(otherBuyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
      expect(nextBuy.status).toBe(201);

      // Event 0 was closed first (confirmed, tier 1, retro-charged once); event 1 was open and downgraded to requested tier 2.
      const [r0] = await t.db
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, events[0]!.id), eq(rsvp.memberId, buyer.id)));
      const [r1] = await t.db
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, events[1]!.id), eq(rsvp.memberId, buyer.id)));
      expect(r0).toMatchObject({ status: "confirmed", tier: 1 });
      expect(r1).toMatchObject({ status: "requested", tier: 2, confirmedAt: null });

      // New RSVP by revoked member is tier 2 requested.
      const r2 = await call(buyer, "PUT", `/events/${events[2]!.id}/rsvp`, { body: {} });
      expect(r2.body.rsvp).toMatchObject({ status: "requested", tier: 2 });

      // Member was notified.
      const notifs = await t.db
        .select()
        .from(notification)
        .where(eq(notification.memberId, buyer.id));
      expect(notifs).toHaveLength(1);
      expect(notifs[0]!.category).toBe("payment_status");

      // Audit recorded pass.revoke.
      const audits = await t.db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.entity, "pass"), eq(auditLog.entityId, passId)));
      expect(audits.some((a) => a.action === "pass.revoke")).toBe(true);
    });

    it("refuses revocation when the pass charge has been paid (FIFO), and has no refund path", async () => {
      const buyer = await makeMember(t.db);
      await seedSeriesWithDates({
        passPrice: 900,
        startsOn: "2027-03-04",
        endsOn: "2027-04-08",
        eventDates: [{ date: "2027-04-01" }, { date: "2027-04-08" }],
      });

      const buy = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
      const passId = buy.body.pass.id as string;

      const ledger = createLedgerService({ db: t.db, clock });
      await ledger.recordPayment({
        memberId: buyer.id,
        amountSek: 985,
        actor: { ...admin, seriesIds: [] },
        idempotencyKey: "pay-full-1",
      });

      // Advance past 21 default days.
      clock.set(new Date(new Date(NOW).getTime() + 25 * DAY_MS));

      const list = await call(admin, "GET", "/admin/passes");
      expect(list.body.passes[0]).toMatchObject({
        id: passId,
        chargeStatus: "paid",
        revocable: false,
      });

      const rev = await call(admin, "POST", `/admin/passes/${passId}/revoke`, { body: {} });
      expect(rev.status).toBe(409);
      expect(rev.body.error).toBe("pass_already_paid");

      // No refund or member-cancel endpoints exist.
      expect((await call(buyer, "DELETE", `/passes/${passId}`)).status).toBe(404);
      expect((await call(buyer, "POST", `/passes/${passId}/refund`, { body: {} })).status).toBe(
        404,
      );
      expect((await call(buyer, "POST", `/passes/${passId}/cancel`, { body: {} })).status).toBe(
        404,
      );
    });

    it("allows revoking a partly paid pass after N days and leaves partial payment as credit", async () => {
      const buyer = await makeMember(t.db);
      await seedSeriesWithDates({
        passPrice: 900,
        startsOn: "2027-03-04",
        endsOn: "2027-04-08",
        eventDates: [{ date: "2027-04-01" }, { date: "2027-04-08" }],
      });
      const buy = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
      const passId = buy.body.pass.id as string;

      const ledger = createLedgerService({ db: t.db, clock });
      await ledger.recordPayment({
        memberId: buyer.id,
        amountSek: 300,
        actor: { ...admin, seriesIds: [] },
        idempotencyKey: "pay-part-1",
      });

      clock.set(new Date(new Date(NOW).getTime() + 25 * DAY_MS));
      const rev = await call(admin, "POST", `/admin/passes/${passId}/revoke`, { body: {} });
      expect(rev.status).toBe(200);
      // 300 kr payment minus 85 kr Spring club fee leaves -215 kr credit after pass revocation.
      expect(await ledger.balance(buyer.id)).toBe(-215);
    });

    it("a waiver-covered part of the pass charge is NOT reversed on revoke (F-I2-001 / #198)", async () => {
      const buyer = await makeMember(t.db);
      await seedSeriesWithDates({
        passPrice: 400,
        startsOn: "2027-03-04",
        endsOn: "2027-04-08",
        eventDates: [{ date: "2027-04-01" }, { date: "2027-04-08" }],
      });
      const buy = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
      const passId = buy.body.pass.id as string;

      // The admin waives 300 of the 400 kr pass charge (within the balance cap).
      const ledger = createLedgerService({ db: t.db, clock });
      await ledger.adjust({
        memberId: buyer.id,
        amountSek: -300,
        reason: "waiver",
        note: "injury, board decision",
        actor: { ...admin, seriesIds: [] },
        idempotencyKey: "w-f198",
      });
      expect(await ledger.balance(buyer.id)).toBe(185); // 400 pass + 85 Spring club fee - 300 waived

      clock.set(new Date(new Date(NOW).getTime() + 25 * DAY_MS));
      const rev = await call(admin, "POST", `/admin/passes/${passId}/revoke`, { body: {} });
      expect(rev.status).toBe(200);

      // FIFO: the waiver first covers the older 85 kr club fee, then 215 kr of the
      // pass charge — so the reversal returns only the un-waived 185 kr. The waived
      // 300 stays forgiven; balance 0 — no credit minted from a waiver (pre-fix: a
      // full -400 reversal leaving -300 of unbacked credit).
      expect(await ledger.balance(buyer.id)).toBe(0);
      const reversal = (await t.db.select().from(ledgerEntry))
        .filter((row) => row.kind === "reversal" && row.reason === "revocation")
        .find((row) => row.reversesEntryId !== null);
      expect(reversal).toMatchObject({ amountSek: -185 });
    });

    it("payments still become credit on revoke when a waiver also covered part (mixed case)", async () => {
      const buyer = await makeMember(t.db);
      await seedSeriesWithDates({
        passPrice: 600,
        startsOn: "2027-03-04",
        endsOn: "2027-04-08",
        eventDates: [{ date: "2027-04-01" }, { date: "2027-04-08" }],
      });
      const buy = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
      const passId = buy.body.pass.id as string;

      const ledger = createLedgerService({ db: t.db, clock });
      await ledger.recordPayment({
        memberId: buyer.id,
        amountSek: 250,
        actor: { ...admin, seriesIds: [] },
        idempotencyKey: "pay-mix",
      });
      await ledger.adjust({
        memberId: buyer.id,
        amountSek: -14,
        reason: "waiver",
        note: "board goodwill",
        actor: { ...admin, seriesIds: [] },
        idempotencyKey: "w-mix",
      });

      clock.set(new Date(new Date(NOW).getTime() + 25 * DAY_MS));
      const rev = await call(admin, "POST", `/admin/passes/${passId}/revoke`, { body: {} });
      expect(rev.status).toBe(200);
      // The 250 kr payment minus the 85 kr club fee it covered (165) is reversed
      // back as credit (it offsets the Option A retro charges); the 14 kr waiver
      // stays forgiven. Reversal = 600 - 14 = 586; balance = 600 + 85 - 250 - 14 - 586 = -165.
      expect(await ledger.balance(buyer.id)).toBe(-165);
      const reversal = (await t.db.select().from(ledgerEntry))
        .filter((row) => row.kind === "reversal" && row.reason === "revocation")
        .find((row) => row.reversesEntryId !== null);
      expect(reversal).toMatchObject({ amountSek: -586 });
    });

    it("applies the self-ledger guard on revocation when another active admin exists", async () => {
      const secondAdmin = await makeMember(t.db, { role: "admin" });
      await seedSeriesWithDates({
        passPrice: 800,
        startsOn: "2027-04-01",
        endsOn: "2027-04-08",
        eventDates: [{ date: "2027-04-01" }, { date: "2027-04-08" }],
      });
      const buy = await call(secondAdmin, "POST", "/passes", { body: { seriesId: "ser_1" } });
      const passId = buy.body.pass.id as string;

      clock.set(new Date(new Date(NOW).getTime() + 25 * DAY_MS));
      const selfRevoke = await call(secondAdmin, "POST", `/admin/passes/${passId}/revoke`, {
        body: {},
      });
      expect(selfRevoke.status).toBe(403);
      expect(selfRevoke.body.error).toBe("self_ledger_blocked");

      // The other admin can revoke it cleanly.
      const otherRevoke = await call(admin, "POST", `/admin/passes/${passId}/revoke`, {
        body: {},
      });
      expect(otherRevoke.status).toBe(200);
    });
  });

  describe("admin grant, guards & idempotency", () => {
    it("allows an admin to grant a comp pass (0 kr) and enforces active member & pass_cap", async () => {
      const m = await makeMember(t.db);
      await seedSeriesWithDates({
        passCap: 2,
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [{ date: "2027-03-04" }, { date: "2027-03-11" }],
      });
      const res = await call(admin, "POST", "/admin/passes", {
        body: { memberId: m.id, seriesId: "ser_1", priceSek: 0 },
      });
      expect(res.status).toBe(201);
      expect(res.body.pass).toMatchObject({
        memberId: m.id,
        seriesId: "ser_1",
        priceCharged: 0,
        grantedBy: admin.id,
      });
      // Comp pass adds 0 kr for the pass, and charges the Spring club fee (85 kr) once.
      const entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, m.id));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ reason: "club_fee", amountSek: 85 });

      // Member receives a payment_status notification disclosing the granted pass and termsNotice.
      const notes = await t.db.select().from(notification).where(eq(notification.memberId, m.id));
      expect(notes).toHaveLength(1);
      expect(notes[0]?.category).toBe("payment_status");
      expect(notes[0]?.body).toContain("granted");
      expect(notes[0]?.body).toContain("Covers your own seat only (not guests).");
      expect(notes[0]?.body.toLowerCase()).toContain("revok");
    });

    it("applies self-ledger guard to 0 kr admin pass grants and flags solo-admin grants in audit", async () => {
      await seedSeriesWithDates({
        passCap: 3,
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [{ date: "2027-03-04" }, { date: "2027-03-11" }],
      });

      // Solo active admin can grant themselves a 0 kr comp pass, flagged in audit.
      const soloRes = await call(admin, "POST", "/admin/passes", {
        body: { memberId: admin.id, seriesId: "ser_1", priceSek: 0 },
        key: "solo-grant-0",
      });
      expect(soloRes.status).toBe(201);
      const soloPassId = soloRes.body.pass.id as string;
      const [soloAudit] = await t.db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.entity, "pass"), eq(auditLog.entityId, soloPassId)));
      expect(JSON.parse(soloAudit?.after ?? "{}")).toMatchObject({ selfLedgerFlagged: true });

      // Adding a second active admin blocks self-grant of a 0 kr comp pass.
      const secondAdmin = await makeMember(t.db, { role: "admin" });
      const blocked = await call(secondAdmin, "POST", "/admin/passes", {
        body: { memberId: secondAdmin.id, seriesId: "ser_1", priceSek: 0 },
        key: "self-grant-blocked",
      });
      expect(blocked.status).toBe(403);
      expect(blocked.body.error).toBe("self_ledger_blocked");
    });

    it("enforces guards and Idempotency-Key on POST routes", async () => {
      const m = await makeMember(t.db);
      const pending = await makeMember(t.db, { status: "pending" });
      await seedSeriesWithDates({
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [{ date: "2027-03-04" }, { date: "2027-03-11" }],
      });

      expect((await call(null, "GET", "/passes/offers")).status).toBe(401);
      expect((await call(pending, "GET", "/passes/offers")).status).toBe(403);
      expect((await call(m, "GET", "/admin/passes")).status).toBe(403);
      expect(
        (await call(m, "POST", "/passes", { body: { seriesId: "ser_1" }, key: null })).status,
      ).toBe(400);
      expect(
        (
          await call(admin, "POST", "/admin/passes", {
            body: { memberId: m.id, seriesId: "ser_1" },
            key: null,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call(admin, "POST", "/admin/passes/pas_missing/revoke", {
            body: {},
            key: null,
          })
        ).status,
      ).toBe(400);

      // Double-tap purchase with the same key charges once.
      const first = await call(m, "POST", "/passes", { body: { seriesId: "ser_1" }, key: "dup-1" });
      const replay = await call(m, "POST", "/passes", {
        body: { seriesId: "ser_1" },
        key: "dup-1",
      });
      expect(first.status).toBe(201);
      expect(replay.status).toBe(201);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await t.db.select().from(pass).where(eq(pass.memberId, m.id))).toHaveLength(1);
    });
  });

  describe("returning-subscriber discounted rate", () => {
    it("offers and charges discountedPassPrice only to eligible members", async () => {
      const returning = await makeMember(t.db, { displayName: "Returning" });
      const regular = await makeMember(t.db, { displayName: "Regular" });
      await seedSeriesWithDates({ passPrice: 1000 });
      await t.db.update(series).set({ discountedPassPrice: 700 }).where(eq(series.id, "ser_1"));
      await t.db
        .insert(seriesDiscountEligible)
        .values({ seriesId: "ser_1", memberId: returning.id });

      const returningOffers = (await call(returning, "GET", "/passes/offers")).body as {
        offers: Array<{ priceSek: number; regularPassPrice: number; discounted: boolean }>;
      };
      expect(returningOffers.offers[0]).toMatchObject({
        priceSek: 700,
        regularPassPrice: 1000,
        discounted: true,
      });

      const regularOffers = (await call(regular, "GET", "/passes/offers")).body as {
        offers: Array<{ priceSek: number; regularPassPrice: number; discounted: boolean }>;
      };
      expect(regularOffers.offers[0]).toMatchObject({
        priceSek: 1000,
        regularPassPrice: 1000,
        discounted: false,
      });

      const buyReturning = await call(returning, "POST", "/passes", {
        body: { seriesId: "ser_1" },
        key: "disc-1",
      });
      expect(buyReturning.status).toBe(201);
      expect((buyReturning.body as { pass: { priceCharged: number } }).pass.priceCharged).toBe(700);

      const buyRegular = await call(regular, "POST", "/passes", {
        body: { seriesId: "ser_1" },
        key: "reg-1",
      });
      expect(buyRegular.status).toBe(201);
      expect((buyRegular.body as { pass: { priceCharged: number } }).pass.priceCharged).toBe(1000);
    });
  });

  describe("admin pass offers", () => {
    it("guards the endpoint for admins and validates memberId", async () => {
      const member = await makeMember(t.db);

      expect((await call(null, "GET", `/admin/passes/offers?memberId=${member.id}`)).status).toBe(
        401,
      );
      expect((await call(member, "GET", `/admin/passes/offers?memberId=${member.id}`)).status).toBe(
        403,
      );

      const missing = await call(admin, "GET", "/admin/passes/offers");
      expect(missing.status).toBe(400);
      expect(missing.body.error).toBe("invalid_member_id");

      const blank = await call(admin, "GET", "/admin/passes/offers?memberId=%20%20");
      expect(blank.status).toBe(400);
      expect(blank.body.error).toBe("invalid_member_id");
    });

    it("returns member-specific offers with returning discount, alreadyOwned, and seatsRemaining", async () => {
      const returning = await makeMember(t.db, { displayName: "Returning" });
      const regular = await makeMember(t.db, { displayName: "Regular" });
      await seedSeriesWithDates({
        passPrice: 1200,
        passCap: 2,
        startsOn: "2027-03-04",
        endsOn: "2027-03-11",
        eventDates: [{ date: "2027-03-04" }, { date: "2027-03-11" }],
      });
      await t.db.update(series).set({ discountedPassPrice: 1000 }).where(eq(series.id, "ser_1"));
      await t.db
        .insert(seriesDiscountEligible)
        .values({ seriesId: "ser_1", memberId: returning.id });

      const retRes = await call(admin, "GET", `/admin/passes/offers?memberId=${returning.id}`);
      expect(retRes.status).toBe(200);
      expect(retRes.body.offers).toHaveLength(1);
      expect(retRes.body.offers[0]).toMatchObject({
        seriesId: "ser_1",
        seriesName: "Thursday XD",
        termName: "Spring 2027",
        priceSek: 1000,
        regularPassPrice: 1200,
        discounted: true,
        remainingEvents: 2,
        totalEvents: 2,
        seatsRemaining: 2,
        alreadyOwned: false,
      });

      const regRes = await call(admin, "GET", `/admin/passes/offers?memberId=${regular.id}`);
      expect(regRes.status).toBe(200);
      expect(regRes.body.offers[0]).toMatchObject({
        seriesId: "ser_1",
        priceSek: 1200,
        regularPassPrice: 1200,
        discounted: false,
        seatsRemaining: 2,
        alreadyOwned: false,
      });

      const grant = await call(admin, "POST", "/admin/passes", {
        body: { memberId: returning.id, seriesId: "ser_1" },
      });
      expect(grant.status).toBe(201);
      expect(grant.body.pass.priceCharged).toBe(1000);

      const retAfter = await call(admin, "GET", `/admin/passes/offers?memberId=${returning.id}`);
      expect(retAfter.status).toBe(200);
      expect(retAfter.body.offers[0]).toMatchObject({
        alreadyOwned: true,
        seatsRemaining: 1,
      });

      const regAfter = await call(admin, "GET", `/admin/passes/offers?memberId=${regular.id}`);
      expect(regAfter.status).toBe(200);
      expect(regAfter.body.offers[0]).toMatchObject({
        alreadyOwned: false,
        seatsRemaining: 1,
      });
    });
  });

  describe("club fee auto-charge on pass", () => {
    it("uses Fall coverage for Spring passes when the term stores the Spring calendar year", async () => {
      const fallPaid = await makeMember(t.db);
      const externalFallPaid = await makeMember(t.db);
      const springJoiner = await makeMember(t.db);
      clock.set("2026-09-01T10:00:00Z");

      expect(
        await call(admin, "POST", "/admin/club-fees/charge", {
          body: { clubYear: 2026, season: "fall", memberIds: [fallPaid.id] },
        }),
      ).toMatchObject({ status: 200, body: { chargedCount: 1 } });
      expect(
        await call(admin, "POST", "/admin/payments", {
          body: { memberId: fallPaid.id, amountSek: 160 },
        }),
      ).toMatchObject({ status: 201, body: { balanceSek: 0 } });
      expect(
        await call(admin, "POST", "/admin/club-fees/mark-external-fall", {
          body: { clubYear: 2026, memberIds: [externalFallPaid.id] },
        }),
      ).toMatchObject({ status: 200, body: { markedCount: 1 } });

      clock.set("2027-01-05T10:00:00Z");
      const { termId, seriesId } = await seedSeriesWithDates({
        startsOn: "2027-01-14",
        endsOn: "2027-01-21",
        passPrice: 900,
      });
      await t.db.update(term).set({ season: "spring", clubYear: 2027 }).where(eq(term.id, termId));

      const review = await call(admin, "GET", `/admin/passes/assignable/${seriesId}`);
      expect(review.status).toBe(200);
      expect(review.body.members).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ memberId: fallPaid.id, clubFeeSek: 0 }),
          expect.objectContaining({ memberId: externalFallPaid.id, clubFeeSek: 0 }),
          expect.objectContaining({ memberId: springJoiner.id, clubFeeSek: 85 }),
        ]),
      );

      expect(await call(fallPaid, "POST", "/passes", { body: { seriesId } })).toMatchObject({
        status: 201,
      });
      expect(
        await call(admin, "POST", "/admin/passes/bulk", {
          body: {
            seriesId,
            eventsCovered: 2,
            assignments: [
              { memberId: externalFallPaid.id, passPriceSek: 900, clubFeeSek: 0 },
              { memberId: springJoiner.id, passPriceSek: 900, clubFeeSek: 85 },
            ],
          },
        }),
      ).toMatchObject({ status: 201, body: { totalChargedSek: 1885 } });

      const ledger = createLedgerService({ db: t.db, clock });
      expect(await ledger.balance(fallPaid.id)).toBe(900);
      expect(await ledger.balance(externalFallPaid.id)).toBe(900);
      expect(await ledger.balance(springJoiner.id)).toBe(985);
      expect(await t.db.select().from(clubFee).where(eq(clubFee.season, "spring"))).toEqual([
        expect.objectContaining({ memberId: springJoiner.id, clubYear: 2026, amountSek: 85 }),
      ]);
    });

    it("charges Fall fee (160) once on first Fall pass and exempts second Fall pass and Spring pass in same clubYear", async () => {
      const m = await makeMember(t.db, { displayName: "Fall Buyer" });
      clock.set("2026-09-01T10:00:00Z");

      await seedSeriesWithDates({
        termId: "term_fall_1",
        seriesId: "ser_fall_1",
        startsOn: "2026-09-03",
        endsOn: "2026-09-10",
        passPrice: 1000,
        eventDates: [{ date: "2026-09-03" }, { date: "2026-09-10" }],
      });
      await seedSeriesWithDates({
        termId: "term_fall_2",
        seriesId: "ser_fall_2",
        startsOn: "2026-09-04",
        endsOn: "2026-09-11",
        passPrice: 500,
        eventDates: [{ date: "2026-09-04" }, { date: "2026-09-11" }],
      });
      await seedSeriesWithDates({
        termId: "term_spring",
        seriesId: "ser_spring",
        startsOn: "2027-01-14",
        endsOn: "2027-01-21",
        passPrice: 800,
        eventDates: [{ date: "2027-01-14" }, { date: "2027-01-21" }],
      });

      const ledger = createLedgerService({ db: t.db, clock });

      // First Fall pass: 1000 + 160 = 1160.
      expect((await call(m, "POST", "/passes", { body: { seriesId: "ser_fall_1" } })).status).toBe(
        201,
      );
      expect(await ledger.balance(m.id)).toBe(1160);

      // Second Fall pass: +500 only (no second club fee).
      expect((await call(m, "POST", "/passes", { body: { seriesId: "ser_fall_2" } })).status).toBe(
        201,
      );
      expect(await ledger.balance(m.id)).toBe(1660);

      // Spring pass in same clubYear (2026/2027): +800 only (no Spring 85 kr fee!).
      expect((await call(m, "POST", "/passes", { body: { seriesId: "ser_spring" } })).status).toBe(
        201,
      );
      expect(await ledger.balance(m.id)).toBe(2460);

      const fees = await t.db
        .select()
        .from(ledgerEntry)
        .where(and(eq(ledgerEntry.memberId, m.id), eq(ledgerEntry.reason, "club_fee")));
      expect(fees).toHaveLength(1);
      expect(fees[0]).toMatchObject({ amountSek: 160, note: "Club fee — Fall 2026/2027" });
    });

    it("charges Spring fee (85) to a Spring-only joiner and skips external_fall_paid members", async () => {
      const springOnly = await makeMember(t.db, { displayName: "Spring Only" });
      const extPaid = await makeMember(t.db, { displayName: "External Fall Paid" });
      clock.set("2027-01-05T10:00:00Z");

      await seedSeriesWithDates({
        termId: "term_spring_27",
        seriesId: "ser_spring_27",
        startsOn: "2027-01-14",
        endsOn: "2027-01-21",
        passPrice: 900,
        eventDates: [{ date: "2027-01-14" }, { date: "2027-01-21" }],
      });

      await t.db.insert(clubFee).values({
        id: "cf_ext_1",
        memberId: extPaid.id,
        clubYear: 2026,
        season: "fall",
        kind: "external_fall_paid",
        amountSek: 0,
        note: "Paid Fall outside app",
        recordedBy: admin.id,
      });

      const ledger = createLedgerService({ db: t.db, clock });

      expect(
        (await call(springOnly, "POST", "/passes", { body: { seriesId: "ser_spring_27" } })).status,
      ).toBe(201);
      expect(await ledger.balance(springOnly.id)).toBe(985);

      expect(
        (await call(extPaid, "POST", "/passes", { body: { seriesId: "ser_spring_27" } })).status,
      ).toBe(201);
      expect(await ledger.balance(extPaid.id)).toBe(900);
    });
  });
});
