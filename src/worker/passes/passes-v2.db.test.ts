import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clubSettings,
  event,
  ledgerEntry,
  notification,
  pass,
  rsvp,
  series,
  seriesCaptain,
  seriesInvitedMember,
  term,
} from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { createEvent } from "../events/model";
import { createLedgerService } from "../ledger/service";
import { requestIdMiddleware } from "../ops/logging";
import { closeEvent } from "../rsvp/close";
import { configureRsvpDeps } from "../rsvp/deps";
import rsvpRoutes from "../rsvp/routes";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import passesRoutes from "./routes";

const NOW = "2027-03-01T10:00:00Z";
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;
type Member = Awaited<ReturnType<typeof makeMember>>;

describe("S14.1 pass coverage boundaries, revoke-preview, overdue close-first revocation", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let admin: Member;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", passesRoutes)
      .route("/", rsvpRoutes);

  async function call(
    as: Member,
    method: "GET" | "POST" | "PUT",
    path: string,
    opts: { body?: unknown; key?: string } = {},
  ) {
    const headers: Record<string, string> = {
      [TEST_IDENTITY_HEADER]: as.clerkUserId,
      "X-Booking-Contract": "2",
    };
    if (method !== "GET") {
      headers["Idempotency-Key"] = opts.key ?? `k_${String(++keySeq)}`;
    }
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await app().request(path, init, testEnv);
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    };
  }

  async function seedSeriesWithDates(dates: string[]) {
    await t.db.insert(term).values({
      id: "t1",
      name: "Spring 2027",
      startsOn: dates[0]!,
      endsOn: dates[dates.length - 1]!,
      status: "active",
    });
    await t.db.insert(series).values({
      id: "ser_1",
      termId: "t1",
      name: "Thu XD",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      location: "Hall A",
      capacity: 4,
      passPrice: 900,
      adhocFee: 120,
      maxGuestsDefault: 1,
      rsvpCloseOffsetMin: 1440,
      shareSlug: "thu-xd-v2",
      passCap: 4,
    });
    const evs = [];
    for (const date of dates) {
      const startsAt = new Date(`${date}T18:00:00Z`);
      const endsAt = new Date(`${date}T19:30:00Z`);
      const rsvpCloseAt = new Date(startsAt.getTime() - 24 * 3_600_000);
      evs.push(
        await createEvent(
          { db: t.db, clock, publishOg: new FakePublishOg() },
          {
            seriesId: "ser_1",
            kind: "series",
            createdBy: admin.id,
            title: `Thu ${date}`,
            format: "Mixed Doubles",
            startsAt,
            endsAt,
            rsvpCloseAt,
            location: "Hall A",
            capacity: 4,
            adhocFee: 120,
            maxGuestsPerMember: 1,
            allocationMode: "tiered",
            bookingPolicy: "v2",
          },
        ),
      );
    }
    return evs;
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
    keySeq = 0;
    await t.db.insert(clubSettings).values({ id: 1, clubName: "BOLT" }).onConflictDoNothing();
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureRsvpDeps({});
    admin = await makeMember(t.db, { role: "admin" });
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  it("Scenario 13: pass bought at exact rsvpCloseAt gives no retroactive coverage (tier 2, charged normally)", async () => {
    const buyer = await makeMember(t.db);
    const evs = await seedSeriesWithDates(["2027-03-04", "2027-03-11"]);
    const ev0 = evs[0]!;

    // Buyer submits RSVP before close as tier 2 requested.
    await call(buyer, "PUT", `/events/${ev0.id}/rsvp`, { body: { guests: [] } });

    // Buyer buys pass at exact rsvpCloseAt of ev0 -> must NOT cover ev0!
    clock.set(ev0.rsvpCloseAt);
    const bought = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
    expect(bought.status).toBe(201);

    // Force a stale tier=1 in DB to prove closeEvent re-verifies live coverage (purchasedAt < rsvpCloseAt).
    await t.db
      .update(rsvp)
      .set({ tier: 1 })
      .where(and(eq(rsvp.eventId, ev0.id), eq(rsvp.memberId, buyer.id)));

    expect(await closeEvent(t.db, clock, ev0.id)).toBe(true);
    const [row] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev0.id), eq(rsvp.memberId, buyer.id)));
    expect(row?.tier).toBe(2);
    expect(row?.status).toBe("confirmed");
    const ev0Charges = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev0.id));
    expect(ev0Charges.map((c) => c.amountSek)).toEqual([120]);
  });

  it("Scenario 14: pass revoked immediately before close downgrades to requested (tier 2), exposes revoke-preview, terms disclosure & member notification", async () => {
    const buyer = await makeMember(t.db);
    const evs = await seedSeriesWithDates(["2027-04-01", "2027-04-08"]);

    const offersRes = await call(buyer, "GET", "/passes/offers");
    const offer = (offersRes.body?.offers as Array<{ termsNotice: string }>)[0]!;
    expect(offer.termsNotice.toLowerCase()).toContain("revok");

    const bought = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
    const passId = (bought.body?.pass as { id: string }).id;
    await call(buyer, "PUT", `/events/${evs[0]!.id}/rsvp`, { body: { guests: ["Guest1"] } });

    // 1 minute before close.
    clock.set(new Date(evs[0]!.rsvpCloseAt.getTime() - 60_000));

    // Non-admin rejected.
    expect((await call(buyer, "GET", `/admin/passes/${passId}/revoke-preview`)).status).toBe(403);

    const preview = await call(admin, "GET", `/admin/passes/${passId}/revoke-preview`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      unpaidSek: 900,
      reverseAmountSek: 900,
      waiverCoverSek: 0,
      overdueClosedCount: 0,
      totalRetroChargeSek: 0,
    });
    expect(preview.body?.affectedOpenSessions).toEqual([
      expect.objectContaining({
        eventId: evs[0]!.id,
        adhocFee: 120,
        activeGuestCount: 1,
      }),
    ]);

    const rev = await call(admin, "POST", `/admin/passes/${passId}/revoke`, { body: {} });
    expect(rev.status).toBe(200);
    expect(rev.body?.downgradedRsvps).toBe(1);
    const [r0] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, evs[0]!.id), eq(rsvp.memberId, buyer.id)));
    expect(r0).toMatchObject({ status: "requested", tier: 2, confirmedAt: null });

    const [note] = await t.db
      .select()
      .from(notification)
      .where(eq(notification.memberId, buyer.id));
    expect(note?.body.toLowerCase()).toContain("cancel before");
    expect(note?.body).toContain("2027-03-31 20:00");
    expect(note?.body).toContain("Stockholm");
  });

  it("reports accessLostOnRevoke accurately for restricted series passes", async () => {
    const evs = await seedSeriesWithDates(["2027-04-01", "2027-04-08"]);
    expect(evs).toHaveLength(2);
    await t.db.update(series).set({ accessMode: "restricted" }).where(eq(series.id, "ser_1"));

    const uninvited = await makeMember(t.db);
    const invited = await makeMember(t.db);
    const captain = await makeMember(t.db);
    await t.db.insert(seriesInvitedMember).values({ seriesId: "ser_1", memberId: invited.id });
    await t.db.insert(seriesCaptain).values({ seriesId: "ser_1", memberId: captain.id });

    const g1 = await call(admin, "POST", "/admin/passes", {
      body: { memberId: uninvited.id, seriesId: "ser_1" },
    });
    const g2 = await call(admin, "POST", "/admin/passes", {
      body: { memberId: invited.id, seriesId: "ser_1" },
    });
    const g3 = await call(admin, "POST", "/admin/passes", {
      body: { memberId: captain.id, seriesId: "ser_1" },
    });
    const g4 = await call(admin, "POST", "/admin/passes", {
      body: { memberId: admin.id, seriesId: "ser_1" },
    });

    const p1 = await call(
      admin,
      "GET",
      `/admin/passes/${(g1.body?.pass as { id: string }).id}/revoke-preview`,
    );
    const p2 = await call(
      admin,
      "GET",
      `/admin/passes/${(g2.body?.pass as { id: string }).id}/revoke-preview`,
    );
    const p3 = await call(
      admin,
      "GET",
      `/admin/passes/${(g3.body?.pass as { id: string }).id}/revoke-preview`,
    );
    const p4 = await call(
      admin,
      "GET",
      `/admin/passes/${(g4.body?.pass as { id: string }).id}/revoke-preview`,
    );

    expect(p1.body?.accessLostOnRevoke).toBe(true);
    expect(p2.body?.accessLostOnRevoke).toBe(false);
    expect(p3.body?.accessLostOnRevoke).toBe(false);
    expect(p4.body?.accessLostOnRevoke).toBe(false);
  });

  it("Scenario 15: pass revoked while close is overdue resolves close FIRST, never downgrades overdue event to requested, never promises time to cancel after close, and never retro-charges twice", async () => {
    const buyer = await makeMember(t.db);
    const evs = await seedSeriesWithDates(["2027-04-01", "2027-04-08"]);
    const ev0 = evs[0]!;
    const ev1 = evs[1]!;

    const bought1 = await call(buyer, "POST", "/passes", { body: { seriesId: "ser_1" } });
    const pass1Id = (bought1.body?.pass as { id: string }).id;
    await call(buyer, "PUT", `/events/${ev0.id}/rsvp`, { body: { guests: [] } });
    await call(buyer, "PUT", `/events/${ev1.id}/rsvp`, { body: { guests: [] } });

    // Move past ev0 close (overdue, closedProcessedAt IS NULL), before ev1 close.
    clock.set(new Date(ev0.rsvpCloseAt.getTime() + 60_000));

    // Preview closes ev0 first, sets Cache-Control: no-store, and shows ev0 as retro-charged (not affectedOpenSessions).
    const preview = await call(admin, "GET", `/admin/passes/${pass1Id}/revoke-preview`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("Cache-Control")).toBe("no-store");
    expect(preview.body).toMatchObject({
      overdueClosedCount: 1,
      totalRetroChargeSek: 120,
    });
    expect(preview.body?.affectedOpenSessions).toEqual([
      expect.objectContaining({ eventId: ev1.id }),
    ]);
    expect(preview.body?.retroChargedSessions).toEqual([
      expect.objectContaining({ eventId: ev0.id, adhocFee: 120 }),
    ]);

    const rev1 = await call(admin, "POST", `/admin/passes/${pass1Id}/revoke`, { body: {} });
    expect(rev1.status).toBe(200);
    expect(rev1.body).toMatchObject({
      downgradedRsvps: 1,
      retroChargedRsvps: 1,
      retroChargedSek: 120,
    });

    const [ev0After] = await t.db.select().from(event).where(eq(event.id, ev0.id));
    expect(ev0After?.status).toBe("closed");
    expect(ev0After?.closedProcessedAt).not.toBeNull();

    const [r0] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev0.id), eq(rsvp.memberId, buyer.id)));
    expect(r0?.status).toBe("confirmed");
    expect(r0?.activeChargeEntryId).not.toBeNull();

    const [r1] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev1.id), eq(rsvp.memberId, buyer.id)));
    expect(r1).toMatchObject({ status: "requested", tier: 2 });

    // Simulate a second pass revoked later (with an older purchasedAt covering ev0) -> ev0 MUST NOT be billed twice.
    await t.db.insert(pass).values({
      id: "pas_second_overlap",
      memberId: buyer.id,
      seriesId: "ser_1",
      priceCharged: 500,
      eventsCovered: 1,
      status: "active",
      purchasedAt: new Date(NOW),
    });
    const ledger = createLedgerService({ db: t.db, clock });
    await ledger.charge({
      memberId: buyer.id,
      amountSek: 500,
      reason: "pass",
      passId: "pas_second_overlap",
      idempotencyKey: "pass:pas_second_overlap",
    });
    const rev2 = await call(admin, "POST", `/admin/passes/pas_second_overlap/revoke`, { body: {} });
    expect(rev2.status).toBe(200);
    expect(rev2.body?.retroChargedRsvps).toBe(0);

    const ev0Charges = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev0.id));
    expect(ev0Charges).toHaveLength(1);
    expect(ev0Charges[0]?.amountSek).toBe(120);

    // Notification for rev1 distinguishes the billed closed session from the upcoming downgraded RSVP;
    // notification for overdue-only revocation (rev2) never promises time to cancel after close.
    const notes = await t.db.select().from(notification).where(eq(notification.memberId, buyer.id));
    const rev1Note = notes.find((n) => n.idempotencyKey === `pass-revoke:${pass1Id}`);
    expect(rev1Note?.body).toContain("1 upcoming RSVP(s) were moved to requested");
    expect(rev1Note?.body).toContain(
      "1 closed session(s) were billed at the drop-in rate (120 kr total).",
    );
    const rev2Note = notes.find((n) => n.idempotencyKey === "pass-revoke:pas_second_overlap");
    expect(rev2Note?.body.toLowerCase()).not.toContain("cancel before");
  });

  it("retro-charges late_cancelled tier-1 sessions on v2 and unrefilled legacy, skipping refilled legacy", async () => {
    const buyer = await makeMember(t.db);
    await t.db.insert(term).values({
      id: "trm_lc_rev",
      name: "Spring 2027 LC",
      startsOn: "2027-01-01",
      endsOn: "2027-06-30",
      status: "active",
    });
    await t.db.insert(series).values({
      id: "ser_lc_rev",
      termId: "trm_lc_rev",
      name: "Tuesday LC",
      format: "Mixed Doubles",
      weekday: 2,
      startTime: "18:00",
      durationMin: 90,
      capacity: 12,
      passPrice: 600,
      adhocFee: 100,
      maxGuestsDefault: 1,
      shareSlug: "tue-lc-rev",
      passCap: 6,
    });
    const issued = await call(buyer, "POST", "/passes", {
      body: { seriesId: "ser_lc_rev" },
    });
    expect(issued.status).toBe(201);
    const passId = (issued.body as { pass: { id: string } }).pass.id;

    const base = {
      seriesId: "ser_lc_rev",
      kind: "series" as const,
      createdBy: admin.id,
      format: "Mixed Doubles" as const,
      capacity: 12,
      adhocFee: 100,
      maxGuestsPerMember: 1,
      allocationMode: "tiered" as const,
      status: "closed" as const,
      rsvpCloseAt: new Date("2027-03-05T12:00:00Z"),
      closedProcessedAt: new Date("2027-03-05T12:00:00Z"),
      startsAt: new Date("2027-03-06T18:00:00Z"),
      endsAt: new Date("2027-03-06T19:30:00Z"),
    };
    await t.db.insert(event).values([
      { ...base, id: "evt_lc_v2", title: "LC V2", bookingPolicy: "v2", shareSlug: "lc-v2" },
      {
        ...base,
        id: "evt_lc_leg_un",
        title: "LC Leg Unref",
        bookingPolicy: "legacy",
        shareSlug: "lc-leg-un",
      },
      {
        ...base,
        id: "evt_lc_leg_ref",
        title: "LC Leg Ref",
        bookingPolicy: "legacy",
        shareSlug: "lc-leg-ref",
      },
    ]);
    await t.db.insert(rsvp).values([
      {
        id: "rsv_lc_v2",
        eventId: "evt_lc_v2",
        memberId: buyer.id,
        status: "late_cancelled",
        tier: 1,
        requestedAt: new Date("2027-03-02T10:00:00Z"),
        confirmedAt: new Date("2027-03-05T12:00:00Z"),
        cancelledAt: new Date("2027-03-05T14:00:00Z"),
        refilled: true,
      },
      {
        id: "rsv_lc_leg_un",
        eventId: "evt_lc_leg_un",
        memberId: buyer.id,
        status: "late_cancelled",
        tier: 1,
        requestedAt: new Date("2027-03-02T10:00:00Z"),
        confirmedAt: new Date("2027-03-05T12:00:00Z"),
        cancelledAt: new Date("2027-03-05T14:00:00Z"),
        refilled: false,
      },
      {
        id: "rsv_lc_leg_ref",
        eventId: "evt_lc_leg_ref",
        memberId: buyer.id,
        status: "late_cancelled",
        tier: 1,
        requestedAt: new Date("2027-03-02T10:00:00Z"),
        confirmedAt: new Date("2027-03-05T12:00:00Z"),
        cancelledAt: new Date("2027-03-05T14:00:00Z"),
        refilled: true,
      },
    ]);

    const prev = await call(admin, "GET", `/admin/passes/${passId}/revoke-preview`);
    expect(prev.status).toBe(200);
    const prevBody = prev.body as {
      retroChargedSessions: Array<{ eventId: string }>;
      totalRetroChargeSek: number;
    };
    expect(prevBody.retroChargedSessions.map((s) => s.eventId).sort()).toEqual([
      "evt_lc_leg_un",
      "evt_lc_v2",
    ]);
    expect(prevBody.totalRetroChargeSek).toBe(200);

    const rev = await call(admin, "POST", `/admin/passes/${passId}/revoke`, { body: {} });
    expect(rev.status).toBe(200);
    expect(rev.body?.retroChargedRsvps).toBe(2);
    expect(rev.body?.retroChargedSek).toBe(200);
  });
});
