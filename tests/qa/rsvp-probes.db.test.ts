/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- probe inspects JSON response bodies field by field. */
/**
 * QA probes I1: RSVP / allocation edge cases (docs/qa/WHITEBOX-PLAN-v2.md).
 * Run with: DATABASE_URL=... npx vitest run --config tests/qa/vitest.config.ts tests/qa/rsvp-probes.db.test.ts
 * Failing assertions are findings; do not weaken them.
 */
import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clubSettings,
  event as eventTable,
  guest as guestTable,
  ledgerEntry,
  notification,
  pass,
  rsvp,
  series,
  term,
} from "../../db/schema";
import { createApp } from "../../src/worker/app";
import { FixedClock } from "../../src/worker/core/clock";
import { configureRequestDeps } from "../../src/worker/core/context";
import { TEST_IDENTITY_HEADER } from "../../src/worker/core/test-identity";
import { configureEventsDeps } from "../../src/worker/events/deps";
import { createEvent } from "../../src/worker/events/model";
import { createLedgerService } from "../../src/worker/ledger/service";
import { closeEvent } from "../../src/worker/rsvp/close";
import { configureRsvpDeps } from "../../src/worker/rsvp/deps";
import { createTestDatabase, type TestDatabase } from "../../src/worker/test-support/database";
import { makeMember } from "../../src/worker/test-support/factories";
import { FakePrepaid, FakePublishOg } from "../../src/worker/test-support/fakes";

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    get: (k: string) => Promise.resolve(store.get(k) ?? null),
    put: (k: string, v: string) => {
      store.set(k, v);
      return Promise.resolve();
    },
    delete: (k: string) => {
      store.delete(k);
      return Promise.resolve();
    },
  };
}

type Member = Awaited<ReturnType<typeof makeMember>>;

const T0 = new Date("2027-04-01T12:00:00Z").getTime();
const HOUR = 3_600_000;
/** Instant T0 + h hours. */
const at = (h: number): Date => new Date(T0 + h * HOUR);
const FEE = 100;

describe("I1 RSVP probes", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let env: Cloudflare.Env;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () => createApp();

  async function api(
    as: Member,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: { body?: unknown; key?: string } = {},
  ) {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: as.clerkUserId };
    if (method !== "GET") headers["Idempotency-Key"] = opts.key ?? `i1_${String(++keySeq)}`;
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await app().request(`/api/v1${path}`, init, env);
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed test helper
    let body: any = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: res.status, body };
  }

  const put = (as: Member, eventId: string, guests: string[] = []) =>
    api(as, "PUT", `/events/${eventId}/rsvp`, { body: { guests } });
  const putLate = (as: Member, eventId: string, guests: string[] = []) =>
    api(as, "PUT", `/events/${eventId}/rsvp/late`, { body: { guests } });
  const lateCancel = (as: Member, eventId: string, guestId?: string) =>
    api(as, "POST", `/events/${eventId}/rsvp/late-cancel`, {
      body: guestId ? { guestId } : {},
    });
  const claim = (as: Member, eventId: string) =>
    api(as, "POST", `/events/${eventId}/claim`, { body: {} });

  async function seedSeries() {
    await t.db.insert(term).values({
      id: "term_1",
      name: "Spring 2027",
      startsOn: "2027-01-01",
      endsOn: "2027-06-30",
      status: "active",
    });
    await t.db.insert(series).values({
      id: "ser_1",
      termId: "term_1",
      name: "Thursday Mixed",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      location: "Hall X",
      capacity: 16,
      passPrice: 400,
      adhocFee: FEE,
      maxGuestsDefault: 2,
      rsvpCloseOffsetMin: 1440,
      shareSlug: "ser-1",
      passCap: 12,
    });
  }

  async function addEvent(over: Partial<Parameters<typeof createEvent>[1]> = {}) {
    const admin = await makeMember(t.db, { role: "admin" });
    return createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_1",
        kind: "series",
        createdBy: admin.id,
        title: "Thursday Mixed",
        format: "Mixed Doubles",
        startsAt: at(48),
        endsAt: at(50),
        location: "Hall X",
        capacity: 2,
        adhocFee: FEE,
        maxGuestsPerMember: 1,
        rsvpCloseAt: at(24),
        allocationMode: "tiered",
        ...over,
      },
    );
  }

  const rsvpRows = (eventId: string) =>
    t.db.select().from(rsvp).where(eq(rsvp.eventId, eventId)).orderBy(asc(rsvp.requestedAt));
  const rowOf = async (eventId: string, m: Member) => {
    const rows = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, eventId), eq(rsvp.memberId, m.id)));
    return rows;
  };
  const ledgerOf = (eventId: string) =>
    t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, eventId));
  const netFor = async (eventId: string, m: Member) =>
    (await ledgerOf(eventId))
      .filter((l) => l.memberId === m.id)
      .reduce((s, l) => s + l.amountSek, 0);

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(at(0));
    env = { ENV: "test", KV: fakeKv() } as unknown as Cloudflare.Env;
    prepaid = new FakePrepaid();
    keySeq = 0;
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", autoPromoteCutoffMin: 180 })
      .onConflictDoNothing();
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
    configureRsvpDeps({ prepaid: () => prepaid });
    await seedSeries();
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  // ---------------------------------------------------------------------------------------
  // 1. last-spot race
  // ---------------------------------------------------------------------------------------
  it("P1 last-spot race: 6 members PUT concurrently on capacity-2 tiered event", async () => {
    const e = await addEvent({ capacity: 2 });
    const members = await Promise.all(Array.from({ length: 6 }, () => makeMember(t.db)));
    // Two prepaid (tier 1, confirmed directly at PUT), four tier 2 (requested).
    prepaid.markPrepaid(members[0]!.id, e.id);
    prepaid.markPrepaid(members[1]!.id, e.id);

    clock.set(at(1));
    const results = await Promise.all(members.map((m) => put(m, e.id)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);

    const rows = await rsvpRows(e.id);
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((r) => r.memberId)).size).toBe(6);
    const confirmed = rows.filter((r) => r.status === "confirmed");
    const requested = rows.filter((r) => r.status === "requested");
    expect(confirmed.length + requested.length).toBe(6);
    // Pre-close the seat count is not enforced (tier 1 confirms directly), but confirmed <= capacity here.
    expect(confirmed.length).toBeLessThanOrEqual(2);
    expect(confirmed.every((r) => r.tier === 1)).toBe(true);

    // Close: allocation must land exactly capacity confirmed, rest waitlisted.
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    const closed = await rsvpRows(e.id);
    expect(closed.filter((r) => r.status === "confirmed")).toHaveLength(2);
    expect(closed.filter((r) => r.status === "waitlisted")).toHaveLength(4);
    expect(
      closed
        .filter((r) => r.status === "confirmed")
        .map((r) => r.memberId)
        .sort(),
    ).toEqual([members[0]!.id, members[1]!.id].sort());
  });

  it("P1b over-subscribed tier-1: 6 prepaid members PUT on capacity-2 event (pre-close confirmed count)", async () => {
    const e = await addEvent({ capacity: 2 });
    const members = await Promise.all(Array.from({ length: 6 }, () => makeMember(t.db)));
    for (const m of members) prepaid.markPrepaid(m.id, e.id);
    clock.set(at(1));
    await Promise.all(members.map((m) => put(m, e.id)));
    const rows = await rsvpRows(e.id);
    expect(rows).toHaveLength(6);
    // Documented design (docs/areas/rsvp.md:18, "No seat counting before close"): every prepaid
    // member is told "confirmed" even beyond capacity (model.ts:216). UX hazard: 4 of 6 are
    // shown confirmed, then silently demoted at close. Recorded as actual behavior.
    expect(rows.filter((r) => r.status === "confirmed")).toHaveLength(6);

    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    const closed = await rsvpRows(e.id);
    expect(closed.filter((r) => r.status === "confirmed")).toHaveLength(2);
    expect(closed.filter((r) => r.status === "waitlisted")).toHaveLength(4);
    // Prepaid members are never charged for themselves, so no ledger fallout from the over-confirm.
    expect(await ledgerOf(e.id)).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------------------
  // 2. duplicate-row race
  // ---------------------------------------------------------------------------------------
  it("P2 duplicate-row race: 20 concurrent PUTs by one member leave exactly one rsvp row", async () => {
    const e = await addEvent({ capacity: 5 });
    const m = await makeMember(t.db);
    clock.set(at(1));
    const results = await Promise.all(Array.from({ length: 20 }, () => put(m, e.id, ["G"])));
    expect(results.every((r) => r.status === 200)).toBe(true);

    const rows = await rowOf(e.id, m);
    expect(rows).toHaveLength(1);
    const guests = await t.db.select().from(guestTable).where(eq(guestTable.rsvpId, rows[0]!.id));
    expect(guests.filter((g) => g.status !== "cancelled")).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------------------
  // 3. claim race
  // ---------------------------------------------------------------------------------------
  async function twoConfirmedTwoWaitlisted() {
    const e = await addEvent({ capacity: 2 });
    const [a, b, w1, w2] = await Promise.all(Array.from({ length: 4 }, () => makeMember(t.db)));
    const people = { a: a!, b: b!, w1: w1!, w2: w2! };
    for (const m of [people.a, people.b, people.w1, people.w2]) {
      clock.advance(1000);
      await put(m, e.id);
    }
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    expect((await rowOf(e.id, people.a))[0]!.status).toBe("confirmed");
    expect((await rowOf(e.id, people.w1))[0]!.status).toBe("waitlisted");
    return { e, ...people };
  }

  it("P3 claim race: A late-cancels, W1+W2 offered, concurrent claim for the single free spot", async () => {
    const { e, a, b, w1, w2 } = await twoConfirmedTwoWaitlisted();
    clock.set(at(46)); // past the 180 min cutoff (start at +48h): offer phase, outside any free window
    expect((await lateCancel(a, e.id)).status).toBe(200);
    expect((await rowOf(e.id, a))[0]!.status).toBe("late_cancelled");
    expect((await rowOf(e.id, w1))[0]!.status).toBe("offered");
    expect((await rowOf(e.id, w2))[0]!.status).toBe("offered");

    const chargesBefore = (await ledgerOf(e.id)).filter((l) => l.kind === "charge").length;
    expect(chargesBefore).toBe(2); // A and B

    const [r1, r2] = await Promise.all([claim(w1, e.id), claim(w2, e.id)]);
    expect([r1.status, r2.status].sort((x, y) => x - y)).toEqual([200, 409]);

    const w1Row = (await rowOf(e.id, w1))[0]!;
    const w2Row = (await rowOf(e.id, w2))[0]!;
    const winners = [w1Row, w2Row].filter((r) => r.status === "confirmed");
    const losers = [w1Row, w2Row].filter((r) => r.status !== "confirmed");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]!.status).toBe("waitlisted");

    const ledger = await ledgerOf(e.id);
    const newCharges = ledger.filter((l) => l.kind === "charge").length - chargesBefore;
    expect(newCharges).toBe(1);
    const winnerCharges = ledger.filter(
      (l) => l.kind === "charge" && l.memberId === winners[0]!.memberId,
    );
    expect(winnerCharges).toHaveLength(1);
    // A's late-cancel charge refunded exactly once; B untouched.
    expect(await netFor(e.id, a)).toBe(0);
    expect(await netFor(e.id, b)).toBe(FEE);
    expect(ledger.filter((l) => l.kind === "reversal")).toHaveLength(1);
    // The losing claimant is not charged.
    expect(await netFor(e.id, w1Row.status === "confirmed" ? w2 : w1)).toBe(0);
  });

  it("P3b claim race, 2 free spots: both claims succeed, each refills one late-cancel, no double charge", async () => {
    const { e, a, b, w1, w2 } = await twoConfirmedTwoWaitlisted();
    clock.set(at(46));
    expect((await lateCancel(a, e.id)).status).toBe(200);
    expect((await lateCancel(b, e.id)).status).toBe(200);
    const [r1, r2] = await Promise.all([claim(w1, e.id), claim(w2, e.id)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect((await rowOf(e.id, w1))[0]!.status).toBe("confirmed");
    expect((await rowOf(e.id, w2))[0]!.status).toBe("confirmed");
    expect(await netFor(e.id, a)).toBe(0);
    expect(await netFor(e.id, b)).toBe(0);
    expect(await netFor(e.id, w1)).toBe(FEE);
    expect(await netFor(e.id, w2)).toBe(FEE);
  });

  // ---------------------------------------------------------------------------------------
  // 4. tier revocation at close
  // ---------------------------------------------------------------------------------------
  async function passHolder() {
    configureRsvpDeps({}); // real createPrepaidPort: tier comes from the pass row
    const admin = await makeMember(t.db, { role: "admin" });
    const holder = await makeMember(t.db);
    const passId = "pas_probe_1";
    await t.db.insert(pass).values({
      id: passId,
      memberId: holder.id,
      seriesId: "ser_1",
      priceCharged: 400,
      eventsCovered: 10,
      status: "active",
      purchasedAt: at(-24),
    });
    await createLedgerService({ db: t.db, clock }).charge({
      memberId: holder.id,
      amountSek: 400,
      reason: "pass",
      passId,
      idempotencyKey: `pass:${passId}`,
    });
    return { admin, holder, passId };
  }

  it("P4a revoke BEFORE the close window: RSVP is downgraded and charged adhoc at close", async () => {
    const e = await addEvent({ capacity: 5 });
    const { admin, holder, passId } = await passHolder();
    clock.set(at(1));
    expect((await put(holder, e.id)).body.rsvp).toMatchObject({ status: "confirmed", tier: 1 });

    clock.set(at(2));
    const rev = await api(admin, "POST", `/admin/passes/${passId}/revoke`);
    expect(rev.status).toBe(200);
    expect(rev.body.downgradedRsvps).toBe(1);

    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    const row = (await rowOf(e.id, holder))[0]!;
    expect(row).toMatchObject({ status: "confirmed", tier: 2 });
    const adhoc = (await ledgerOf(e.id)).filter(
      (l) => l.memberId === holder.id && l.kind === "charge" && l.reason === "adhoc",
    );
    expect(adhoc).toHaveLength(1);
    expect(adhoc[0]!.amountSek).toBe(FEE);
  });

  it("P4b revoke in the lag window (now >= rsvpCloseAt, event not yet processed): revoked-pass member must still pay adhoc", async () => {
    const e = await addEvent({ capacity: 5 });
    const { admin, holder, passId } = await passHolder();
    clock.set(at(1));
    await put(holder, e.id);

    // Close is lazy (cron/read). At exactly rsvpCloseAt the event is due but still "scheduled".
    clock.set(at(24));
    const rev = await api(admin, "POST", `/admin/passes/${passId}/revoke`);
    expect(rev.status).toBe(200);
    // F-I1-005 fixed: the downgrade now also covers events in the lag window
    // (scheduled, close due but not processed), so the tier-1 seat is downgraded.
    expect(rev.body.downgradedRsvps).toBe(1);

    await closeEvent(t.db, clock, e.id);
    const row = (await rowOf(e.id, holder))[0]!;
    const charges = (await ledgerOf(e.id)).filter(
      (l) => l.memberId === holder.id && l.kind === "charge",
    );
    // Downgraded to tier 2, the revoked-pass member is charged adhoc at close.
    expect(row.tier).toBe(2);
    expect(charges).toHaveLength(1);
  });

  it("P4c revoke AFTER close: session used under the pass is retro-charged (decision 2026-12-03, Option A)", async () => {
    const e = await addEvent({ capacity: 5 });
    const { admin, holder, passId } = await passHolder();
    clock.set(at(1));
    await put(holder, e.id);
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    const rev = await api(admin, "POST", `/admin/passes/${passId}/revoke`);
    expect(rev.status).toBe(200);
    // The closed event's seat is untouched by the downgrade; the session was USED
    // under the pass, so it is charged retroactively at the drop-in rate instead.
    expect(rev.body.retroChargedRsvps).toBe(1);
    const row = (await rowOf(e.id, holder))[0]!;
    expect(row).toMatchObject({ status: "confirmed", tier: 1 });
    const charges = (await ledgerOf(e.id)).filter(
      (l) => l.memberId === holder.id && l.kind === "charge" && l.reason === "adhoc",
    );
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      idempotencyKey: `revoke:${passId}:${e.id}`,
      amountSek: 100, // the series drop-in fee (FEE), not the pass price
    });
  });

  // ---------------------------------------------------------------------------------------
  // 5. refill asymmetry
  // ---------------------------------------------------------------------------------------
  async function hostWithGuestConfirmed(extraWaitlisted: boolean) {
    const e = await addEvent({ capacity: 2, maxGuestsPerMember: 1 });
    const host = await makeMember(t.db);
    const w = await makeMember(t.db);
    clock.set(at(1));
    expect((await put(host, e.id, ["Gina"])).status).toBe(200);
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    if (extraWaitlisted) {
      // Seats full, so the late RSVP waits (before cutoff: no promotion possible).
      const res = await putLate(w, e.id);
      expect(res.body.rsvp.status).toBe("waitlisted");
    }
    const [g] = await t.db
      .select()
      .from(guestTable)
      .innerJoin(rsvp, eq(guestTable.rsvpId, rsvp.id))
      .where(eq(rsvp.eventId, e.id));
    const charges = await ledgerOf(e.id);
    const hostCharge = charges.find((l) => l.reason === "adhoc" && l.memberId === host.id)!;
    const guestCharge = charges.find((l) => l.reason === "guest" && l.memberId === host.id)!;
    expect(hostCharge.amountSek).toBe(FEE);
    expect(guestCharge.amountSek).toBe(FEE);
    return { e, host, w, guestId: g!.guest.id, hostCharge, guestCharge };
  }

  /** Which of host/guest charges are reversed, by charge id. */
  async function reversedCharges(eventId: string) {
    const rev = (await ledgerOf(eventId)).filter((l) => l.kind === "reversal");
    return new Set(rev.map((l) => l.reversesEntryId));
  }

  it("P5-A1 postclose path (before cutoff), Variant A: guest cancelled BEFORE host -> earliest cancel (guest) refunded first", async () => {
    const { e, host, w, guestId, hostCharge, guestCharge } = await hostWithGuestConfirmed(false);
    clock.set(at(26));
    expect((await lateCancel(host, e.id, guestId)).status).toBe(200);
    clock.set(at(27));
    expect((await lateCancel(host, e.id)).status).toBe(200);
    // Both late_cancelled, nothing promoted yet, nothing refunded.
    expect((await reversedCharges(e.id)).size).toBe(0);

    // One new seat-holder through putLateRsvp (before cutoff, empty waitlist: immediate confirm).
    clock.set(at(28));
    expect((await putLate(w, e.id)).body.rsvp.status).toBe("confirmed");

    const reversed = await reversedCharges(e.id);
    expect(reversed.has(guestCharge.id)).toBe(true);
    expect(reversed.has(hostCharge.id)).toBe(false);
    expect(reversed.size).toBe(1);
  });

  it("P5-A2 claim path (past cutoff), Variant A: guest cancelled BEFORE host -> same target as postclose path", async () => {
    const { e, host, w, guestId, hostCharge, guestCharge } = await hostWithGuestConfirmed(true);
    clock.set(at(46)); // past cutoff (start at +48h, cutoff 180 min)
    expect((await lateCancel(host, e.id, guestId)).status).toBe(200);
    expect((await rowOf(e.id, w))[0]!.status).toBe("offered");
    clock.set(at(46.5));
    expect((await lateCancel(host, e.id)).status).toBe(200);

    clock.set(at(47));
    expect((await claim(w, e.id)).status).toBe(200);

    const reversed = await reversedCharges(e.id);
    // Postclose path refunds the guest (cancelled first, at(46)); claim path should agree.
    // claim.ts:172 ignores guest.cancelledAt and uses the host's cancelledAt, so it ties with the host
    // and the member-before-guest tiebreak refunds the HOST instead.
    expect(reversed.size).toBe(1);
    expect(reversed.has(guestCharge.id)).toBe(true);
    expect(reversed.has(hostCharge.id)).toBe(false);
  });

  it("P5-B1 postclose path, Variant B: guest cancelled with host (cascade) -> host charge refunded first", async () => {
    const { e, host, w, hostCharge, guestCharge } = await hostWithGuestConfirmed(false);
    clock.set(at(27));
    expect((await lateCancel(host, e.id)).status).toBe(200);
    clock.set(at(28));
    expect((await putLate(w, e.id)).body.rsvp.status).toBe("confirmed");
    const reversed = await reversedCharges(e.id);
    expect(reversed.has(hostCharge.id)).toBe(true);
    expect(reversed.has(guestCharge.id)).toBe(false);
  });

  it("P5-B2 claim path, Variant B: cascade -> host charge refunded first (same as postclose)", async () => {
    const { e, host, w, hostCharge, guestCharge } = await hostWithGuestConfirmed(true);
    clock.set(at(46));
    expect((await lateCancel(host, e.id)).status).toBe(200);
    expect((await rowOf(e.id, w))[0]!.status).toBe("offered");
    clock.set(at(47));
    expect((await claim(w, e.id)).status).toBe(200);
    const reversed = await reversedCharges(e.id);
    // One seat claimed with two late-cancelled seats: claim.ts caps at one refill.
    expect(reversed.has(hostCharge.id)).toBe(true);
    expect(reversed.has(guestCharge.id)).toBe(false);
  });

  // ---------------------------------------------------------------------------------------
  // 6. boundary instants
  // ---------------------------------------------------------------------------------------
  it("P6a/b PUT at exactly rsvpCloseAt is rejected, 1 ms before is accepted", async () => {
    const e = await addEvent({ capacity: 5 });
    const a = await makeMember(t.db);
    const b = await makeMember(t.db);

    clock.set(new Date(at(24).getTime() - 1));
    const before = await put(a, e.id);
    expect(before.status).toBe(200);
    expect(before.body.rsvp.status).toBe("requested");

    clock.set(at(24));
    const exact = await put(b, e.id);
    expect(exact.status).toBe(409);
    expect(exact.body.error).toBe("rsvp_closed");
    expect(await rowOf(e.id, b)).toHaveLength(0);

    // The close is due at the same instant (lte vs open's strict >): no dead instant.
    expect(await closeEvent(t.db, clock, e.id)).toBe(true);
    const [ev] = await t.db.select().from(eventTable).where(eq(eventTable.id, e.id));
    expect(ev!.status).toBe("closed");
  });

  async function closedEventWithMaterialChange() {
    const e = await addEvent({
      capacity: 5,
      startsAt: at(96),
      endsAt: at(98),
      rsvpCloseAt: at(24),
    });
    const m = await makeMember(t.db);
    clock.set(at(1));
    await put(m, e.id);
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    expect(await netFor(e.id, m)).toBe(FEE);
    await t.db
      .update(eventTable)
      .set({ materialChangeAt: at(30) })
      .where(eq(eventTable.id, e.id));
    return { e, m };
  }

  it("P6c late cancel at exactly materialChangeAt + 24h is OUTSIDE the free window", async () => {
    const { e, m } = await closedEventWithMaterialChange();
    clock.set(at(54));
    const res = await lateCancel(m, e.id);
    expect(res.status).toBe(200);
    expect((await rowOf(e.id, m))[0]!.status).toBe("late_cancelled");
    expect(await netFor(e.id, m)).toBe(FEE);
    expect((await ledgerOf(e.id)).filter((l) => l.kind === "reversal")).toHaveLength(0);
  });

  it("P6d late cancel 1 ms before materialChangeAt + 24h is free (cancelled + reversal)", async () => {
    const { e, m } = await closedEventWithMaterialChange();
    clock.set(new Date(at(54).getTime() - 1));
    const res = await lateCancel(m, e.id);
    expect(res.status).toBe(200);
    expect((await rowOf(e.id, m))[0]!.status).toBe("cancelled");
    expect(await netFor(e.id, m)).toBe(0);
    expect((await ledgerOf(e.id)).filter((l) => l.kind === "reversal")).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------------------
  // 7. offer demotion surprise
  // ---------------------------------------------------------------------------------------
  it("P7 capacity raise past cutoff offers ALL waitlisted; first claim silently demotes the rest", async () => {
    const e = await addEvent({ capacity: 1 });
    const admin = await makeMember(t.db, { role: "admin" });
    const [h, w1, w2, w3] = await Promise.all(Array.from({ length: 4 }, () => makeMember(t.db)));
    for (const m of [h!, w1!, w2!, w3!]) {
      clock.advance(1000);
      await put(m, e.id);
    }
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    expect((await rowOf(e.id, w1!))[0]!.status).toBe("waitlisted");

    clock.set(at(46)); // past cutoff
    const raise = await api(admin, "PATCH", `/events/${e.id}/capacity`, {
      body: { capacity: 2 },
    });
    expect(raise.status).toBe(200);
    // 1 free seat, 3 waitlisted: all three are offered.
    expect(raise.body.offeredCount).toBe(3);
    for (const m of [w1!, w2!, w3!]) expect((await rowOf(e.id, m))[0]!.status).toBe("offered");

    const notesFor = (m: Member) =>
      t.db.select().from(notification).where(eq(notification.memberId, m.id));
    const w2NotesBefore = (await notesFor(w2!)).length;
    const w3NotesBefore = (await notesFor(w3!)).length;

    clock.set(at(46.5));
    expect((await claim(w1!, e.id)).status).toBe(200);
    expect((await rowOf(e.id, w1!))[0]!.status).toBe("confirmed");
    expect((await rowOf(e.id, w2!))[0]!.status).toBe("waitlisted");
    expect((await rowOf(e.id, w3!))[0]!.status).toBe("waitlisted");

    // UX finding: demoted members get no notification that their offer was withdrawn.
    expect((await notesFor(w2!)).length).toBeGreaterThan(w2NotesBefore);
    expect((await notesFor(w3!)).length).toBeGreaterThan(w3NotesBefore);
  });

  // ---------------------------------------------------------------------------------------
  // 8. cutoff bypass
  // ---------------------------------------------------------------------------------------
  it("P8 post-close PUT past the promote cutoff with empty waitlist and a free seat confirms immediately", async () => {
    const e = await addEvent({ capacity: 2 });
    const a = await makeMember(t.db);
    const b = await makeMember(t.db);
    const x = await makeMember(t.db);
    clock.set(at(1));
    await put(a, e.id);
    clock.advance(1000);
    await put(b, e.id);
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    clock.set(at(30)); // before cutoff, empty waitlist: nothing to promote
    expect((await lateCancel(a, e.id)).status).toBe(200);

    clock.set(at(46)); // past cutoff (start +48h, cutoff 180 min => +45h)
    const res = await putLate(x, e.id);
    expect(res.status).toBe(200);
    // postclose.ts:491 canImmediateConfirm ignores the cutoff; promote.ts would only OFFER here.
    expect(res.body.rsvp.status).toBe("confirmed");
    const charges = (await ledgerOf(e.id)).filter(
      (l) => l.kind === "charge" && l.memberId === x.id,
    );
    expect(charges).toHaveLength(1);
    expect(charges[0]!.amountSek).toBe(FEE);
  });

  async function lateCancelThenLateJoin(joinHour: number) {
    const e = await addEvent({ capacity: 2 });
    const a = await makeMember(t.db);
    const b = await makeMember(t.db);
    const x = await makeMember(t.db);
    clock.set(at(1));
    await put(a, e.id);
    clock.advance(1000);
    await put(b, e.id);
    clock.set(at(25));
    await closeEvent(t.db, clock, e.id);
    clock.set(at(30));
    expect((await lateCancel(a, e.id)).status).toBe(200);
    clock.set(at(joinHour));
    const res = await putLate(x, e.id);
    expect(res.body.rsvp.status).toBe("confirmed");
    return { e, a, x };
  }

  it("P8b control: late join BEFORE cutoff refills A's late-cancel (A refunded)", async () => {
    const { e, a, x } = await lateCancelThenLateJoin(31);
    expect(await netFor(e.id, x)).toBe(FEE);
    expect(await netFor(e.id, a)).toBe(0);
  });

  it("P8c late join PAST cutoff must also refill A's late-cancel (A refunded once x pays for the seat)", async () => {
    const { e, a, x } = await lateCancelThenLateJoin(46);
    expect(await netFor(e.id, x)).toBe(FEE);
    // postclose.ts:414 only runs processRefills in the auto phase; the offer phase returns early (:420+),
    // so the club collects two fees for one seat.
    expect(await netFor(e.id, a)).toBe(0);
  });
});
