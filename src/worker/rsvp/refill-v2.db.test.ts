import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  auditLog,
  clubSettings,
  event,
  guest,
  ledgerEntry,
  member,
  notification,
  rsvp,
  series,
  term,
} from "../../../db/schema";
import attendanceRoutes from "../attendance/routes";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import { createLedgerService } from "../ledger/service";
import { requestIdMiddleware } from "../ops/logging";
import {
  createTestDatabase,
  waitForBlockedTransaction,
  type TestDatabase,
} from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import capacityRoutes from "./capacity";
import claimRoutes from "./claim";
import { closeEvent } from "./close";
import { configureRsvpDeps } from "./deps";
import eventchangeRoutes from "./eventchange";
import organizerRoutes from "./organizer";
import postcloseRoutes from "./postclose";
import { afterSeatsFilled } from "./refill";
import rsvpRoutes from "./routes";

const NOW = "2027-04-01T12:00:00Z";
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(new Date(NOW).getTime() + hours * HOUR);
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

/** Plan §5.2 reconciliation invariants: integer kronor, exact balance sum, one unreversed charge per uncovered confirmed seat. */
async function assertEventReconciled(
  db: TestDatabase["db"],
  eventId: string,
  expectedBalanceByMember: Record<string, number>,
): Promise<void> {
  const entries = await db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, eventId));
  for (const row of entries) {
    expect(
      Number.isInteger(row.amountSek),
      `non-integer ledger amount ${String(row.amountSek)}`,
    ).toBe(true);
  }

  for (const [memberId, expected] of Object.entries(expectedBalanceByMember)) {
    const memberEntries = entries.filter((e) => e.memberId === memberId);
    const sum = memberEntries.reduce((acc, e) => acc + e.amountSek, 0);
    expect(sum, `balance mismatch for ${memberId}`).toBe(expected);
  }

  const reversedIds = new Set(
    entries
      .filter((e) => e.kind === "reversal" && e.reversesEntryId)
      .map((e) => e.reversesEntryId!),
  );
  const liveCharges = entries.filter((e) => e.kind === "charge" && !reversedIds.has(e.id));

  // No duplicate unreversed charges for the same seat (memberId, guestId).
  const seatKeys = new Set<string>();
  for (const c of liveCharges) {
    const seatKey = `${c.memberId}:${c.guestId ?? "self"}`;
    expect(seatKeys.has(seatKey), `duplicate unreversed charge for ${seatKey}`).toBe(false);
    seatKeys.add(seatKey);
  }

  const [ev] = await db.select().from(event).where(eq(event.id, eventId));
  if (!ev || ev.status !== "closed" || ev.kind === "member_oneoff") return;
  const fee = ev.adhocFeeMode === "total" ? (ev.settledShareSek ?? 0) : ev.adhocFee;
  if (fee <= 0) return;

  const rsvps = await db.select().from(rsvp).where(eq(rsvp.eventId, eventId));
  for (const r of rsvps) {
    if (r.status === "confirmed" && !(ev.kind === "series" && r.tier === 1)) {
      expect(
        seatKeys.has(`${r.memberId}:self`),
        `missing charge for confirmed member ${r.memberId}`,
      ).toBe(true);
    }
    const gs = await db.select().from(guest).where(eq(guest.rsvpId, r.id));
    for (const g of gs) {
      if (g.status === "confirmed") {
        expect(
          seatKeys.has(`${r.memberId}:${g.id}`),
          `missing charge for confirmed guest ${g.id}`,
        ).toBe(true);
      }
    }
  }
}

describe("S14.1 v2 financial lifecycle: cancellations, replacements, re-entry", () => {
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
      .route("/", capacityRoutes)
      .route("/", eventchangeRoutes)
      .route("/", organizerRoutes)
      .route("/", attendanceRoutes);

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
        startTime: "19:00",
        durationMin: 90,
        location: "Hall X",
        capacity: 16,
        passPrice: 1000,
        adhocFee: 85,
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
        createdBy: adminId,
        title: "Thursday Mixed",
        format: "Mixed Doubles",
        startsAt: at(48),
        endsAt: at(50),
        location: "Hall X",
        capacity: 8,
        adhocFee: 85,
        maxGuestsPerMember: 2,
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

  it("Scenario 1 & 2: Anders cancels before close (0 kr) vs late cancel (85 kr remains, first_late_cancelled_at stamped)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const anders = await makeMember(t.db, { displayName: "Anders" });
    const beforeEv = await seedSeriesEvent(admin.id);
    const lateEv = await seedSeriesEvent(admin.id);

    await send("PUT", `/events/${beforeEv.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });
    expect((await send("DELETE", `/events/${beforeEv.id}/rsvp`, anders.clerkUserId)).status).toBe(
      200,
    );

    await send("PUT", `/events/${lateEv.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });

    clock.set(at(24));
    expect(await closeEvent(t.db, clock, beforeEv.id)).toBe(true);
    expect(await closeEvent(t.db, clock, lateEv.id)).toBe(true);

    await assertEventReconciled(t.db, beforeEv.id, { [anders.id]: 0 });

    clock.set(at(25));
    const lc = await send("POST", `/events/${lateEv.id}/rsvp/late-cancel`, anders.clerkUserId, {
      body: { action: "late_cancel" },
    });
    expect(lc.status).toBe(200);

    await assertEventReconciled(t.db, lateEv.id, { [anders.id]: 85 });
    const [row] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, lateEv.id), eq(rsvp.memberId, anders.id)));
    expect(row?.status).toBe("late_cancelled");
    expect(row?.firstLateCancelledAt?.toISOString()).toBe(at(25).toISOString());
    expect(row?.activeChargeEntryId).toBeNull();
    expect(row?.activeChargeReused).toBe(false);
  });

  describe("Scenario 3: Johan replaces Anders — zero reversal and zero 'Spot refilled' across ALL 4 fill paths", () => {
    it("fill path 1: offer claim (claimSpot)", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const anders = await makeMember(t.db, { displayName: "Anders" });
      const johan = await makeMember(t.db, { displayName: "Johan" });
      const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

      await send("PUT", `/events/${ev.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });
      clock.advance(1_000);
      await send("PUT", `/events/${ev.id}/rsvp`, johan.clerkUserId, { body: { guests: [] } });

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // Inside cutoff (48h - 2h = 46h) -> Johan is offered, not auto-promoted.
      clock.set(at(46));
      await send("POST", `/events/${ev.id}/rsvp/late-cancel`, anders.clerkUserId, {
        body: { action: "late_cancel" },
      });
      const [johanOffer] = await t.db
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, johan.id)));
      const claim = await send("POST", `/events/${ev.id}/claim`, johan.clerkUserId, {
        body: { offerId: johanOffer!.offerId, expectedFeeSek: 85 },
      });
      expect(claim.status).toBe(200);

      await assertEventReconciled(t.db, ev.id, { [anders.id]: 85, [johan.id]: 85 });
      const notifs = await t.db
        .select()
        .from(notification)
        .where(eq(notification.memberId, anders.id));
      expect(notifs.some((n) => n.title === "Spot refilled")).toBe(false);
      const entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id));
      expect(entries.filter((e) => e.kind === "reversal")).toHaveLength(0);
    });

    it("fill path 2: direct late join (putLateRsvp)", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const anders = await makeMember(t.db, { displayName: "Anders" });
      const johan = await makeMember(t.db, { displayName: "Johan" });
      const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

      await send("PUT", `/events/${ev.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      clock.set(at(26));
      await send("POST", `/events/${ev.id}/rsvp/late-cancel`, anders.clerkUserId, {
        body: { action: "late_cancel" },
      });
      clock.set(at(27));
      const join = await send("PUT", `/events/${ev.id}/rsvp/late`, johan.clerkUserId, {
        body: { action: "join", guests: [], expectedFeeSek: 85 },
      });
      expect(join.status).toBe(200);

      await assertEventReconciled(t.db, ev.id, { [anders.id]: 85, [johan.id]: 85 });
      const notifs = await t.db
        .select()
        .from(notification)
        .where(eq(notification.memberId, anders.id));
      expect(notifs.some((n) => n.title === "Spot refilled")).toBe(false);
    });

    it("fill path 3: organizer add (organizerAddMember)", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const anders = await makeMember(t.db, { displayName: "Anders" });
      const johan = await makeMember(t.db, { displayName: "Johan" });
      const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

      await send("PUT", `/events/${ev.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      clock.set(at(46));
      await send("POST", `/events/${ev.id}/rsvp/late-cancel`, anders.clerkUserId, {
        body: { action: "late_cancel" },
      });
      const addPrev = await (
        await send("POST", `/events/${ev.id}/roster/add/preview`, admin.clerkUserId, {
          body: { memberId: johan.id },
        })
      ).json<{ preview: { expected: unknown } }>();
      const add = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
        body: { memberId: johan.id, expected: addPrev.preview.expected },
      });
      expect(add.status).toBe(200);

      await assertEventReconciled(t.db, ev.id, { [anders.id]: 85, [johan.id]: 85 });
      const notifs = await t.db
        .select()
        .from(notification)
        .where(eq(notification.memberId, anders.id));
      expect(notifs.some((n) => n.title === "Spot refilled")).toBe(false);
    });

    it("fill path 4: capacity increase (changeEventCapacity)", async () => {
      const admin = await makeMember(t.db, { role: "admin" });
      const anders = await makeMember(t.db, { displayName: "Anders" });
      const w1 = await makeMember(t.db, { displayName: "W1" });
      const johan = await makeMember(t.db, { displayName: "Johan" });
      const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

      await send("PUT", `/events/${ev.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });
      clock.advance(1_000);
      await send("PUT", `/events/${ev.id}/rsvp`, w1.clerkUserId, { body: { guests: [] } });
      clock.advance(1_000);
      await send("PUT", `/events/${ev.id}/rsvp`, johan.clerkUserId, { body: { guests: [] } });

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // Late-cancel stamps cancelledAtCapacity=1; on v2, raising to 2 keeps w1 & johan offered (NOT auto-promoted).
      clock.set(at(26));
      await send("POST", `/events/${ev.id}/rsvp/late-cancel`, anders.clerkUserId, {
        body: { action: "late_cancel" },
      });
      clock.set(at(27));
      const raisePrev = await (
        await send("POST", `/events/${ev.id}/capacity/preview`, admin.clerkUserId, {
          body: { capacity: 2 },
        })
      ).json<{ preview: { expected: unknown } }>();
      const raise = await send("PATCH", `/events/${ev.id}/capacity`, admin.clerkUserId, {
        body: { capacity: 2, expected: raisePrev.preview.expected },
      });
      expect(raise.status).toBe(200);

      const [w1Offer] = await t.db
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, w1.id)));
      const [johanOffer] = await t.db
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, johan.id)));
      expect(w1Offer?.status).toBe("offered");
      expect(johanOffer?.status).toBe("offered");
      await assertEventReconciled(t.db, ev.id, { [anders.id]: 85, [w1.id]: 0, [johan.id]: 0 });

      expect(
        (
          await send("POST", `/events/${ev.id}/claim`, w1.clerkUserId, {
            body: { offerId: w1Offer!.offerId, expectedFeeSek: 85 },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await send("POST", `/events/${ev.id}/claim`, johan.clerkUserId, {
            body: { offerId: johanOffer!.offerId, expectedFeeSek: 85 },
          })
        ).status,
      ).toBe(200);

      await assertEventReconciled(t.db, ev.id, { [anders.id]: 85, [w1.id]: 85, [johan.id]: 85 });
      const notifs = await t.db
        .select()
        .from(notification)
        .where(eq(notification.memberId, anders.id));
      expect(notifs.some((n) => n.title === "Spot refilled")).toBe(false);
    });
  });

  it("Scenarios 4, 5 & 6: Erik (pass) and Anders cancel in either order at 7/8 and 8/8 -> identical outcome, and returning to 7/8 or 8/8 keeps original obligations", async () => {
    const admin = await makeMember(t.db, { role: "admin" });

    for (const rosterSize of [7, 8] as const) {
      const outcomes: Array<Record<string, number>> = [];
      for (const order of ["erik-first", "anders-first"] as const) {
        const erik = await makeMember(t.db, { displayName: "Erik" });
        const anders = await makeMember(t.db, { displayName: "Anders" });
        const others = await Promise.all(
          Array.from({ length: rosterSize - 2 }, () => makeMember(t.db)),
        );
        const ev = await seedSeriesEvent(admin.id, { capacity: 8 });
        prepaid.markPrepaid(erik.id, ev.id);

        await send("PUT", `/events/${ev.id}/rsvp`, erik.clerkUserId, { body: { guests: [] } });
        await send("PUT", `/events/${ev.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });
        for (const m of others) {
          await send("PUT", `/events/${ev.id}/rsvp`, m.clerkUserId, { body: { guests: [] } });
        }

        clock.set(at(25));
        await closeEvent(t.db, clock, ev.id);

        clock.set(at(26));
        const first = order === "erik-first" ? erik : anders;
        const second = order === "erik-first" ? anders : erik;
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, first.clerkUserId, {
          body: { action: "late_cancel" },
        });
        clock.advance(1_000);
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, second.clerkUserId, {
          body: { action: "late_cancel" },
        });

        // Return both so roster returns to 7/8 or 8/8 -> original obligations unchanged.
        const newcomers = await Promise.all([makeMember(t.db), makeMember(t.db)]);
        clock.advance(1_000);
        await send("PUT", `/events/${ev.id}/rsvp/late`, newcomers[0].clerkUserId, {
          body: { action: "join", guests: [], expectedFeeSek: 85 },
        });
        await send("PUT", `/events/${ev.id}/rsvp/late`, newcomers[1].clerkUserId, {
          body: { action: "join", guests: [], expectedFeeSek: 85 },
        });

        const [erikRow] = await t.db
          .select()
          .from(rsvp)
          .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, erik.id)));
        expect(erikRow?.status).toBe("late_cancelled");
        expect(erikRow?.firstLateCancelledAt).not.toBeNull();

        const expected: Record<string, number> = {
          [erik.id]: 0,
          [anders.id]: 85,
          [newcomers[0].id]: 85,
          [newcomers[1].id]: 85,
        };
        for (const m of others) expected[m.id] = 85;
        await assertEventReconciled(t.db, ev.id, expected);

        outcomes.push({ erik: 0, anders: 85, newcomer0: 85, newcomer1: 85 });
        clock.set(NOW);
      }
      expect(outcomes[0]).toEqual(outcomes[1]);
    }
  });

  it("Scenarios 7 & 8: Anders returns, waits, withdraws/rejoins and claims (reusing 85 kr once, preserving firstLateCancelledAt), and captain removal keeps retained 85 kr intact", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const anders = await makeMember(t.db, { displayName: "Anders" });
    const johan = await makeMember(t.db, { displayName: "Johan" });
    const ev = await seedSeriesEvent(admin.id, { capacity: 1 });

    await send("PUT", `/events/${ev.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });
    clock.set(at(25));
    await closeEvent(t.db, clock, ev.id);

    // Late cancel at T+26 -> stamps firstLateCancelledAt, retains 85 kr.
    const firstLateAt = at(26);
    clock.set(firstLateAt);
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, anders.clerkUserId, {
      body: { action: "late_cancel" },
    });

    // Johan takes the spot -> event full (1/1).
    clock.set(at(27));
    await send("PUT", `/events/${ev.id}/rsvp/late`, johan.clerkUserId, {
      body: { action: "join", guests: [], expectedFeeSek: 85 },
    });

    // Anders returns while full (waitlisted), withdraws (cancelled), rejoins (waitlisted).
    clock.set(at(28));
    expect(
      (
        await send("PUT", `/events/${ev.id}/rsvp/late`, anders.clerkUserId, {
          body: { action: "waitlist_join", guests: [] },
        })
      ).status,
    ).toBe(200);
    clock.set(at(29));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, anders.clerkUserId, {
      body: { action: "leave" },
    });
    clock.set(at(30));
    await send("PUT", `/events/${ev.id}/rsvp/late`, anders.clerkUserId, {
      body: { action: "waitlist_join", guests: [] },
    });

    // Inside cutoff (46h): Johan cancels -> Anders offered -> Anders claims!
    clock.set(at(46));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, johan.clerkUserId, {
      body: { action: "late_cancel" },
    });
    const [andersOffer] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, anders.id)));
    const claim = await send("POST", `/events/${ev.id}/claim`, anders.clerkUserId, {
      body: { offerId: andersOffer!.offerId, expectedFeeSek: 0 },
    });
    expect(claim.status).toBe(200);

    await assertEventReconciled(t.db, ev.id, { [anders.id]: 85, [johan.id]: 85 });
    const [returnedRow] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, anders.id)));
    expect(returnedRow?.status).toBe("confirmed");
    expect(returnedRow?.firstLateCancelledAt?.toISOString()).toBe(firstLateAt.toISOString());
    expect(returnedRow?.activeChargeEntryId).not.toBeNull();
    expect(returnedRow?.activeChargeReused).toBe(true);

    // Scenario 8: admin corrects Anders' return -> retained 85 kr stays intact!
    clock.set(at(47));
    const remPrev = await (
      await send("POST", `/events/${ev.id}/roster/remove/preview`, admin.clerkUserId, {
        body: { memberId: anders.id, reason: "admin_correction" },
      })
    ).json<{ preview: { expected: unknown } }>();
    const rem = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: anders.id,
        reason: "admin_correction",
        note: "Mistaken return entry",
        expected: remPrev.preview.expected,
      },
    });
    expect(rem.status).toBe(200);

    await assertEventReconciled(t.db, ev.id, { [anders.id]: 85, [johan.id]: 85 });
    const [afterRemove] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, anders.id)));
    expect(afterRemove?.firstLateCancelledAt?.toISOString()).toBe(firstLateAt.toISOString());
    expect(afterRemove?.activeChargeEntryId).toBeNull();
    expect(afterRemove?.activeChargeReused).toBe(false);
  });

  it("Scenario 9 & 10: covered host with confirmed guest; Ravi (prior late-cancel) & Lina (waitlisted) untouched by later host reversal", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host9 = await makeMember(t.db, { displayName: "CoveredHost9" });
    const ev9 = await seedSeriesEvent(admin.id, { capacity: 4 });
    prepaid.markPrepaid(host9.id, ev9.id);

    await send("PUT", `/events/${ev9.id}/rsvp`, host9.clerkUserId, { body: { guests: ["G9"] } });
    clock.set(at(25));
    await closeEvent(t.db, clock, ev9.id);
    clock.set(at(26));
    await send("POST", `/events/${ev9.id}/rsvp/late-cancel`, host9.clerkUserId, {
      body: { action: "late_cancel" },
    });
    // Covered host = 0 kr, guest fee = 85 kr.
    await assertEventReconciled(t.db, ev9.id, { [host9.id]: 85 });

    // Scenario 10: Ravi confirmed + Lina waitlisted under covered host.
    clock.set(NOW);
    const host10 = await makeMember(t.db, { displayName: "CoveredHost10" });
    const ev10 = await seedSeriesEvent(admin.id, { capacity: 2, startsAt: at(72), endsAt: at(74) });
    prepaid.markPrepaid(host10.id, ev10.id);

    const put10 = await send("PUT", `/events/${ev10.id}/rsvp`, host10.clerkUserId, {
      body: { guests: ["Ravi", "Lina"] },
    });
    const host10Guests = (
      await put10.json<{ rsvp: { guests: Array<{ id: string; name: string }> } }>()
    ).rsvp.guests;
    const ravi = host10Guests.find((g) => g.name === "Ravi")!;
    const lina = host10Guests.find((g) => g.name === "Lina")!;

    clock.set(at(25));
    await closeEvent(t.db, clock, ev10.id);
    // host10 (0) + Ravi (85 confirmed) + Lina (0 waitlisted) = 85 kr.
    await assertEventReconciled(t.db, ev10.id, { [host10.id]: 85 });

    // Ravi cancels late inside the 3h offer phase (at(70) for startsAt=at(72)) so Lina waits (not auto-promoted; S14.2 removes auto-promote entirely).
    clock.set(at(70));
    const raviCancel = await send(
      "POST",
      `/events/${ev10.id}/rsvp/late-cancel`,
      host10.clerkUserId,
      {
        body: { action: "late_cancel", guestId: ravi.id },
      },
    );
    expect(raviCancel.status).toBe(200);
    await assertEventReconciled(t.db, ev10.id, { [host10.id]: 85 });

    // Material change opens 24h free-cancel window; host cancels inside it.
    clock.set(at(70.5));
    expect(
      (
        await send("PATCH", `/events/${ev10.id}/details`, admin.clerkUserId, {
          body: { location: "Hall Y" },
        })
      ).status,
    ).toBe(200);

    clock.set(at(71));
    expect(
      (
        await send("POST", `/events/${ev10.id}/rsvp/late-cancel`, host10.clerkUserId, {
          body: { action: "late_cancel" },
        })
      ).status,
    ).toBe(200);

    // Ravi's 85 kr fee must STILL stand (zero reversal), and Lina has zero charge/reversal!
    await assertEventReconciled(t.db, ev10.id, { [host10.id]: 85 });
    const [raviRow] = await t.db.select().from(guest).where(eq(guest.id, ravi.id));
    const [linaRow] = await t.db.select().from(guest).where(eq(guest.id, lina.id));
    expect(raviRow?.status).toBe("late_cancelled");
    expect(raviRow?.firstLateCancelledAt?.toISOString()).toBe(at(70).toISOString());
    expect(linaRow?.firstLateCancelledAt).toBeNull();
    const ev10Reversals = (
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev10.id))
    ).filter((e) => e.kind === "reversal");
    expect(ev10Reversals).toHaveLength(0);
  });

  it("Scenario 17: no-show via PUT /events/:id/attendance causes zero ledger change", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, { capacity: 2 });

    await send("PUT", `/events/${ev.id}/rsvp`, player.clerkUserId, { body: { guests: [] } });
    clock.set(at(25));
    await closeEvent(t.db, clock, ev.id);

    const [playerRsvp] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, player.id)));
    const before = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id));

    clock.set(at(49));
    const markRes = await send("PUT", `/events/${ev.id}/attendance`, admin.clerkUserId, {
      body: { rsvps: [{ id: playerRsvp!.id, attendance: "no_show" }] },
    });
    expect(markRes.status).toBe(200);

    const [marked] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, player.id)));
    expect(marked?.attendance).toBe("no_show");
    const after = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id));
    expect(after).toEqual(before);
    await assertEventReconciled(t.db, ev.id, { [player.id]: 85 });
  });

  it("Legacy regression: booking_policy = 'legacy' still refunds late canceller on refill", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const m1 = await makeMember(t.db);
    const m2 = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, {
      capacity: 1,
      adhocFee: 85,
      bookingPolicy: "legacy",
    });

    await send("PUT", `/events/${ev.id}/rsvp`, m1.clerkUserId, { body: { guests: [] } });
    clock.set(at(25));
    await closeEvent(t.db, clock, ev.id);

    clock.set(at(26));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, m1.clerkUserId, {
      body: {},
    });
    clock.set(at(27));
    await send("PUT", `/events/${ev.id}/rsvp/late`, m2.clerkUserId, { body: { guests: [] } });

    await assertEventReconciled(t.db, ev.id, { [m1.id]: 0, [m2.id]: 85 });
    const notifs = await t.db.select().from(notification).where(eq(notification.memberId, m1.id));
    expect(notifs.some((n) => n.title === "Spot refilled")).toBe(true);
  });

  it("clears the remaining fee when a grandfathered late cancellation with a partial waiver is refilled", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const first = await makeMember(t.db);
    const replacement = await makeMember(t.db);
    const ev = await seedSeriesEvent(admin.id, {
      capacity: 1,
      adhocFee: 85,
      bookingPolicy: "legacy",
    });

    expect(
      (await send("PUT", `/events/${ev.id}/rsvp`, first.clerkUserId, { body: { guests: [] } }))
        .status,
    ).toBe(200);
    clock.set(at(25));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
    clock.set(at(26));
    expect(
      (await send("POST", `/events/${ev.id}/rsvp/late-cancel`, first.clerkUserId, { body: {} }))
        .status,
    ).toBe(200);

    const ledger = createLedgerService({ db: t.db, clock });
    await ledger.adjust({
      memberId: first.id,
      amountSek: -30,
      reason: "waiver",
      note: "Partial waiver",
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "refill-review-waiver",
    });
    expect(await ledger.balance(first.id)).toBe(55);
    clock.set(at(27));
    expect(
      (
        await send("PUT", `/events/${ev.id}/rsvp/late`, replacement.clerkUserId, {
          body: { guests: [] },
        })
      ).status,
    ).toBe(200);

    const [original] = await t.db
      .select({ refilled: rsvp.refilled })
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, first.id)));
    expect(original?.refilled).toBe(true);
    expect(await ledger.balance(first.id)).toBe(0);
    const [reversal] = await t.db
      .select()
      .from(ledgerEntry)
      .where(
        and(
          eq(ledgerEntry.eventId, ev.id),
          eq(ledgerEntry.memberId, first.id),
          eq(ledgerEntry.kind, "reversal"),
        ),
      );
    expect(reversal?.amountSek).toBe(-55);
    const [notice] = await t.db
      .select()
      .from(notification)
      .where(and(eq(notification.memberId, first.id), eq(notification.title, "Spot refilled")));
    expect(notice?.body).toContain("55 kr");
  });

  it("locks payers in the same order across legacy refills", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const firstLock = await makeMember(t.db, { id: "refill_a" });
    const firstCancel = await makeMember(t.db, { id: "refill_b" });
    const ev = await seedSeriesEvent(admin.id, {
      capacity: 2,
      bookingPolicy: "legacy",
      status: "closed",
    });
    const ledger = createLedgerService({ db: t.db, clock });

    for (const [memberId, cancelledAt] of [
      [firstCancel.id, at(26)],
      [firstLock.id, at(27)],
    ] as const) {
      await t.db.insert(rsvp).values({
        id: `rsv-${memberId}`,
        eventId: ev.id,
        memberId,
        status: "late_cancelled",
        tier: 2,
        requestedAt: at(1),
        cancelledAt,
      });
      await ledger.charge({
        memberId,
        eventId: ev.id,
        amountSek: 85,
        reason: "adhoc",
        idempotencyKey: `refill-order-charge:${memberId}`,
      });
    }
    for (const replacement of [await makeMember(t.db), await makeMember(t.db)]) {
      await t.db.insert(rsvp).values({
        id: `rsv-${replacement.id}`,
        eventId: ev.id,
        memberId: replacement.id,
        status: "confirmed",
        tier: 2,
        requestedAt: at(1),
      });
    }

    let refilling!: Promise<void>;
    const [lockProbe] = await Promise.allSettled([
      t.db.transaction(async (tx) => {
        await tx
          .select({ id: member.id })
          .from(member)
          .where(eq(member.id, firstLock.id))
          .for("no key update");
        refilling = t.db.transaction((refillTx) => afterSeatsFilled(refillTx, clock, ev, 2));
        await waitForBlockedTransaction(tx);
        // A refill blocked on A must leave B free even when B cancelled earlier.
        await t.db.transaction(async (other) => {
          await other
            .select({ id: member.id })
            .from(member)
            .where(eq(member.id, firstCancel.id))
            .for("no key update", { noWait: true });
        });
      }),
    ]);
    await refilling;
    expect(lockProbe).toMatchObject({ status: "fulfilled" });
    expect(await ledger.balance(firstLock.id)).toBe(0);
    expect(await ledger.balance(firstCancel.id)).toBe(0);
  });

  it("Paid fixed-price v2 club one-off created inside the former 180-min promotion cutoff is immediately usable via putLateRsvp", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    // Starts in 90 min (inside former 180-min cutoff), already closed.
    const ev = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Last Minute Hit",
        format: "Open",
        startsAt: at(1.5),
        endsAt: at(3),
        rsvpCloseAt: new Date(NOW),
        location: "Hall X",
        capacity: 4,
        adhocFee: 85,
        adhocFeeMode: "per_person",
        maxGuestsPerMember: 1,
        allocationMode: "instant",
        status: "closed",
        closedProcessedAt: new Date(NOW),
        bookingPolicy: "v2",
      },
    );

    const join = await send("PUT", `/events/${ev.id}/rsvp/late`, player.clerkUserId, {
      body: { action: "join", guests: [], expectedFeeSek: 85 },
    });
    expect(join.status).toBe(200);
    await assertEventReconciled(t.db, ev.id, { [player.id]: 85 });
  });

  it("Capacity-override reduction keeps reused retained charge intact, clears attribution, and flags partially waived charges for review", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const waived = await makeMember(t.db, { displayName: "Waived" });
    const returning = await makeMember(t.db, { displayName: "Returning" });
    const ev = await seedSeriesEvent(admin.id, { capacity: 2 });

    // waived requests first (earlier requestedAt), returning requests second.
    await send("PUT", `/events/${ev.id}/rsvp`, waived.clerkUserId, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev.id}/rsvp`, returning.clerkUserId, { body: { guests: [] } });

    clock.set(at(25));
    await closeEvent(t.db, clock, ev.id);

    // Partial waiver (30 kr) on waived member's 85 kr charge.
    const ledger = createLedgerService({ db: t.db, clock });
    await ledger.adjust({
      memberId: waived.id,
      amountSek: -30,
      reason: "waiver",
      note: "Partial waiver",
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "cap-waive-30",
    });

    // returning late-cancels (retaining 85 kr) then re-enters (activeChargeReused = true, newer requestedAt).
    clock.set(at(26));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, returning.clerkUserId, {
      body: { action: "late_cancel" },
    });
    clock.set(at(27));
    expect(
      (
        await send("PUT", `/events/${ev.id}/rsvp/late`, returning.clerkUserId, {
          body: { action: "join", guests: [], expectedFeeSek: 0 },
        })
      ).status,
    ).toBe(200);
    const [retBefore] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, returning.id)));
    expect(retBefore?.activeChargeReused).toBe(true);

    // Admin overrides capacity 2 -> 1: bumps returning (reused charge kept!).
    clock.set(at(28));
    const cutPrev = await (
      await send("POST", `/events/${ev.id}/capacity/preview`, admin.clerkUserId, {
        body: { capacity: 1 },
      })
    ).json<{ preview: { expected: unknown } }>();
    const cut = await send("PATCH", `/events/${ev.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 1, override: true, expected: cutPrev.preview.expected },
    });
    expect(cut.status).toBe(200);

    const [retAfter] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, returning.id)));
    expect(retAfter).toMatchObject({
      status: "waitlisted",
      activeChargeEntryId: null,
      activeChargeReused: false,
    });
    await assertEventReconciled(t.db, ev.id, { [returning.id]: 85, [waived.id]: 85 });

    // Separate event where waived is the later entrant, so capacity 2 -> 1 bumps waived directly.
    const ev2 = await seedSeriesEvent(admin.id, { capacity: 2 });
    clock.set(NOW);
    const early = await makeMember(t.db, { displayName: "Early" });
    await send("PUT", `/events/${ev2.id}/rsvp`, early.clerkUserId, { body: { guests: [] } });
    clock.advance(1_000);
    await send("PUT", `/events/${ev2.id}/rsvp`, waived.clerkUserId, { body: { guests: [] } });
    clock.set(at(29));
    await closeEvent(t.db, clock, ev2.id);
    // Pay ev's 55 kr balance first so a second 30 kr waiver covers ev2's 85 kr charge.
    clock.advance(1_000);
    await ledger.recordPayment({
      memberId: waived.id,
      amountSek: 55,
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "pay-ev-before-ev2",
    });
    clock.advance(1_000);
    await ledger.adjust({
      memberId: waived.id,
      amountSek: -30,
      reason: "waiver",
      note: "Ev2 partial waiver",
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "cap-ev2-waive-30",
    });
    expect(await ledger.balance(waived.id)).toBe(55);
    const [ev2WaivedCharge] = await t.db
      .select()
      .from(ledgerEntry)
      .where(and(eq(ledgerEntry.eventId, ev2.id), eq(ledgerEntry.memberId, waived.id)));

    const cut2Prev = await (
      await send("POST", `/events/${ev2.id}/capacity/preview`, admin.clerkUserId, {
        body: { capacity: 1 },
      })
    ).json<{ preview: { expected: unknown } }>();
    const cut2 = await send("PATCH", `/events/${ev2.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 1, override: true, expected: cut2Prev.preview.expected },
    });
    expect(cut2.status).toBe(200);
    expect(await ledger.balance(waived.id)).toBe(55);
    const [waivedAfter] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev2.id), eq(rsvp.memberId, waived.id)));
    expect(waivedAfter).toMatchObject({
      status: "waitlisted",
      activeChargeEntryId: null,
      activeChargeReused: false,
    });
    const reviewAudits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "ledger.reversal_review_needed"));
    expect(reviewAudits.some((a) => a.entityId === ev2WaivedCharge!.id)).toBe(true);
  });

  it("Reused 85 kr charge stays intact on free-window material-change self-cancel (lateCancelRsvp)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const anders = await makeMember(t.db, { displayName: "Anders" });
    const ev = await seedSeriesEvent(admin.id, { capacity: 2, startsAt: at(72), endsAt: at(74) });

    await send("PUT", `/events/${ev.id}/rsvp`, anders.clerkUserId, { body: { guests: [] } });
    clock.set(at(25));
    await closeEvent(t.db, clock, ev.id);

    // Late cancel retains 85 kr; re-joining marks activeChargeReused = true.
    clock.set(at(26));
    await send("POST", `/events/${ev.id}/rsvp/late-cancel`, anders.clerkUserId, {
      body: { action: "late_cancel" },
    });
    clock.set(at(27));
    expect(
      (
        await send("PUT", `/events/${ev.id}/rsvp/late`, anders.clerkUserId, {
          body: { action: "join", guests: [], expectedFeeSek: 0 },
        })
      ).status,
    ).toBe(200);
    const [rejoined] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, anders.id)));
    expect(rejoined?.activeChargeReused).toBe(true);

    // Material change opens 24h free-cancel window; self-cancelling the return must NOT reverse the earlier retained 85 kr.
    clock.set(at(28));
    expect(
      (
        await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
          body: { location: "Hall Z" },
        })
      ).status,
    ).toBe(200);
    clock.set(at(29));
    expect(
      (
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, anders.clerkUserId, {
          body: { action: "late_cancel" },
        })
      ).status,
    ).toBe(200);

    await assertEventReconciled(t.db, ev.id, { [anders.id]: 85 });
    const [afterFreeCancel] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, anders.id)));
    expect(afterFreeCancel).toMatchObject({
      activeChargeEntryId: null,
      activeChargeReused: false,
    });
    expect(afterFreeCancel?.firstLateCancelledAt?.toISOString()).toBe(at(26).toISOString());
  });

  it("Legacy capacity-override member bump leaves an unrefilled late-cancelled guest charge intact", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const carol = await makeMember(t.db, { displayName: "Carol" });
    const alice = await makeMember(t.db, { displayName: "Alice" });
    const ev = await seedSeriesEvent(admin.id, {
      bookingPolicy: "legacy",
      capacity: 3,
      maxGuestsPerMember: 1,
      startsAt: at(72),
      endsAt: at(74),
    });

    await send("PUT", `/events/${ev.id}/rsvp`, carol.clerkUserId, { body: { guests: [] } });
    clock.set(at(2));
    await send("PUT", `/events/${ev.id}/rsvp`, alice.clerkUserId, { body: { guests: ["G1"] } });
    clock.set(at(25));
    await closeEvent(t.db, clock, ev.id);

    const [aliceRsvp] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, alice.id)));
    const [g1] = await t.db.select().from(guest).where(eq(guest.rsvpId, aliceRsvp!.id));
    expect(g1?.status).toBe("confirmed");

    // G1 late-cancels (2/3 confirmed, 1 free spot -> G1's 85 kr is retained and unrefilled).
    clock.set(at(70));
    expect(
      (
        await send("POST", `/events/${ev.id}/rsvp/late-cancel`, alice.clerkUserId, {
          body: { guestId: g1!.id },
        })
      ).status,
    ).toBe(200);
    const ledger = createLedgerService({ db: t.db, clock });
    expect(await ledger.balance(alice.id)).toBe(170);

    // Override capacity 3 -> 1 bumps Alice (later requestedAt than Carol). Only Alice's own 85 kr reverses.
    const cutPrevFinal = await (
      await send("POST", `/events/${ev.id}/capacity/preview`, admin.clerkUserId, {
        body: { capacity: 1 },
      })
    ).json<{ preview: { expected: unknown } }>();
    const cut = await send("PATCH", `/events/${ev.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 1, override: true, expected: cutPrevFinal.preview.expected },
    });
    expect(cut.status).toBe(200);
    expect(await ledger.balance(alice.id)).toBe(85);
    expect(await ledger.balance(carol.id)).toBe(85);
  });
});
