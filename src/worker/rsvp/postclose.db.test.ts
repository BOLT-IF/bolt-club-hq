import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clubSettings,
  event,
  guest,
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
import { createLedgerService } from "../ledger/service";
import { requestIdMiddleware } from "../ops/logging";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { realRsvpCancel } from "./cancel";
import { closeEvent } from "./close";
import { configureRsvpDeps } from "./deps";
import postcloseRoutes from "./postclose";
import rsvpRoutes from "./routes";

const NOW = "2027-04-01T12:00:00Z";
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(new Date(NOW).getTime() + hours * HOUR);
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

describe("post-close RSVP, cancel, promotion, refill (S4.4a)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", rsvpRoutes)
      .route("/", postcloseRoutes);

  const send = async (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string; contract?: string } = {},
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (opts.contract !== undefined) {
      headers["X-Booking-Contract"] = opts.contract;
    }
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

  const putPre = (eventId: string, clerk: string, guests: string[] = []) =>
    send("PUT", `/events/${eventId}/rsvp`, clerk, { body: { guests } });

  const delPre = (eventId: string, clerk: string) =>
    send("DELETE", `/events/${eventId}/rsvp`, clerk);

  const putLate = (eventId: string, clerk: string, guests: string[] = []) =>
    send("PUT", `/events/${eventId}/rsvp/late`, clerk, { body: { guests } });

  const lateCancel = (eventId: string, clerk: string, guestId?: string) =>
    send("POST", `/events/${eventId}/rsvp/late-cancel`, clerk, {
      body: guestId ? { guestId } : {},
    });

  async function seedSeries() {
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
  }

  async function addEvent(over: Partial<Parameters<typeof createEvent>[1]> = {}) {
    await seedSeries();
    const admin = await makeMember(t.db, { role: "admin" });
    return createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_1",
        kind: "series",
        createdBy: admin.id,
        title: "Thu Session",
        format: "Mixed Doubles",
        startsAt: at(48),
        endsAt: at(49.5),
        location: "Hall X",
        capacity: 4,
        adhocFee: 120,
        maxGuestsPerMember: 2,
        rsvpCloseAt: at(24),
        allocationMode: "tiered",
        ...over,
      },
    );
  }

  async function balanceOf(memberId: string) {
    return createLedgerService({ db: t.db, clock }).balance(memberId);
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
    prepaid = new FakePrepaid();
    keySeq = 0;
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

  describe("PLAN §6.4 charging table", () => {
    it("row 1: confirmed at/after close (paid event) -> prepaid 0, non-prepaid fee, guest fee", async () => {
      const ev = await addEvent({ capacity: 6, adhocFee: 120 });
      const passHolder = await makeMember(t.db);
      const adhoc = await makeMember(t.db);
      const lateMember = await makeMember(t.db);
      prepaid.markPrepaid(passHolder.id, ev.id);

      await putPre(ev.id, passHolder.clerkUserId, ["PassGuest"]);
      await putPre(ev.id, adhoc.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      const res = await putLate(ev.id, lateMember.clerkUserId, ["LateGuest"]);
      expect(res.status).toBe(200);

      expect(await balanceOf(passHolder.id)).toBe(120); // 0 for self + 120 for PassGuest
      expect(await balanceOf(adhoc.id)).toBe(120);
      expect(await balanceOf(lateMember.id)).toBe(240); // 120 for self + 120 for LateGuest
    });

    it("row 2: cancel before close -> prepaid 0, non-prepaid 0, guest 0", async () => {
      const ev = await addEvent({ capacity: 4, adhocFee: 120 });
      const passHolder = await makeMember(t.db);
      const adhoc = await makeMember(t.db);
      prepaid.markPrepaid(passHolder.id, ev.id);

      await putPre(ev.id, passHolder.clerkUserId, ["G1"]);
      await putPre(ev.id, adhoc.clerkUserId, ["G2"]);
      await delPre(ev.id, passHolder.clerkUserId);
      await delPre(ev.id, adhoc.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      expect(await balanceOf(passHolder.id)).toBe(0);
      expect(await balanceOf(adhoc.id)).toBe(0);
    });

    it("row 3: late cancel, refilled -> prepaid 0, non-prepaid reversed, guest reversed", async () => {
      const ev = await addEvent({ capacity: 3, adhocFee: 120 });
      const passHolder = await makeMember(t.db);
      const adhoc = await makeMember(t.db);
      const replacer1 = await makeMember(t.db);
      const replacer2 = await makeMember(t.db);
      const replacer3 = await makeMember(t.db);
      prepaid.markPrepaid(passHolder.id, ev.id);

      await putPre(ev.id, passHolder.clerkUserId);
      await putPre(ev.id, adhoc.clerkUserId, ["GuestA"]);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // Event is full (3/3). Both cancel, freeing 3 spots.
      await lateCancel(ev.id, passHolder.clerkUserId);
      await lateCancel(ev.id, adhoc.clerkUserId);

      // 3 replacements fill all 3 spots.
      await putLate(ev.id, replacer1.clerkUserId);
      await putLate(ev.id, replacer2.clerkUserId);
      await putLate(ev.id, replacer3.clerkUserId);

      expect(await balanceOf(passHolder.id)).toBe(0);
      expect(await balanceOf(adhoc.id)).toBe(0); // both adhoc and GuestA reversed
    });

    it("row 4: late cancel, not refilled -> prepaid 0, non-prepaid stands, guest stands", async () => {
      const ev = await addEvent({ capacity: 3, adhocFee: 120 });
      const passHolder = await makeMember(t.db);
      const adhoc = await makeMember(t.db);
      prepaid.markPrepaid(passHolder.id, ev.id);

      await putPre(ev.id, passHolder.clerkUserId);
      await putPre(ev.id, adhoc.clerkUserId, ["GuestA"]);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      await lateCancel(ev.id, passHolder.clerkUserId);
      await lateCancel(ev.id, adhoc.clerkUserId);

      expect(await balanceOf(passHolder.id)).toBe(0);
      expect(await balanceOf(adhoc.id)).toBe(240); // 120 self + 120 guest stand
    });

    it("row 5: no-show (confirmed, never cancelled) -> prepaid 0, non-prepaid stands, guest stands", async () => {
      const ev = await addEvent({ capacity: 4, adhocFee: 120 });
      const passHolder = await makeMember(t.db);
      const adhoc = await makeMember(t.db);
      prepaid.markPrepaid(passHolder.id, ev.id);

      await putPre(ev.id, passHolder.clerkUserId);
      await putPre(ev.id, adhoc.clerkUserId, ["GuestA"]);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      expect(await balanceOf(passHolder.id)).toBe(0);
      expect(await balanceOf(adhoc.id)).toBe(240);
    });

    it("row 6: admin paid one-off -> everyone confirmed pays fee (no tier 1), including guests", async () => {
      const ev = await addEvent({
        kind: "admin_oneoff",
        seriesId: null,
        capacity: 4,
        adhocFee: 150,
      });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      prepaid.markPrepaid(m1.id, ev.id); // ignored on admin_oneoff

      await putPre(ev.id, m1.clerkUserId);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      await putLate(ev.id, m2.clerkUserId, ["G1"]);
      expect(await balanceOf(m1.id)).toBe(150);
      expect(await balanceOf(m2.id)).toBe(300);
    });

    it("row 7: member one-off -> 0 ledger entries", async () => {
      const ev = await addEvent({
        kind: "member_oneoff",
        seriesId: null,
        allocationMode: "instant",
        capacity: 2,
        adhocFee: 0,
      });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      await putPre(ev.id, m1.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      await putLate(ev.id, m2.clerkUserId);
      await lateCancel(ev.id, m1.clerkUserId);

      const entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id));
      expect(entries).toHaveLength(0);
    });
  });

  describe("tests first: core invariants", () => {
    it("cancelling while spots are free means the charge stands", async () => {
      const ev = await addEvent({ capacity: 4, adhocFee: 120 });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      const late = await makeMember(t.db);

      await putPre(ev.id, m1.clerkUserId);
      await putPre(ev.id, m2.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // 2/4 confirmed -> 2 spots are free when m1 cancels.
      const cancelRes = await lateCancel(ev.id, m1.clerkUserId);
      expect(cancelRes.status).toBe(200);

      // Another member joins (now 2/4 confirmed, still spots free).
      await putLate(ev.id, late.clerkUserId);

      expect(await balanceOf(m1.id)).toBe(120);
    });

    it("with two late cancels and one refill, the earliest cancel is reversed", async () => {
      const ev = await addEvent({ capacity: 2, adhocFee: 120 });
      const first = await makeMember(t.db);
      const second = await makeMember(t.db);
      const replacer = await makeMember(t.db);

      await putPre(ev.id, first.clerkUserId);
      await putPre(ev.id, second.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      clock.set(at(26));
      await lateCancel(ev.id, first.clerkUserId);
      clock.set(at(27));
      await lateCancel(ev.id, second.clerkUserId);

      clock.set(at(28));
      await putLate(ev.id, replacer.clerkUserId);

      expect(await balanceOf(first.id)).toBe(0);
      expect(await balanceOf(second.id)).toBe(120);
      expect(await balanceOf(replacer.id)).toBe(120);
    });

    it("a host cancel cascades to their guests", async () => {
      const ev = await addEvent({ capacity: 4, adhocFee: 120 });
      const host = await makeMember(t.db);

      await putPre(ev.id, host.clerkUserId, ["Guest 1", "Guest 2"]);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      const res = await lateCancel(ev.id, host.clerkUserId);
      expect(res.status).toBe(200);

      const [rsvpRow] = await t.db.select().from(rsvp).where(eq(rsvp.eventId, ev.id));
      const guestRows = await t.db.select().from(guest).where(eq(guest.rsvpId, rsvpRow!.id));
      expect(rsvpRow!.status).toBe("late_cancelled");
      expect(guestRows.every((g) => g.status === "late_cancelled")).toBe(true);
    });

    it("a promoted member who then cancels is a late cancel", async () => {
      const ev = await addEvent({ capacity: 1, adhocFee: 120 });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);

      await putPre(ev.id, m1.clerkUserId);
      clock.advance(1000);
      await putPre(ev.id, m2.clerkUserId); // waitlisted

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // Before cutoff (48h - 3h = 45h): m1 cancels -> m2 is auto-promoted and charged 120.
      clock.set(at(26));
      await lateCancel(ev.id, m1.clerkUserId);

      const [m2RsvpBefore] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, m2.id));
      expect(m2RsvpBefore!.status).toBe("confirmed");
      expect(await balanceOf(m2.id)).toBe(120);
      // m1 was refilled by m2!
      expect(await balanceOf(m1.id)).toBe(0);

      // Now promoted m2 cancels -> late cancel, charge stands!
      clock.set(at(27));
      const res = await lateCancel(ev.id, m2.clerkUserId);
      expect(res.status).toBe(200);

      const [m2RsvpAfter] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, m2.id));
      expect(m2RsvpAfter!.status).toBe("late_cancelled");
      expect(await balanceOf(m2.id)).toBe(120);
    });

    it("a guest added after close is tier 3", async () => {
      const ev = await addEvent({ capacity: 1, adhocFee: 120 });
      const host = await makeMember(t.db);
      prepaid.markPrepaid(host.id, ev.id);

      await putPre(ev.id, host.clerkUserId);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      const res = await putLate(ev.id, host.clerkUserId, ["Late Guest"]);
      expect(res.status).toBe(200);
      const body = await res.json<{
        rsvp: { status: string; guests: Array<{ name: string; status: string }> };
      }>();
      expect(body.rsvp.status).toBe("confirmed");
      expect(body.rsvp.guests).toHaveLength(1);
      expect(body.rsvp.guests[0]!.status).toBe("waitlisted");

      const [g] = await t.db.select().from(guest);
      expect(g!.tier).toBe(3);
      expect(g!.status).toBe("waitlisted");
    });

    it("stops auto-promotion at cutoff and offers spot to waitlisted members instead", async () => {
      await t.db
        .insert(clubSettings)
        .values({ id: 1, clubName: "BOLT", autoPromoteCutoffMin: 180 })
        .onConflictDoNothing();
      const ev = await addEvent({ capacity: 1, adhocFee: 120 });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);

      await putPre(ev.id, m1.clerkUserId);
      clock.advance(1000);
      await putPre(ev.id, m2.clerkUserId); // waitlisted

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // Inside 3h cutoff (startsAt is at(48), so at(46) is 2h before start).
      clock.set(at(46));
      await lateCancel(ev.id, m1.clerkUserId);

      const [m2Rsvp] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, m2.id));
      expect(m2Rsvp!.status).toBe("offered");
      expect(await balanceOf(m2.id)).toBe(0);
      expect(await balanceOf(m1.id)).toBe(120); // not refilled yet

      const notifs = await t.db.select().from(notification).where(eq(notification.memberId, m2.id));
      expect(notifs.some((n) => n.category === "rsvp_status")).toBe(true);
    });

    it("prepaid late RSVP when full joins top of waitlist without bumping confirmed", async () => {
      const ev = await addEvent({ capacity: 1, adhocFee: 120 });
      const confirmed = await makeMember(t.db);
      const latePrepaid = await makeMember(t.db);
      prepaid.markPrepaid(latePrepaid.id, ev.id);

      await putPre(ev.id, confirmed.clerkUserId);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      const res = await putLate(ev.id, latePrepaid.clerkUserId);
      expect(res.status).toBe(200);
      const body = await res.json<{ rsvp: { status: string; tier: number } }>();
      expect(body.rsvp.status).toBe("waitlisted");
      expect(body.rsvp.tier).toBe(1);

      const [cRsvp] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, confirmed.id));
      expect(cRsvp!.status).toBe("confirmed");
    });

    it("member deactivation (realRsvpCancel) late-cancels future closed RSVPs and promotes/refills", async () => {
      const ev = await addEvent({ capacity: 1, adhocFee: 120 });
      const exiting = await makeMember(t.db);
      const waitlisted = await makeMember(t.db);

      await putPre(ev.id, exiting.clerkUserId);
      clock.advance(1000);
      await putPre(ev.id, waitlisted.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);
      expect(await balanceOf(exiting.id)).toBe(120);

      await realRsvpCancel.cancelFutureRsvps({
        db: t.db,
        clock,
        memberId: exiting.id,
        at: clock.now(),
        idempotencyKey: "exit:test-1",
      });

      const [exitingRow] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, exiting.id));
      const [promotedRow] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, waitlisted.id));
      expect(exitingRow!.status).toBe("late_cancelled");
      expect(promotedRow!.status).toBe("confirmed");
      expect(await balanceOf(exiting.id)).toBe(0);
      expect(await balanceOf(waitlisted.id)).toBe(120);
    });

    it("late-cancel then re-joining via putLateRsvp does not double-charge, and subsequent refill reverses cleanly", async () => {
      const ev = await addEvent({ capacity: 1, adhocFee: 120 });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);

      await putPre(ev.id, m1.clerkUserId);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);
      expect(await balanceOf(m1.id)).toBe(120);

      // Late-cancel with no waitlist -> charge stands.
      clock.advance(1000);
      const lc1 = await lateCancel(ev.id, m1.clerkUserId);
      expect(lc1.status).toBe(200);
      expect(await balanceOf(m1.id)).toBe(120);

      // Re-join before anyone else takes the spot -> confirmed without a second charge.
      clock.advance(1000);
      const rejoin = await putLate(ev.id, m1.clerkUserId);
      expect(rejoin.status).toBe(200);
      const rejoinBody = await rejoin.json<{ rsvp: { status: string } }>();
      expect(rejoinBody.rsvp.status).toBe("confirmed");
      expect(await balanceOf(m1.id)).toBe(120);

      const m1Entries = await t.db
        .select()
        .from(ledgerEntry)
        .where(eq(ledgerEntry.memberId, m1.id));
      expect(m1Entries).toHaveLength(1);

      // Late-cancel again, then m2 takes the spot -> m1's single charge is reversed cleanly.
      clock.advance(1000);
      const lc2 = await lateCancel(ev.id, m1.clerkUserId);
      expect(lc2.status).toBe(200);

      clock.advance(1000);
      const joinM2 = await putLate(ev.id, m2.clerkUserId);
      expect(joinM2.status).toBe(200);
      expect(await balanceOf(m2.id)).toBe(120);
      expect(await balanceOf(m1.id)).toBe(0);
    });

    it("late-cancel refilled by another member, then re-joining when a spot opens charges once", async () => {
      const ev = await addEvent({ capacity: 2, adhocFee: 120 });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      const m3 = await makeMember(t.db);

      await putPre(ev.id, m1.clerkUserId);
      await putPre(ev.id, m2.clerkUserId);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);
      expect(await balanceOf(m1.id)).toBe(120);
      expect(await balanceOf(m2.id)).toBe(120);

      // m1 late-cancels, then m3 takes the spot -> m1 is refilled and reversed (balance 0).
      clock.advance(1000);
      await lateCancel(ev.id, m1.clerkUserId);
      clock.advance(1000);
      await putLate(ev.id, m3.clerkUserId);
      expect(await balanceOf(m1.id)).toBe(0);

      // m2 late-cancels, freeing a spot; m1 re-joins -> m1 is charged once (balance 120).
      clock.advance(1000);
      await lateCancel(ev.id, m2.clerkUserId);
      clock.advance(1000);
      const rejoin = await putLate(ev.id, m1.clerkUserId);
      expect(rejoin.status).toBe(200);
      expect(await balanceOf(m1.id)).toBe(120);
    });

    it("putLateRsvp checks prepaid pass inside the event transaction lock (passes tx)", async () => {
      const ev = await addEvent({ capacity: 2, adhocFee: 120 });
      const m = await makeMember(t.db);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      let seenTx: unknown;
      configureRsvpDeps({
        prepaid: () => ({
          isPrepaid(input) {
            seenTx = input.tx;
            return Promise.resolve(true);
          },
        }),
      });

      const res = await putLate(ev.id, m.clerkUserId);
      expect(res.status).toBe(200);
      expect(seenTx).toBeDefined();
      const body = await res.json<{ rsvp: { tier: number; status: string } }>();
      expect(body.rsvp).toMatchObject({ tier: 1, status: "confirmed" });
      expect(await balanceOf(m.id)).toBe(0);
    });

    it("putLateRsvp guest removal inside 24h material-change window cancels guest and reverses charge immediately", async () => {
      const ev = await addEvent({ capacity: 3, adhocFee: 120 });
      const host = await makeMember(t.db);

      await putPre(ev.id, host.clerkUserId, ["Guest One"]);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);
      expect(await balanceOf(host.id)).toBe(240);

      // Simulate a material change at at(30); at(35) is within the 24h free-cancel window.
      await t.db
        .update(event)
        .set({ materialChangeAt: at(30) })
        .where(eq(event.id, ev.id));
      clock.set(at(35));

      const res = await putLate(ev.id, host.clerkUserId, []);
      expect(res.status).toBe(200);

      const [gRow] = await t.db.select().from(guest);
      expect(gRow!.status).toBe("cancelled");
      expect(await balanceOf(host.id)).toBe(120);
    });

    it("putLateRsvp guest removal outside 24h window marks late_cancelled with cancelledAt and preserves fair FIFO refill order", async () => {
      const ev = await addEvent({ capacity: 3, adhocFee: 120 });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      const m3 = await makeMember(t.db);

      // m1 + Guest G1 requested at t=0; m2 requested later at t=+1s.
      await putPre(ev.id, m1.clerkUserId, ["Guest One"]);
      clock.advance(1000);
      await putPre(ev.id, m2.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);
      expect(await balanceOf(m1.id)).toBe(240);
      expect(await balanceOf(m2.id)).toBe(120);

      // m2 late-cancels first.
      clock.set(at(26));
      await lateCancel(ev.id, m2.clerkUserId);

      // m1 removes Guest One later via putLateRsvp (outside any material-change window).
      clock.set(at(27));
      const res = await putLate(ev.id, m1.clerkUserId, []);
      expect(res.status).toBe(200);

      const [gRow] = await t.db.select().from(guest);
      expect(gRow!.status).toBe("late_cancelled");
      expect(gRow!.cancelledAt).toEqual(at(27));

      // m3 takes 1 spot -> earliest late-cancel (m2 at at(26)) must be refilled before G1 (at(27)).
      clock.set(at(28));
      await putLate(ev.id, m3.clerkUserId);
      expect(await balanceOf(m2.id)).toBe(0);
      expect(await balanceOf(m1.id)).toBe(240);
    });

    it("freezes new joins inside cutoff with 409 rsvp_cutoff_frozen, uses series cutoff, and returns contactNames", async () => {
      const captain = await makeMember(t.db, { displayName: "Captain Astrid" });
      const existingMember = await makeMember(t.db);
      const newcomer = await makeMember(t.db);
      const [trm] = await t.db
        .insert(term)
        .values({
          id: "term_cut",
          name: "Term",
          startsOn: "2027-03-01",
          endsOn: "2027-06-01",
          status: "active",
        })
        .returning();
      const [ser] = await t.db
        .insert(series)
        .values({
          id: "ser_cut",
          termId: trm!.id,
          name: "Thursday Mixed",
          format: "Mixed Doubles",
          weekday: 4,
          startTime: "19:00",
          durationMin: 90,
          capacity: 4,
          passPrice: 1200,
          adhocFee: 120,
          maxGuestsDefault: 2,
          rsvpCloseOffsetMin: 1440,
          autoPromoteCutoffMin: 60, // 1h override (shorter than club 3h default)
          shareSlug: "thu-cut",
          passCap: 4,
        })
        .returning();
      await t.db.insert(seriesCaptain).values({ seriesId: ser!.id, memberId: captain.id });
      const ev = await addEvent({ seriesId: ser!.id, capacity: 4, maxGuestsPerMember: 2 });

      await putPre(ev.id, existingMember.clerkUserId);
      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // At at(46) (2h before start): inside club 3h default, but OUTSIDE series 1h cutoff.
      clock.set(at(46));
      const beforeSeriesCutoff = await app().request(
        `/events/${ev.id}/rsvp/postclose`,
        { headers: { [TEST_IDENTITY_HEADER]: newcomer.clerkUserId } },
        testEnv,
      );
      expect(beforeSeriesCutoff.status).toBe(200);
      expect(
        await beforeSeriesCutoff.json<{ isPastCutoff: boolean; contactNames: string[] }>(),
      ).toMatchObject({
        isPastCutoff: false,
        contactNames: ["Captain Astrid"],
      });

      // At at(47.5) (30 min before start): inside series 1h cutoff -> new join frozen, guest edit still allowed.
      clock.set(at(47.5));
      const frozenRes = await putLate(ev.id, newcomer.clerkUserId);
      expect(frozenRes.status).toBe(409);
      expect(await frozenRes.json<{ error: string }>()).toEqual({ error: "rsvp_cutoff_frozen" });

      const editRes = await putLate(ev.id, existingMember.clerkUserId, ["Guest A"]);
      expect(editRes.status).toBe(200);
    });

    it("rejects late RSVP and late-cancel once the event has started (startsAt <= now)", async () => {
      const ev = await addEvent({ capacity: 2 });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      await putPre(ev.id, m1.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // Event starts at at(48) and ends at at(49.5); at at(48) both late RSVP and late-cancel are blocked.
      clock.set(at(48));
      const lateRes = await putLate(ev.id, m2.clerkUserId);
      expect(lateRes.status).toBe(409);
      expect(await lateRes.json<{ error: string }>()).toEqual({ error: "event_ended" });

      const cancelRes = await lateCancel(ev.id, m1.clerkUserId);
      expect(cancelRes.status).toBe(409);
      expect(await cancelRes.json<{ error: string }>()).toEqual({ error: "event_ended" });
    });
  });

  describe("split-total-cost one-offs (S13.2)", () => {
    it("charges settledShareSek (never adhocFee) on late RSVP including guests", async () => {
      const ev = await addEvent({
        kind: "admin_oneoff",
        seriesId: null,
        capacity: 5,
        adhocFee: 200,
        adhocFeeMode: "total",
      });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      const late = await makeMember(t.db);

      await putPre(ev.id, m1.clerkUserId);
      await putPre(ev.id, m2.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);
      // 200 / 2 = 100 kr per seat.
      expect(await balanceOf(m1.id)).toBe(100);
      expect(await balanceOf(m2.id)).toBe(100);

      const res = await putLate(ev.id, late.clerkUserId, ["Late Guest"]);
      expect(res.status).toBe(200);
      // 100 self + 100 guest = 200 kr total (NOT 400 kr!).
      expect(await balanceOf(late.id)).toBe(200);
    });

    it("refill reverses cancelled share and charges replacement the same share; unrefilled late cancel keeps charge", async () => {
      const ev = await addEvent({
        kind: "admin_oneoff",
        seriesId: null,
        title: "Court Refill",
        capacity: 2,
        adhocFee: 200,
        adhocFeeMode: "total",
      });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      const m3 = await makeMember(t.db);

      await putPre(ev.id, m1.clerkUserId);
      clock.advance(1000);
      await putPre(ev.id, m2.clerkUserId);
      clock.advance(1000);
      await putPre(ev.id, m3.clerkUserId); // waitlisted

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);
      expect(await balanceOf(m1.id)).toBe(100);
      expect(await balanceOf(m2.id)).toBe(100);
      expect(await balanceOf(m3.id)).toBe(0);

      // Before cutoff: m1 cancels -> m3 auto-promoted, charged 100 kr, m1's 100 kr reversed + notified with 100 kr.
      clock.set(at(26));
      const cancel1 = await lateCancel(ev.id, m1.clerkUserId);
      expect(cancel1.status).toBe(200);
      expect(await balanceOf(m1.id)).toBe(0);
      expect(await balanceOf(m3.id)).toBe(100);

      const m1Notes = await t.db
        .select()
        .from(notification)
        .where(eq(notification.memberId, m1.id));
      expect(m1Notes.find((n) => n.title === "Spot refilled")?.body).toContain(
        "your 100 kr charge was reversed.",
      );

      // m2 late-cancels with no waitlist left -> 100 kr charge stands.
      clock.set(at(27));
      const cancel2 = await lateCancel(ev.id, m2.clerkUserId);
      expect(cancel2.status).toBe(200);
      expect(await balanceOf(m2.id)).toBe(100);
    });

    it("member total-mode one-off produces zero ledger entries post-close", async () => {
      const ev = await addEvent({
        kind: "member_oneoff",
        seriesId: null,
        allocationMode: "instant",
        capacity: 3,
        adhocFee: 200,
        adhocFeeMode: "total",
      });
      const m1 = await makeMember(t.db);
      const m2 = await makeMember(t.db);
      await putPre(ev.id, m1.clerkUserId);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      await putLate(ev.id, m2.clerkUserId);
      await lateCancel(ev.id, m1.clerkUserId);

      const entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id));
      expect(entries).toHaveLength(0);
    });
  });

  describe("v2 expectedFreeCancel guard (S14.4)", () => {
    it("rejects late-cancel with 409 stale_action when expectedFreeCancel is true after the 24h window ends", async () => {
      const ev = await addEvent({
        kind: "admin_oneoff",
        seriesId: null,
        capacity: 4,
        adhocFee: 85,
      });
      await t.db
        .update(event)
        .set({ bookingPolicy: "v2", materialChangeAt: at(20) })
        .where(eq(event.id, ev.id));

      const m1 = await makeMember(t.db);
      const putRes = await send("PUT", `/events/${ev.id}/rsvp`, m1.clerkUserId, {
        contract: "2",
        body: { guests: [] },
      });
      expect(putRes.status).toBe(200);

      clock.set(at(25));
      await closeEvent(t.db, clock, ev.id);

      // At at(45), 25h have elapsed since materialChangeAt (at(20)) — free window ended, startsAt (at(48)) still future.
      clock.set(at(45));
      const res = await send("POST", `/events/${ev.id}/rsvp/late-cancel`, m1.clerkUserId, {
        contract: "2",
        body: {
          action: "late_cancel",
          expectedStatus: "confirmed",
          expectedFreeCancel: true,
        },
      });
      expect(res.status).toBe(409);
      expect(await res.json<{ error: string; reason: string; actualStatus: string }>()).toEqual({
        error: "stale_action",
        reason: "status_changed",
        actualStatus: "confirmed",
      });
    });

    it("returns 404 on GET /rsvp/postclose for events in a draft term", async () => {
      const m1 = await makeMember(t.db);
      await t.db.insert(term).values({
        id: "term_draft_pc",
        name: "Draft Term",
        startsOn: "2027-07-01",
        endsOn: "2027-09-30",
        status: "draft",
      });
      await t.db.insert(series).values({
        id: "ser_draft_pc",
        termId: "term_draft_pc",
        name: "Draft Series",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "18:00",
        durationMin: 90,
        capacity: 12,
        passPrice: 900,
        adhocFee: 85,
        maxGuestsDefault: 1,
        shareSlug: "draft-ser-pc",
        passCap: 6,
      });
      const ev = await addEvent({ seriesId: "ser_draft_pc", capacity: 12 });
      const res = await send("GET", `/events/${ev.id}/rsvp/postclose`, m1.clerkUserId);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    });
  });
});
