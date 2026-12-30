/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- probe inspects JSON response bodies field by field. */
/**
 * QA probes I2: concurrency races, admin actions vs member actions (docs/qa/WHITEBOX-PLAN-v2.md).
 * Run with: DATABASE_URL=... npx vitest run --config tests/qa/vitest.config.ts tests/qa/races.db.test.ts
 * Failing assertions are findings; do not weaken them.
 *
 * Every race fires both sides through the real app with Promise.all and distinct
 * Idempotency-Keys (except race 3, which reuses one key on purpose), repeated over
 * several iterations with a small start jitter so different interleavings are hit.
 * Each iteration uses its own event/members, offset by `d` hours, so iterations are independent.
 *
 * Idempotency contract (src/worker/core/idempotency.ts), encoded by race 3:
 * records are scoped by (key, actor, route); requestHash = sha256(METHOD \n path \n RAW body).
 * The same key from the same actor on the same route with a different hash must answer
 * 409 `idempotency_key_payload_mismatch` and must never run the handler or replay the first
 * response. Exactly one of two concurrent different-body requests may run.
 */
import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  auditLog,
  clubSettings,
  event as eventTable,
  ledgerEntry,
  paymentClaim,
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
const MISMATCH = "idempotency_key_payload_mismatch";
const ITERATIONS = 5;
/** Per-iteration offset so each iteration owns a disjoint time range. */
const STRIDE = 200;
/** [delay of side A, delay of side B] in ms, to vary interleavings. */
const JITTER: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0, 3],
  [3, 0],
  [0, 9],
  [9, 0],
];
/** Wider close-side delays for race 1: closeEvent is called directly and is much faster than the HTTP revoke. */
const CLOSE_DELAYS: readonly number[] = [0, 8, 16, 24, 32, 40, 52, 70];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function after<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  if (ms > 0) await sleep(ms);
  return fn();
}
const tally = (outcomes: readonly string[]): string => {
  const counts = new Map<string, number>();
  for (const o of outcomes) counts.set(o, (counts.get(o) ?? 0) + 1);
  return [...counts.entries()].map(([k, n]) => `${String(n)}x ${k}`).join(" | ");
};
function report(race: string, outcomes: readonly string[]): void {
  console.info(`[RACE ${race}] ${tally(outcomes)}`);
}

describe("I2 race probes", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let env: Cloudflare.Env;
  let prepaid: FakePrepaid;
  let keySeq = 0;
  let admin: Member;
  let admin2: Member;

  const app = () => createApp();

  async function api(
    as: Member,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: { body?: unknown; key?: string } = {},
  ) {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: as.clerkUserId };
    if (method !== "GET") headers["Idempotency-Key"] = opts.key ?? `i2_${String(++keySeq)}`;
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
  const lateCancel = (as: Member, eventId: string) =>
    api(as, "POST", `/events/${eventId}/rsvp/late-cancel`, { body: {} });
  const claim = (as: Member, eventId: string) =>
    api(as, "POST", `/events/${eventId}/claim`, { body: {} });
  const revoke = (as: Member, passId: string) =>
    api(as, "POST", `/admin/passes/${passId}/revoke`, { body: {} });
  const setCapacity = (as: Member, eventId: string, capacity: number, override: boolean) =>
    api(as, "PATCH", `/events/${eventId}/capacity`, {
      body: override ? { capacity, override } : { capacity },
    });
  const fileClaim = (as: Member, amountSek: number, key?: string, paidOn = "2027-01-01") =>
    api(as, "POST", "/me/payment-claims", {
      body: { amountSek, paidOn },
      ...(key ? { key } : {}),
    });
  const confirmClaim = (as: Member, claimId: string, opts: { key?: string; body?: unknown } = {}) =>
    api(as, "POST", `/admin/payment-claims/${claimId}/confirm`, opts);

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

  /** Event whose start is d+48h, RSVP close d+24h. */
  async function addEvent(d: number, over: Partial<Parameters<typeof createEvent>[1]> = {}) {
    const creator = await makeMember(t.db, { role: "admin" });
    return createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_1",
        kind: "series",
        createdBy: creator.id,
        title: "Thursday Mixed",
        format: "Mixed Doubles",
        startsAt: at(d + 48),
        endsAt: at(d + 50),
        location: "Hall X",
        capacity: 2,
        adhocFee: FEE,
        maxGuestsPerMember: 1,
        rsvpCloseAt: at(d + 24),
        allocationMode: "tiered",
        ...over,
      },
    );
  }

  const rsvpRows = (eventId: string) =>
    t.db.select().from(rsvp).where(eq(rsvp.eventId, eventId)).orderBy(asc(rsvp.requestedAt));
  const rowOf = async (eventId: string, m: Member) => {
    const [row] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, eventId), eq(rsvp.memberId, m.id)));
    return row;
  };
  const ledgerOf = (eventId: string) =>
    t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, eventId));
  const memberRows = (m: Member) =>
    t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, m.id));
  const netFor = async (eventId: string, m: Member) =>
    (await ledgerOf(eventId))
      .filter((l) => l.memberId === m.id)
      .reduce((s, l) => s + l.amountSek, 0);
  const balanceOf = (m: Member) => createLedgerService({ db: t.db, clock }).balance(m.id);
  const eventRow = async (eventId: string) => {
    const [row] = await t.db.select().from(eventTable).where(eq(eventTable.id, eventId));
    return row!;
  };

  /**
   * Ledger vs RSVP state invariant for an event with no guests: every confirmed tier-2 member
   * carries exactly one unreversed charge, tier-1 none, a late-cancelled seat carries one unless
   * refilled, everyone else none. Catches double-writes, lost charges and double reversals.
   */
  async function expectLedgerMatchesRsvps(eventId: string, ctx: string) {
    for (const r of await rsvpRows(eventId)) {
      const net = (await ledgerOf(eventId))
        .filter((l) => l.memberId === r.memberId)
        .reduce((s, l) => s + l.amountSek, 0);
      let expected = 0;
      if (r.status === "confirmed") expected = r.tier === 1 ? 0 : FEE;
      else if (r.status === "late_cancelled") expected = r.refilled ? 0 : FEE;
      expect(
        net,
        `${ctx}: member ${r.memberId} status=${r.status} tier=${String(r.tier)} refilled=${String(r.refilled)} net=${String(net)}`,
      ).toBe(expected);
    }
    const entries = await ledgerOf(eventId);
    const reversals = entries.filter((l) => l.kind === "reversal");
    const reversed = reversals.map((l) => l.reversesEntryId);
    expect(new Set(reversed).size, `${ctx}: an entry was reversed twice`).toBe(reversed.length);
  }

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
    admin = await makeMember(t.db, { role: "admin" });
    admin2 = await makeMember(t.db, { role: "admin" });
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  // ---------------------------------------------------------------------------------------
  // 1. revoke pass  vs  close tick
  // ---------------------------------------------------------------------------------------
  it("R1 revoke-vs-close: tier-1 member on a due-but-unprocessed event ends consistent, charged exactly once", async () => {
    configureRsvpDeps({}); // real prepaid port: tier comes from the pass row
    const outcomes: string[] = [];
    for (let i = 0; i < CLOSE_DELAYS.length; i++) {
      const d = i * STRIDE;
      const e = await addEvent(d, { capacity: 5 });
      const holder = await makeMember(t.db);
      const passId = `pas_r1_${String(i)}`;
      await t.db.insert(pass).values({
        id: passId,
        memberId: holder.id,
        seriesId: "ser_1",
        priceCharged: 400,
        eventsCovered: 10,
        status: "active",
        purchasedAt: at(d - 24),
      });
      await createLedgerService({ db: t.db, clock }).charge({
        memberId: holder.id,
        amountSek: 400,
        reason: "pass",
        passId,
        idempotencyKey: `pass:${passId}`,
      });
      clock.set(at(d + 1));
      expect((await put(holder, e.id)).body.rsvp).toMatchObject({ status: "confirmed", tier: 1 });

      // rsvpCloseAt reached, close not yet processed (lazy close): the lag window.
      clock.set(at(d + 24));
      const jb = CLOSE_DELAYS[i]!;
      const [rev, closed] = await Promise.all([
        revoke(admin, passId),
        after(jb, () => closeEvent(t.db, clock, e.id)),
      ]);
      expect(rev.status, JSON.stringify(rev.body)).toBe(200);
      // The next tick (cron/read) must finish the job if SKIP LOCKED made the first one skip.
      const second = await closeEvent(t.db, clock, e.id);

      const ev = await eventRow(e.id);
      expect(ev.status).toBe("closed");
      expect(ev.closedProcessedAt).not.toBeNull();
      const [p] = await t.db.select().from(pass).where(eq(pass.id, passId));
      expect(p!.status).toBe("revoked");
      const row = (await rowOf(e.id, holder))!;
      expect(row.status).toBe("confirmed");

      const charges = (await ledgerOf(e.id)).filter(
        (l) => l.memberId === holder.id && l.kind === "charge",
      );
      // never tier-1-unpaid, never charged twice
      expect(
        charges.map((c) => `${c.reason}:${String(c.amountSek)}:${c.idempotencyKey}`),
        `iteration ${String(i)} tier=${String(row.tier)}`,
      ).toHaveLength(1);
      expect(charges[0]).toMatchObject({ reason: "adhoc", amountSek: FEE });
      expect(await netFor(e.id, holder)).toBe(FEE);
      // pass charge reversed in full, one adhoc charge: balance == one session
      expect(await balanceOf(holder)).toBe(FEE);
      const reversals = (await memberRows(holder)).filter((l) => l.kind === "reversal");
      expect(reversals).toHaveLength(1);

      const path =
        row.tier === 2
          ? charges[0]!.idempotencyKey.startsWith("close:")
            ? "revoke-first (downgraded, charged at close)"
            : "downgraded, odd key"
          : charges[0]!.idempotencyKey.startsWith("revoke:")
            ? "close-first (tier1 retro-charged by revoke)"
            : "tier1 odd key";
      outcomes.push(
        `${path}; closer=${String(closed)}, nextTick=${String(second)}; downgraded=${String(rev.body.downgradedRsvps)} retro=${String(rev.body.retroChargedRsvps)}`,
      );
      // consistent pairing of tier and charge source
      if (row.tier === 2) expect(charges[0]!.idempotencyKey).toBe(`close:${e.id}:${holder.id}`);
      else expect(charges[0]!.idempotencyKey).toBe(`revoke:${passId}:${e.id}`);
    }
    report("R1 revoke-vs-close", outcomes);
  });

  // ---------------------------------------------------------------------------------------
  // 2. claim confirm  vs  member late-cancel
  // ---------------------------------------------------------------------------------------
  it("R2 claim-confirm x2 admins vs member late-cancel (refill): one payment, one reversal, no double refund", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const d = i * STRIDE;
      const e = await addEvent(d, { capacity: 2 });
      const [m, b, w] = await Promise.all(Array.from({ length: 3 }, () => makeMember(t.db)));
      clock.set(at(d + 1));
      for (const x of [m!, b!, w!]) {
        clock.advance(1000);
        await put(x, e.id);
      }
      clock.set(at(d + 25));
      await closeEvent(t.db, clock, e.id);
      expect((await rowOf(e.id, m!))!.status).toBe("confirmed");
      expect((await rowOf(e.id, w!))!.status).toBe("waitlisted");
      expect(await netFor(e.id, m!)).toBe(FEE);

      clock.set(at(d + 26));
      const filed = await fileClaim(m!, FEE);
      expect(filed.status).toBe(201);
      const claimId = String(filed.body.id);

      // before the auto-promote cutoff: M's cancel auto-promotes W and refills (reverses) M's charge
      clock.set(at(d + 30));
      const [ja, jb] = JITTER[i % JITTER.length]!;
      const [c1, c2, cancel] = await Promise.all([
        after(ja, () => confirmClaim(admin, claimId)),
        after(ja, () => confirmClaim(admin2, claimId)),
        after(jb, () => lateCancel(m!, e.id)),
      ]);
      expect([c1.status, c2.status, cancel.status], JSON.stringify([c1, c2, cancel])).toEqual([
        200, 200, 200,
      ]);

      const claims = await t.db.select().from(paymentClaim).where(eq(paymentClaim.id, claimId));
      expect(claims).toHaveLength(1);
      expect(claims[0]!.status).toBe("confirmed");
      expect(claims[0]!.decidedBy).not.toBeNull();
      expect(c1.body.entryId).toBe(c2.body.entryId);

      const payments = (await memberRows(m!)).filter((l) => l.kind === "payment");
      expect(payments.map((p) => p.amountSek)).toEqual([-FEE]);
      expect(payments[0]!.paymentClaimId).toBe(claimId);

      const mRow = (await rowOf(e.id, m!))!;
      expect(mRow.status).toBe("late_cancelled");
      expect(mRow.refilled).toBe(true);
      expect((await rowOf(e.id, w!))!.status).toBe("confirmed");
      const eventReversals = (await ledgerOf(e.id)).filter((l) => l.kind === "reversal");
      expect(eventReversals, "M's event charge reversed exactly once").toHaveLength(1);
      expect(await netFor(e.id, m!)).toBe(0);
      expect(await netFor(e.id, w!)).toBe(FEE);
      expect(await netFor(e.id, b!)).toBe(FEE);
      // paid FEE, refunded FEE of charge: the payment survives as credit, nothing double-reversed
      expect(await balanceOf(m!)).toBe(-FEE);
      await expectLedgerMatchesRsvps(e.id, `R2 iteration ${String(i)}`);
      outcomes.push(`ok (jitter ${String(ja)}/${String(jb)})`);
    }
    report("R2 confirm-vs-cancel", outcomes);
  });

  it("R2b claim FILE races admin confirm of the (predictable) claim id: confirm either 404s or confirms, never double-pays", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const m = await makeMember(t.db);
      await createLedgerService({ db: t.db, clock }).charge({
        memberId: m.id,
        amountSek: FEE,
        reason: "manual",
        note: "probe",
        idempotencyKey: `r2b-owe-${String(i)}`,
      });
      const key = `r2b-claim-${String(i)}`;
      // Predict the durable ID before the submit response so confirmation can still race it.
      const digest = createHash("sha256")
        .update(JSON.stringify([m.id, key]))
        .digest("hex");
      const claimId = `clm_${digest.slice(0, 24)}`;
      const [ja, jb] = JITTER[i % JITTER.length]!;
      const [filed, confirmed] = await Promise.all([
        after(ja, () => fileClaim(m, FEE, key)),
        after(jb, () => confirmClaim(admin, claimId)),
      ]);
      expect(filed.status).toBe(201);
      expect(filed.body.id).toBe(claimId);
      expect([200, 404], JSON.stringify(confirmed)).toContain(confirmed.status);
      let retried = "-";
      if (confirmed.status === 404) {
        expect(confirmed.body.error).toBe("claim_not_found");
        const again = await confirmClaim(admin, claimId);
        expect(again.status).toBe(200);
        retried = "retried-ok";
      }
      const claims = await t.db.select().from(paymentClaim).where(eq(paymentClaim.memberId, m.id));
      expect(claims).toHaveLength(1);
      expect(claims[0]!.status).toBe("confirmed");
      expect((await memberRows(m)).filter((l) => l.kind === "payment")).toHaveLength(1);
      expect(await balanceOf(m)).toBe(0);
      outcomes.push(`confirm=${String(confirmed.status)} ${retried}`);
    }
    report("R2b file-vs-confirm", outcomes);
  });

  // ---------------------------------------------------------------------------------------
  // 3. same Idempotency-Key, DIFFERENT body
  // ---------------------------------------------------------------------------------------
  it("R3a admin payment: same key + different body is 409 payload_mismatch (concurrent and sequential), one payment only", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const m = await makeMember(t.db);
      const key = `r3a-c-${String(i)}`;
      const bodies = [
        { memberId: m.id, amountSek: 100, note: "a" },
        { memberId: m.id, amountSek: 250, note: "b" },
      ];
      const [ja, jb] = JITTER[i % JITTER.length]!;
      const [r1, r2] = await Promise.all([
        after(ja, () => api(admin, "POST", "/admin/payments", { key, body: bodies[0] })),
        after(jb, () => api(admin, "POST", "/admin/payments", { key, body: bodies[1] })),
      ]);
      const statuses = [r1.status, r2.status].sort((x, y) => x - y);
      expect(statuses, JSON.stringify([r1, r2])).toEqual([201, 409]);
      const loser = r1.status === 409 ? r1 : r2;
      expect(loser.body.error).toBe(MISMATCH);
      const winnerAmount = r1.status === 201 ? 100 : 250;
      const payments = (await memberRows(m)).filter((l) => l.kind === "payment");
      expect(payments.map((p) => p.amountSek)).toEqual([-winnerAmount]);
      expect(await balanceOf(m)).toBe(-winnerAmount);

      // sequential: first wins, different-body replay refused, nothing new written
      const seqKey = `r3a-s-${String(i)}`;
      const first = await api(admin, "POST", "/admin/payments", { key: seqKey, body: bodies[0] });
      const second = await api(admin, "POST", "/admin/payments", { key: seqKey, body: bodies[1] });
      expect(first.status).toBe(201);
      expect(second.status, JSON.stringify(second.body)).toBe(409);
      expect(second.body.error).toBe(MISMATCH);
      // the same body replays the first response, never the other
      const replay = await api(admin, "POST", "/admin/payments", { key: seqKey, body: bodies[0] });
      expect(replay.status).toBe(201);
      expect(replay.body.entryId).toBe(first.body.entryId);
      expect((await memberRows(m)).filter((l) => l.kind === "payment")).toHaveLength(2);
      outcomes.push(`concurrent winner=${r1.status === 201 ? "A" : "B"}`);
    }
    report("R3a payment", outcomes);
  });

  it("R3b admin adjustment (waiver by amount): same key + different body is 409 payload_mismatch, one waiver", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const m = await makeMember(t.db);
      await createLedgerService({ db: t.db, clock }).charge({
        memberId: m.id,
        amountSek: 300,
        reason: "manual",
        note: "probe",
        idempotencyKey: `r3b-owe-${String(i)}`,
      });
      const key = `r3b-c-${String(i)}`;
      const bodies = [
        { type: "waiver", memberId: m.id, amountSek: 100, note: "w1" },
        { type: "waiver", memberId: m.id, amountSek: 200, note: "w2" },
      ];
      const [ja, jb] = JITTER[i % JITTER.length]!;
      const [r1, r2] = await Promise.all([
        after(ja, () => api(admin, "POST", "/admin/adjustments", { key, body: bodies[0] })),
        after(jb, () => api(admin, "POST", "/admin/adjustments", { key, body: bodies[1] })),
      ]);
      expect(
        [r1.status, r2.status].sort((x, y) => x - y),
        JSON.stringify([r1, r2]),
      ).toEqual([201, 409]);
      expect((r1.status === 409 ? r1 : r2).body.error).toBe(MISMATCH);
      const winnerAmount = r1.status === 201 ? 100 : 200;
      const waivers = (await memberRows(m)).filter((l) => l.reason === "waiver");
      expect(waivers.map((w) => w.amountSek)).toEqual([-winnerAmount]);
      expect(await balanceOf(m)).toBe(300 - winnerAmount);

      const seqKey = `r3b-s-${String(i)}`;
      const first = await api(admin, "POST", "/admin/adjustments", {
        key: seqKey,
        body: { type: "waiver", memberId: m.id, amountSek: 10, note: "x" },
      });
      const second = await api(admin, "POST", "/admin/adjustments", {
        key: seqKey,
        body: { type: "waiver", memberId: m.id, amountSek: 20, note: "x" },
      });
      expect(first.status).toBe(201);
      expect(second.status, JSON.stringify(second.body)).toBe(409);
      expect(second.body.error).toBe(MISMATCH);
      expect(await balanceOf(m)).toBe(300 - winnerAmount - 10);
      outcomes.push(`concurrent winner=${r1.status === 201 ? "A(100)" : "B(200)"}`);
    }
    report("R3b adjustment", outcomes);
  });

  it("R3c claim confirm: same key + different body is 409 payload_mismatch; same key on a different claim is a different route (own record)", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const m = await makeMember(t.db);
      const n = await makeMember(t.db);
      const ledger = createLedgerService({ db: t.db, clock });
      for (const x of [m, n]) {
        await ledger.charge({
          memberId: x.id,
          amountSek: FEE,
          reason: "manual",
          note: "probe",
          idempotencyKey: `r3c-owe-${x.id}`,
        });
      }
      const cm = String((await fileClaim(m, FEE)).body.id);
      const cn = String((await fileClaim(n, FEE)).body.id);

      const key = `r3c-c-${String(i)}`;
      const [ja, jb] = JITTER[i % JITTER.length]!;
      const [r1, r2] = await Promise.all([
        after(ja, () => confirmClaim(admin, cm, { key, body: {} })),
        after(jb, () => confirmClaim(admin, cm, { key, body: { note: "different" } })),
      ]);
      expect(
        [r1.status, r2.status].sort((x, y) => x - y),
        JSON.stringify([r1, r2]),
      ).toEqual([200, 409]);
      expect((r1.status === 409 ? r1 : r2).body.error).toBe(MISMATCH);
      expect((await memberRows(m)).filter((l) => l.kind === "payment")).toHaveLength(1);

      // sequential, other claim, other bodies: first is 200, replay with other body is refused
      const seqKey = `r3c-s-${String(i)}`;
      const first = await confirmClaim(admin, cn, { key: seqKey, body: {} });
      const second = await confirmClaim(admin, cn, { key: seqKey, body: { x: 1 } });
      expect(first.status).toBe(200);
      expect(second.status, JSON.stringify(second.body)).toBe(409);
      expect(second.body.error).toBe(MISMATCH);
      expect((await memberRows(n)).filter((l) => l.kind === "payment")).toHaveLength(1);

      // same key, DIFFERENT claim id (different path => different route label): must run on its
      // own and must never be answered with the first claim's response.
      const o = await makeMember(t.db);
      await ledger.charge({
        memberId: o.id,
        amountSek: FEE,
        reason: "manual",
        note: "probe",
        idempotencyKey: `r3c-owe-${o.id}`,
      });
      const co = String((await fileClaim(o, FEE)).body.id);
      const other = await confirmClaim(admin, co, { key: seqKey, body: {} });
      expect(other.status, JSON.stringify(other.body)).toBe(200);
      expect(other.body.claimId).toBe(co);
      expect((await memberRows(o)).filter((l) => l.kind === "payment")).toHaveLength(1);
      outcomes.push(`concurrent winner=${r1.status === 200 ? "A({})" : "B"}`);
    }
    report("R3c claim-confirm", outcomes);
  });

  it("R3d claim submit: same key + different amount is 409 payload_mismatch (claim id derives from the key), one claim", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const m = await makeMember(t.db);
      const key = `r3d-c-${String(i)}`;
      const [ja, jb] = JITTER[i % JITTER.length]!;
      const [r1, r2] = await Promise.all([
        after(ja, () => fileClaim(m, 100, key)),
        after(jb, () => fileClaim(m, 200, key)),
      ]);
      expect(
        [r1.status, r2.status].sort((x, y) => x - y),
        JSON.stringify([r1, r2]),
      ).toEqual([201, 409]);
      const loser = r1.status === 409 ? r1 : r2;
      expect([MISMATCH, "duplicate_claim"]).toContain(loser.body.error);
      expect(loser.body.error, "key reuse must be reported as a payload mismatch").toBe(MISMATCH);
      const winnerAmount = r1.status === 201 ? 100 : 200;
      const claims = await t.db.select().from(paymentClaim).where(eq(paymentClaim.memberId, m.id));
      expect(claims.map((c) => c.amountSek)).toEqual([winnerAmount]);

      const seqKey = `r3d-s-${String(i)}`;
      const first = await fileClaim(m, 300, seqKey);
      const second = await fileClaim(m, 301, seqKey);
      expect(first.status).toBe(201);
      expect(second.status, JSON.stringify(second.body)).toBe(409);
      expect(second.body.error).toBe(MISMATCH);
      const all = await t.db.select().from(paymentClaim).where(eq(paymentClaim.memberId, m.id));
      expect(all.map((c) => c.amountSek).sort((x, y) => x - y)).toEqual([winnerAmount, 300]);
      outcomes.push(`concurrent winner=${r1.status === 201 ? "A(100)" : "B(200)"}`);
    }
    report("R3d claim-submit", outcomes);
  });

  // ---------------------------------------------------------------------------------------
  // 4. capacity decrease  vs  offered member claim
  // ---------------------------------------------------------------------------------------
  /** capacity 3: a,b,c confirmed, w1,w2 waitlisted; at d+46 (past cutoff) a late-cancels so w1,w2 are offered. */
  async function offeredState(d: number) {
    const e = await addEvent(d, { capacity: 3 });
    const [a, b, c, w1, w2] = await Promise.all(Array.from({ length: 5 }, () => makeMember(t.db)));
    const people = { a: a!, b: b!, c: c!, w1: w1!, w2: w2! };
    clock.set(at(d + 1));
    for (const m of [people.a, people.b, people.c, people.w1, people.w2]) {
      clock.advance(1000);
      await put(m, e.id);
    }
    clock.set(at(d + 25));
    await closeEvent(t.db, clock, e.id);
    clock.set(at(d + 46));
    expect((await lateCancel(people.a, e.id)).status).toBe(200);
    expect((await rowOf(e.id, people.w1))!.status).toBe("offered");
    expect((await rowOf(e.id, people.w2))!.status).toBe("offered");
    return { e, ...people };
  }

  /** Shared consistency checks after a capacity-vs-claim race. */
  async function expectConsistent(eventId: string, ctx: string) {
    const ev = await eventRow(eventId);
    const rows = await rsvpRows(eventId);
    const confirmed = rows.filter((r) => r.status === "confirmed");
    expect(
      confirmed.length,
      `${ctx}: confirmed beyond capacity ${String(ev.capacity)}`,
    ).toBeLessThanOrEqual(ev.capacity);
    if (confirmed.length >= ev.capacity) {
      expect(
        rows.filter((r) => r.status === "offered").map((r) => r.memberId),
        `${ctx}: stale offers with no free seat`,
      ).toEqual([]);
    }
    await expectLedgerMatchesRsvps(eventId, ctx);
  }

  it("R4a capacity 3->1 with override vs offered w1 claim: no capacity violation, charges/refunds match final roster", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const d = i * STRIDE;
      const { e, a, w1, w2 } = await offeredState(d);
      clock.set(at(d + 46.5));
      const [ja, jb] = JITTER[i % JITTER.length]!;
      const [cap, cl] = await Promise.all([
        after(ja, () => setCapacity(admin, e.id, 1, true)),
        after(jb, () => claim(w1, e.id)),
      ]);
      expect(cap.status, JSON.stringify(cap)).toBe(200);
      expect([200, 409], JSON.stringify(cl)).toContain(cl.status);
      if (cl.status === 409) expect(["no_seat", "not_offered"]).toContain(cl.body.error);
      const ev = await eventRow(e.id);
      expect(ev.capacity).toBe(1);

      const w1Row = (await rowOf(e.id, w1))!;
      const w2Row = (await rowOf(e.id, w2))!;
      // the claim winner (if any) was charged exactly once; the loser/other never pays
      expect(await netFor(e.id, w2), "w2 never holds a seat").toBe(0);
      expect(w2Row.status).not.toBe("confirmed");
      expect(w1Row.status === "confirmed" || w1Row.status === "waitlisted").toBe(true);
      await expectConsistent(e.id, `R4a iteration ${String(i)}`);
      const aRow = (await rowOf(e.id, a))!;
      outcomes.push(
        `claim=${String(cl.status)}${cl.status === 409 ? `/${String(cl.body.error)}` : ""} w1=${w1Row.status} a.refilled=${String(aRow.refilled)} confirmed=${String((await rsvpRows(e.id)).filter((r) => r.status === "confirmed").length)}`,
      );
    }
    report("R4a capacity-1-override-vs-claim", outcomes);
  });

  it("R4b capacity 3->2 (no override) vs offered w1 claim: one consistent outcome (claim wins and capacity refuses, or capacity first and claim refused)", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const d = i * STRIDE;
      const { e, w1, w2 } = await offeredState(d);
      clock.set(at(d + 46.5));
      const [ja, jb] = JITTER[i % JITTER.length]!;
      const [cap, cl] = await Promise.all([
        after(ja, () => setCapacity(admin, e.id, 2, false)),
        after(jb, () => claim(w1, e.id)),
      ]);
      expect([200, 409], JSON.stringify(cap)).toContain(cap.status);
      if (cap.status === 409) expect(cap.body.error).toBe("capacity_below_confirmed");
      expect([200, 409], JSON.stringify(cl)).toContain(cl.status);
      if (cl.status === 409) expect(["no_seat", "not_offered"]).toContain(cl.body.error);
      // both can never succeed: capacity 2 would then hold 3 confirmed
      expect(cap.status === 200 && cl.status === 200, "capacity lowered AND claim won").toBe(false);

      const ev = await eventRow(e.id);
      const w1Row = (await rowOf(e.id, w1))!;
      const w2Row = (await rowOf(e.id, w2))!;
      expect(w2Row.status).not.toBe("confirmed");
      if (cl.status === 200) {
        expect(w1Row.status).toBe("confirmed");
        expect(ev.capacity).toBe(3);
        expect(await netFor(e.id, w1)).toBe(FEE);
      } else {
        expect(w1Row.status).toBe("waitlisted");
        expect(await netFor(e.id, w1)).toBe(0);
        expect(ev.capacity).toBe(2);
      }
      await expectConsistent(e.id, `R4b iteration ${String(i)}`);
      outcomes.push(
        `cap=${String(cap.status)} claim=${String(cl.status)}${cl.status === 409 ? `/${String(cl.body.error)}` : ""} finalCapacity=${String(ev.capacity)}`,
      );
    }
    report("R4b capacity-2-vs-claim", outcomes);
  });

  // keep audit table import honest: every admin race above must leave audit rows for its writes
  it("R5 sanity: audit rows exist for a confirmed claim (guards against the harness silently skipping admin writes)", async () => {
    const m = await makeMember(t.db);
    await createLedgerService({ db: t.db, clock }).charge({
      memberId: m.id,
      amountSek: FEE,
      reason: "manual",
      note: "probe",
      idempotencyKey: "r5-owe",
    });
    const filed = await fileClaim(m, FEE);
    expect((await confirmClaim(admin, String(filed.body.id))).status).toBe(200);
    const audits = await t.db.select().from(auditLog);
    expect(audits.some((a) => a.action === "payment_claim.confirm")).toBe(true);
  });
});
