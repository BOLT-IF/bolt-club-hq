/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- fuzz inspects JSON response bodies field by field and prints a per-seed summary. */
/**
 * QA probes I2: seeded ledger-conservation fuzz (docs/qa/FINDINGS.md I1 invariants).
 * Run with: DATABASE_URL=... npx vitest run --config tests/qa/vitest.config.ts tests/qa/conservation-fuzz.db.test.ts
 * Failing assertions are findings; do not weaken them.
 *
 * Each seed builds one admin, ten members (two with passes, one partly paid; one inactive), one
 * tiered series (capacity 6, adhoc fee 120) and four events (two close during the run, two stay
 * in the future until the settle phase), then drives ~300 random operations through the HTTP
 * routes while the clock moves forward. After EVERY step it re-checks the money / seat invariants
 * with a handful of cheap queries. The first breach of each (invariant, subject) pair is recorded
 * with seed, step and operation; the test fails at the end of the seed naming all of them.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clubSettings,
  event as eventTable,
  guest as guestTable,
  ledgerEntry,
  paymentClaim,
  pass as passTable,
  rsvp as rsvpTable,
  series,
  term,
} from "../../db/schema";
import { itemize } from "../../src/domain/ledger";
import { createApp } from "../../src/worker/app";
import { FixedClock } from "../../src/worker/core/clock";
import { configureRequestDeps } from "../../src/worker/core/context";
import { TEST_IDENTITY_HEADER } from "../../src/worker/core/test-identity";
import { configureEventsDeps } from "../../src/worker/events/deps";
import { createEvent } from "../../src/worker/events/model";
import { createLedgerService } from "../../src/worker/ledger/service";
import { closeDueEvents, closeEvent } from "../../src/worker/rsvp/close";
import { configureRsvpDeps } from "../../src/worker/rsvp/deps";
import { createTestDatabase, type TestDatabase } from "../../src/worker/test-support/database";
import { makeMember } from "../../src/worker/test-support/factories";
import { FakePublishOg } from "../../src/worker/test-support/fakes";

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
type EventRow = typeof eventTable.$inferSelect;
type LedgerRow = typeof ledgerEntry.$inferSelect;
interface Api {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- loosely typed test helper
}

const SEEDS = [1, 2, 3, 7, 42];
const MAIN_OPS = 300;
const TAIL_OPS = 30;
const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = new Date("2027-03-01T12:00:00Z").getTime();
const FEE = 120;
/** Main-phase clock never goes past this, so events 2 and 3 stay open until the settle phase. */
const MAIN_CLOCK_CAP = T0 + 384 * HOUR;

/** [closeAtH, startsAtH] relative to T0; events 0 and 1 close during the run, 2 and 3 do not. */
const EVENT_PLAN: ReadonlyArray<readonly [number, number]> = [
  [24, 72],
  [96, 168],
  [480, 504],
  [648, 672],
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const ACTIVE = new Set(["requested", "confirmed", "waitlisted", "offered"]);

interface Breach {
  inv: string;
  subject: string;
  step: number;
  op: string;
  at: string;
  detail: string;
  trail: string[];
  later: number;
}

describe("I2 conservation fuzz", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let env: Cloudflare.Env;

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(new Date(T0));
    env = { ENV: "test", KV: fakeKv() } as unknown as Cloudflare.Env;
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", autoPromoteCutoffMin: 1440 })
      .onConflictDoUpdate({ target: clubSettings.id, set: { autoPromoteCutoffMin: 1440 } });
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
    configureRsvpDeps({});
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  async function runSeed(seed: number): Promise<void> {
    const startedAt = performance.now();
    const rng = mulberry32(seed);
    const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
    const chance = (p: number) => rng() < p;
    function pick<X>(xs: readonly X[]): X {
      return xs[int(0, xs.length - 1)]!;
    }

    // ------------------------------------------------------------------ bookkeeping
    const breaches: Breach[] = [];
    const seen = new Map<string, Breach>();
    const trail: string[] = [];
    const stats = new Map<string, Map<string, number>>();
    let step = -1;
    let keySeq = 0;
    let curKind = "setup";
    let curDesc = "setup";
    let lastWrite: {
      as: Member;
      method: "POST" | "PUT" | "PATCH" | "DELETE";
      path: string;
      body: unknown;
      key: string;
      status: number;
    } | null = null;

    function report(inv: string, subject: string, detail: string) {
      const k = `${inv}|${subject}`;
      const prior = seen.get(k);
      if (prior) {
        prior.later += 1;
        return;
      }
      if (breaches.length >= 40) return;
      const b: Breach = {
        inv,
        subject,
        step,
        op: curDesc,
        at: clock.now().toISOString(),
        detail,
        trail: trail.slice(-6),
        later: 0,
      };
      seen.set(k, b);
      breaches.push(b);
    }

    // ------------------------------------------------------------------ http
    async function call(
      as: Member,
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      path: string,
      opts: { body?: unknown; key?: string; replay?: boolean } = {},
    ): Promise<Api> {
      const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: as.clerkUserId };
      const key = method === "GET" ? "" : (opts.key ?? `fz${String(seed)}_${String(++keySeq)}`);
      if (method !== "GET") headers["Idempotency-Key"] = key;
      const init: RequestInit = { method, headers };
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(opts.body);
      }
      let res: Response;
      let text: string;
      try {
        res = await createApp().request(`/api/v1${path}`, init, env);
        text = await res.text();
      } catch (err) {
        report(
          "no_escaped_errors",
          `${curKind}:throw`,
          `request threw ${method} ${path}: ${String(err)}`,
        );
        return { status: 599, body: null };
      }
      let body: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any -- loosely typed test helper
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      const bucket = stats.get(curKind) ?? new Map<string, number>();
      stats.set(curKind, bucket);
      const label = `${String(res.status)}${typeof body?.error === "string" ? `:${String(body.error)}` : ""}`;
      bucket.set(label, (bucket.get(label) ?? 0) + 1);
      if (res.status >= 500) {
        report(
          "no_escaped_errors",
          `${curKind}:${String(res.status)}`,
          `HTTP ${String(res.status)} from ${method} ${path}: ${text.slice(0, 300)}`,
        );
      }
      if (method !== "GET" && !opts.replay && res.status < 500) {
        lastWrite = {
          as,
          method,
          path,
          body: opts.body,
          key,
          status: res.status,
        };
      }
      return { status: res.status, body };
    }

    const fmt = (r: Api) =>
      `${String(r.status)}${typeof r.body?.error === "string" ? `:${String(r.body.error)}` : ""}`;
    async function go(
      desc: string,
      as: Member,
      method: "POST" | "PUT" | "PATCH" | "DELETE",
      path: string,
      body?: unknown,
    ): Promise<{ text: string; res: Api }> {
      curDesc = desc;
      const res = await call(as, method, path, body === undefined ? {} : { body });
      return { text: `${desc} -> ${fmt(res)}`, res };
    }

    // ------------------------------------------------------------------ world setup
    const adm = await makeMember(t.db, { role: "admin" });
    const members: Member[] = [];
    for (let i = 0; i < 10; i++) {
      members.push(await makeMember(t.db, { status: i === 9 ? "inactive" : "active" }));
    }
    const label = new Map<string, string>([[adm.id, "admin"]]);
    members.forEach((m, i) => label.set(m.id, `m${String(i)}`));
    const byId = new Map(members.map((m) => [m.id, m]));
    const lab = (m: Member) => label.get(m.id) ?? m.id;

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
      capacity: 6,
      passPrice: 600,
      adhocFee: FEE,
      maxGuestsDefault: 2,
      rsvpCloseOffsetMin: 1440,
      shareSlug: "ser-1",
      passCap: 6,
    });
    const eventIds: string[] = [];
    for (const [i, [closeH, startH]] of EVENT_PLAN.entries()) {
      const e = await createEvent(
        { db: t.db, clock, publishOg: new FakePublishOg() },
        {
          seriesId: "ser_1",
          kind: "series",
          createdBy: adm.id,
          title: `Thursday ${String(i)}`,
          format: "Mixed Doubles",
          startsAt: new Date(T0 + startH * HOUR),
          endsAt: new Date(T0 + (startH + 2) * HOUR),
          location: "Hall X",
          capacity: 6,
          adhocFee: FEE,
          maxGuestsPerMember: 2,
          rsvpCloseAt: new Date(T0 + closeH * HOUR),
          allocationMode: "tiered",
        },
      );
      eventIds.push(e.id);
      label.set(e.id, `E${String(i)}`);
    }
    const evLab = (id: string) => label.get(id) ?? id;

    const led = createLedgerService({ db: t.db, clock });
    async function seedPass(m: Member, id: string, price: number) {
      await t.db.insert(passTable).values({
        id,
        memberId: m.id,
        seriesId: "ser_1",
        priceCharged: price,
        eventsCovered: 20,
        status: "active",
        purchasedAt: new Date(T0 - 24 * HOUR),
      });
      await led.charge({
        memberId: m.id,
        amountSek: price,
        reason: "pass",
        passId: id,
        idempotencyKey: `pass:${id}`,
      });
    }
    curKind = "setup";
    curDesc = "setup";
    const day = () => clock.now().toISOString().slice(0, 10);
    const pay = (m: Member, amountSek: number) =>
      call(adm, "POST", "/admin/payments", { body: { memberId: m.id, amountSek, note: "seed" } });

    await seedPass(members[0]!, "pas_fz0", 600);
    await pay(members[0]!, 600); // fully paid pass
    await seedPass(members[1]!, "pas_fz1", 600);
    await pay(members[1]!, 250); // partly paid pass
    await pay(members[3]!, 500); // prepayment -> credit
    await led.charge({
      memberId: members[4]!.id,
      amountSek: 240,
      reason: "manual",
      note: "seed",
      idempotencyKey: "seed-m4",
    });
    await pay(members[4]!, 100);
    await led.charge({
      memberId: members[9]!.id,
      amountSek: 300,
      reason: "manual",
      note: "seed",
      idempotencyKey: "seed-m9",
    });
    await call(members[5]!, "POST", "/me/payment-claims", {
      body: { amountSek: 200, paidOn: day() },
    });

    // ------------------------------------------------------------------ state readers
    const eventsNow = () => t.db.select().from(eventTable).orderBy(asc(eventTable.startsAt));
    const isOpen = (e: EventRow) =>
      e.status === "scheduled" && e.rsvpCloseAt.getTime() > clock.now().getTime();
    const isEnded = (e: EventRow) =>
      e.status === "cancelled" ||
      e.status === "completed" ||
      e.endsAt.getTime() <= clock.now().getTime();
    const rsvpsOf = (eventId: string) =>
      t.db.select().from(rsvpTable).where(eq(rsvpTable.eventId, eventId));
    const guestsOfEvent = (eventId: string) =>
      t.db
        .select({ g: guestTable, hostMemberId: rsvpTable.memberId })
        .from(guestTable)
        .innerJoin(rsvpTable, eq(guestTable.rsvpId, rsvpTable.id))
        .where(eq(rsvpTable.eventId, eventId));
    const balanceOf = (m: Member) => led.balance(m.id);

    // ------------------------------------------------------------------ invariants
    async function checkInvariants(): Promise<void> {
      const [ledgerRows, events, rsvps, guests, sums] = await Promise.all([
        t.db.select().from(ledgerEntry).orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id)),
        eventsNow(),
        t.db.select().from(rsvpTable),
        t.db
          .select({ g: guestTable, eventId: rsvpTable.eventId, hostMemberId: rsvpTable.memberId })
          .from(guestTable)
          .innerJoin(rsvpTable, eq(guestTable.rsvpId, rsvpTable.id)),
        t.db
          .select({
            memberId: ledgerEntry.memberId,
            total: sql<string>`coalesce(sum(${ledgerEntry.amountSek}), 0)`,
          })
          .from(ledgerEntry)
          .groupBy(ledgerEntry.memberId),
      ]);
      const sqlBalance = new Map(sums.map((s) => [s.memberId, Number(s.total)]));

      // ---- ledger shape + reversal integrity (feeds inv 1)
      const byEntryId = new Map<string, LedgerRow>(ledgerRows.map((r) => [r.id, r]));
      const reversalCount = new Map<string, number>();
      const perMember = new Map<string, LedgerRow[]>();
      for (const r of ledgerRows) {
        const list = perMember.get(r.memberId) ?? [];
        list.push(r);
        perMember.set(r.memberId, list);
        const sign =
          r.kind === "charge"
            ? r.amountSek > 0
            : r.kind === "payment"
              ? r.amountSek < 0
              : r.amountSek !== 0;
        if (!sign || !Number.isInteger(r.amountSek)) {
          report("1_ledger_shape", r.id, `bad ${r.kind}/${r.reason} amount ${String(r.amountSek)}`);
        }
        if (r.kind === "reversal") {
          const target = r.reversesEntryId ? byEntryId.get(r.reversesEntryId) : undefined;
          if (!target || target.kind === "reversal") {
            report("1_reversal_integrity", r.id, `reversal ${r.id} has no valid target`);
            continue;
          }
          reversalCount.set(target.id, (reversalCount.get(target.id) ?? 0) + 1);
          // Partial reversals are designed behavior since the F-I2-001 fix (#198/#203):
          // a reversal may cover a PART of its target (waiver-capped pass revoke,
          // outstanding-capped entry waiver). Valid: same member, opposite sign, and
          // |amount| <= target amount. Exact cancellation remains valid too.
          const validFull = target.memberId === r.memberId && target.amountSek === -r.amountSek;
          const validPartial =
            target.memberId === r.memberId &&
            target.amountSek > 0 &&
            -r.amountSek > 0 &&
            -r.amountSek <= target.amountSek;
          if (!validFull && !validPartial) {
            report(
              "1_reversal_integrity",
              r.id,
              `reversal ${String(r.amountSek)} of ${target.id} (${String(target.amountSek)}, member ${target.memberId} vs ${r.memberId})`,
            );
          }
        }
      }
      for (const [target, n] of reversalCount) {
        if (n > 1) {
          report("1_reversal_integrity", target, `entry ${target} reversed ${String(n)} times`);
        }
      }

      // ---- inv 1 + 4 per member
      for (const m of members) {
        const rows = perMember.get(m.id) ?? [];
        const res = itemize(
          rows.map((r) => ({
            id: r.id,
            kind: r.kind,
            amountSek: r.amountSek,
            reason: r.reason,
            createdAt: r.createdAt.getTime(),
            reversesEntryId: r.reversesEntryId,
          })),
        );
        const bal = sqlBalance.get(m.id) ?? 0;
        let debitOut = 0;
        let creditOut = 0;
        let debitAlloc = 0;
        let creditAlloc = 0;
        for (const it of res.items) {
          if (it.status === "reversed" || it.status === "reversal") continue;
          if (it.entry.amountSek > 0) {
            debitOut += it.outstandingSek;
            debitAlloc += it.allocatedSek;
          } else {
            creditOut += it.outstandingSek;
            creditAlloc += it.allocatedSek;
          }
        }
        const bad =
          res.balanceSek !== bal ||
          res.owedSek !== Math.max(bal, 0) ||
          res.creditSek !== Math.max(-bal, 0) ||
          debitOut !== res.owedSek ||
          creditOut !== res.creditSek ||
          debitAlloc !== creditAlloc;
        if (bad) {
          report(
            "1_balance_vs_itemize",
            lab(m),
            `sqlBalance=${String(bal)} itemize{balance=${String(res.balanceSek)} owed=${String(res.owedSek)} credit=${String(res.creditSek)} debitOutstanding=${String(debitOut)} creditOutstanding=${String(creditOut)} allocDebit=${String(debitAlloc)} allocCredit=${String(creditAlloc)}}`,
          );
        }
        const paid = rows.filter((r) => r.kind === "payment").reduce((s, r) => s - r.amountSek, 0);
        if (res.creditSek > paid) {
          report(
            "4_credit_without_payment",
            lab(m),
            `credit=${String(res.creditSek)} > confirmed payments=${String(paid)} (balance=${String(bal)}; ledger: ${rows
              .map((r) => `${r.kind}/${r.reason}:${String(r.amountSek)}`)
              .join(", ")})`,
          );
        }
      }

      // ---- seats
      const reversedIds = new Set(
        ledgerRows
          .filter((r) => r.kind === "reversal" && r.reversesEntryId)
          .map((r) => r.reversesEntryId),
      );
      const seatCharges = ledgerRows.filter(
        (r) =>
          r.kind === "charge" &&
          (r.reason === "adhoc" || r.reason === "guest") &&
          r.eventId !== null &&
          !reversedIds.has(r.id),
      );
      const guestById = new Map(guests.map((g) => [g.g.id, g]));
      // Seats an admin deliberately comped (waiver of the seat charge) are legitimately uncharged.
      const compedSeats = new Set<string>();
      for (const r of ledgerRows) {
        if (r.kind !== "reversal" || r.reason !== "waiver" || !r.reversesEntryId) continue;
        const target = byEntryId.get(r.reversesEntryId);
        if (target?.eventId) {
          compedSeats.add(`${target.eventId}|${target.memberId}|${target.guestId ?? ""}`);
        }
      }
      const seen2 = new Map<string, number>();
      for (const r of rsvps) {
        const k = `${r.eventId}|${r.memberId}`;
        seen2.set(k, (seen2.get(k) ?? 0) + 1);
      }
      for (const [k, n] of seen2) {
        if (n > 1) report("5_one_rsvp_per_member_event", k, `${String(n)} rsvp rows for ${k}`);
      }

      for (const e of events) {
        const eR = rsvps.filter((r) => r.eventId === e.id);
        const eG = guests.filter((g) => g.eventId === e.id);
        const confirmed =
          eR.filter((r) => r.status === "confirmed").length +
          eG.filter((g) => g.g.status === "confirmed").length;
        if (e.closedProcessedAt !== null && confirmed > e.capacity) {
          report(
            "2_confirmed_le_capacity",
            evLab(e.id),
            `${evLab(e.id)} (${e.status}, closed) confirmed members+guests=${String(confirmed)} > capacity=${String(e.capacity)}`,
          );
        }
        if (e.closedProcessedAt === null) {
          // Pre-close the seat count is not enforced (docs/areas/rsvp.md: "No seat counting before
          // close"): only prepaid tier-1 members are "confirmed" at PUT. Anything else confirmed
          // before close, or confirmed beyond capacity once tier 1 is excluded, is a breach.
          const tier1 = eR.filter((r) => r.status === "confirmed" && r.tier === 1).length;
          const other = confirmed - tier1;
          if (other > 0 || (confirmed > e.capacity && tier1 <= e.capacity)) {
            report(
              "2_confirmed_le_capacity",
              evLab(e.id),
              `${evLab(e.id)} (${e.status}, not closed) confirmed=${String(confirmed)} (tier1=${String(tier1)}, other=${String(other)}) capacity=${String(e.capacity)}`,
            );
          }
        }
        if (e.closedProcessedAt === null) continue;

        const charges = seatCharges.filter((c) => c.eventId === e.id);
        const unrefilled =
          eR.filter((r) => r.status === "late_cancelled" && !r.refilled).length +
          eG.filter((g) => g.g.status === "late_cancelled" && !g.g.refilled).length;
        if (charges.length > e.capacity + unrefilled) {
          report(
            "3_seat_charges_le_capacity_plus_unrefilled",
            evLab(e.id),
            `${evLab(e.id)} unreversed seat charges=${String(charges.length)} > capacity=${String(e.capacity)} + unrefilled late-cancels=${String(unrefilled)}`,
          );
        }

        // 3b. every seat charge sits on a live seat; no seat charged twice; every billable seat charged.
        const perSeat = new Map<string, number>();
        for (const c of charges) {
          const sk = `${c.memberId}|${c.guestId ?? ""}`;
          perSeat.set(sk, (perSeat.get(sk) ?? 0) + 1);
          if (c.amountSek !== e.adhocFee) {
            report(
              "3b_charge_amount",
              c.id,
              `charge ${c.id} ${String(c.amountSek)} != fee ${String(e.adhocFee)}`,
            );
          }
          if (c.guestId) {
            const g = guestById.get(c.guestId);
            const live =
              g &&
              (g.g.status === "confirmed" || (g.g.status === "late_cancelled" && !g.g.refilled));
            if (!live) {
              report(
                "3b_orphan_seat_charge",
                `${evLab(e.id)}:${c.id}`,
                `${evLab(e.id)} unreversed guest charge ${c.id} (${lab(byId.get(c.memberId)!)}) but guest is ${g ? `${g.g.status} refilled=${String(g.g.refilled)}` : "missing"}`,
              );
            }
          } else {
            const r = eR.find((x) => x.memberId === c.memberId);
            const live =
              r && (r.status === "confirmed" || (r.status === "late_cancelled" && !r.refilled));
            if (!live) {
              report(
                "3b_orphan_seat_charge",
                `${evLab(e.id)}:${c.id}`,
                `${evLab(e.id)} unreversed ${c.reason} charge ${c.id} on ${lab(byId.get(c.memberId)!)} (${c.idempotencyKey}) but rsvp is ${r ? `${r.status} refilled=${String(r.refilled)}` : "missing"}`,
              );
            }
          }
        }
        for (const [sk, n] of perSeat) {
          if (n > 1) {
            report(
              "3b_double_charged_seat",
              `${evLab(e.id)}:${sk}`,
              `${evLab(e.id)} seat ${sk} has ${String(n)} unreversed charges`,
            );
          }
        }
        for (const r of eR) {
          if (r.status !== "confirmed") continue;
          if (e.kind === "series" && r.tier === 1) continue;
          if (!perSeat.has(`${r.memberId}|`) && !compedSeats.has(`${e.id}|${r.memberId}|`)) {
            report(
              "3b_confirmed_seat_uncharged",
              `${evLab(e.id)}:${r.memberId}`,
              `${evLab(e.id)} ${lab(byId.get(r.memberId)!)} confirmed (tier ${String(r.tier)}) with no unreversed charge`,
            );
          }
        }
        for (const g of eG) {
          if (g.g.status !== "confirmed") continue;
          if (
            !perSeat.has(`${g.hostMemberId}|${g.g.id}`) &&
            !compedSeats.has(`${e.id}|${g.hostMemberId}|${g.g.id}`)
          ) {
            report(
              "3b_confirmed_seat_uncharged",
              `${evLab(e.id)}:${g.g.id}`,
              `${evLab(e.id)} guest ${g.g.id} of ${lab(byId.get(g.hostMemberId)!)} confirmed with no unreversed charge`,
            );
          }
        }
      }
    }

    // ------------------------------------------------------------------ operations
    const putPath = (e: EventRow, wrong: boolean) =>
      isOpen(e) !== wrong ? `/events/${e.id}/rsvp` : `/events/${e.id}/rsvp/late`;
    const guestNames = (n: number) => Array.from({ length: n }, (_, i) => `Guest ${String(i)}`);

    async function activeGuestCount(rsvpId: string): Promise<number> {
      const rows = await t.db.select().from(guestTable).where(eq(guestTable.rsvpId, rsvpId));
      return rows.filter((g) => ACTIVE.has(g.status)).length;
    }
    const randomEvent = async () => {
      const evs = await eventsNow();
      const live = evs.filter((e) => !isEnded(e));
      return chance(0.85) && live.length > 0 ? pick(live) : pick(evs);
    };

    async function opPut(): Promise<string> {
      const e = await randomEvent();
      const m = pick(members);
      const n = int(0, 2);
      const wrong = chance(0.08);
      const path = putPath(e, wrong);
      return (
        await go(
          `PUT ${path.endsWith("/late") ? "late" : "rsvp"} ${lab(m)} ${evLab(e.id)} guests=${String(n)}`,
          m,
          "PUT",
          path,
          { guests: guestNames(n) },
        )
      ).text;
    }
    async function opCancel(): Promise<string> {
      const e = await randomEvent();
      const active = (await rsvpsOf(e.id)).filter((r) => ACTIVE.has(r.status));
      const m =
        active.length > 0 && chance(0.85) ? byId.get(pick(active).memberId)! : pick(members);
      if (isOpen(e)) {
        return (
          await go(`DELETE rsvp ${lab(m)} ${evLab(e.id)}`, m, "DELETE", `/events/${e.id}/rsvp`)
        ).text;
      }
      return (
        await go(
          `late-cancel ${lab(m)} ${evLab(e.id)}`,
          m,
          "POST",
          `/events/${e.id}/rsvp/late-cancel`,
          {},
        )
      ).text;
    }
    async function opDecline(): Promise<string> {
      const e = await randomEvent();
      const m = pick(members);
      return (
        await go(`decline ${lab(m)} ${evLab(e.id)}`, m, "POST", `/events/${e.id}/rsvp/decline`, {})
      ).text;
    }
    async function opGuestDelta(): Promise<string> {
      const e = await randomEvent();
      const active = (await rsvpsOf(e.id)).filter((r) => ACTIVE.has(r.status));
      if (active.length === 0) return opPut();
      const r = pick(active);
      const m = byId.get(r.memberId)!;
      const c = await activeGuestCount(r.id);
      const add = c === 0 || (c < 2 && chance(0.5));
      const n = add ? c + 1 : c - 1;
      const path = putPath(e, false);
      return (
        await go(
          `guest ${add ? "add" : "remove"} ${lab(m)} ${evLab(e.id)} ${String(c)}->${String(n)}`,
          m,
          "PUT",
          path,
          { guests: guestNames(n) },
        )
      ).text;
    }
    async function opLateCancelGuest(): Promise<string> {
      const evs = (await eventsNow()).filter((e) => e.closedProcessedAt !== null && !isEnded(e));
      const e = evs.length > 0 ? pick(evs) : await randomEvent();
      const gs = (await guestsOfEvent(e.id)).filter((x) => ACTIVE.has(x.g.status));
      if (gs.length === 0) return opCancel();
      const x = pick(gs);
      const m = byId.get(x.hostMemberId)!;
      return (
        await go(
          `late-cancel guest ${x.g.id.slice(0, 6)}(${x.g.status}) of ${lab(m)} ${evLab(e.id)}`,
          m,
          "POST",
          `/events/${e.id}/rsvp/late-cancel`,
          { guestId: x.g.id },
        )
      ).text;
    }
    async function opClaim(): Promise<string> {
      const evs = await eventsNow();
      const offers: Array<{ e: EventRow; m: Member; guestId?: string }> = [];
      for (const e of evs) {
        for (const r of await rsvpsOf(e.id)) {
          if (r.status === "offered") offers.push({ e, m: byId.get(r.memberId)! });
        }
        for (const x of await guestsOfEvent(e.id)) {
          if (x.g.status === "offered") {
            offers.push({ e, m: byId.get(x.hostMemberId)!, guestId: x.g.id });
          }
        }
      }
      if (offers.length > 0 && chance(0.9)) {
        const o = pick(offers);
        return (
          await go(
            `claim ${lab(o.m)} ${evLab(o.e.id)}${o.guestId ? ` guest ${o.guestId.slice(0, 6)}` : ""}`,
            o.m,
            "POST",
            `/events/${o.e.id}/claim`,
            o.guestId ? { guestId: o.guestId } : {},
          )
        ).text;
      }
      const e = await randomEvent();
      const m = pick(members);
      return (
        await go(`claim(no offer) ${lab(m)} ${evLab(e.id)}`, m, "POST", `/events/${e.id}/claim`, {})
      ).text;
    }
    async function opCapacity(): Promise<string> {
      const e = await randomEvent();
      const cap = Math.min(9, Math.max(1, e.capacity + pick([-2, -1, 1, 1, 2])));
      const override = chance(0.4);
      return (
        await go(
          `capacity ${evLab(e.id)} ${String(e.capacity)}->${String(cap)} override=${String(override)}`,
          adm,
          "PATCH",
          `/events/${e.id}/capacity`,
          { capacity: cap, override },
        )
      ).text;
    }
    async function activePasses() {
      return t.db
        .select()
        .from(passTable)
        .where(and(eq(passTable.seriesId, "ser_1"), eq(passTable.status, "active")));
    }
    async function opPassBuy(): Promise<string> {
      const have = new Set((await activePasses()).map((p) => p.memberId));
      const m = pick(members.filter((x) => !have.has(x.id)).concat(members.slice(0, 1)));
      return (
        await go(`pass buy ${lab(m)}`, m, "POST", "/passes", {
          seriesId: "ser_1",
          acceptedTerms: true,
        })
      ).text;
    }
    async function opPassGrant(): Promise<string> {
      const m = pick(members);
      const price = chance(0.5) ? { priceSek: pick([0, 100, 300, 600]) } : {};
      return (
        await go(`pass grant ${lab(m)} ${JSON.stringify(price)}`, adm, "POST", "/admin/passes", {
          memberId: m.id,
          seriesId: "ser_1",
          ...price,
        })
      ).text;
    }
    async function opPassRevoke(): Promise<string> {
      const ps = await activePasses();
      if (ps.length === 0) return opPassBuy();
      const p = pick(ps);
      return (
        await go(
          `pass revoke ${p.id.slice(0, 8)} of ${lab(byId.get(p.memberId)!)}`,
          adm,
          "POST",
          `/admin/passes/${p.id}/revoke`,
          {},
        )
      ).text;
    }
    async function opClaimFile(): Promise<string> {
      const m = pick(members);
      const amount = pick([50, 100, 120, 240, 360, 500]);
      return (
        await go(`claim-file ${lab(m)} ${String(amount)}`, m, "POST", "/me/payment-claims", {
          amountSek: amount,
          paidOn: day(),
        })
      ).text;
    }
    async function pendingClaims() {
      return t.db.select().from(paymentClaim).where(eq(paymentClaim.status, "pending"));
    }
    async function opClaimConfirm(): Promise<string> {
      const cs = await pendingClaims();
      if (cs.length === 0) return opClaimFile();
      const c = pick(cs);
      return (
        await go(
          `claim-confirm ${c.id.slice(0, 8)} ${lab(byId.get(c.memberId)!)} ${String(c.amountSek)}`,
          adm,
          "POST",
          `/admin/payment-claims/${c.id}/confirm`,
        )
      ).text;
    }
    async function opClaimReject(): Promise<string> {
      const cs = await pendingClaims();
      if (cs.length === 0) return opClaimFile();
      const c = pick(cs);
      return (
        await go(
          `claim-reject ${c.id.slice(0, 8)} ${lab(byId.get(c.memberId)!)} ${String(c.amountSek)}`,
          adm,
          "POST",
          `/admin/payment-claims/${c.id}/reject`,
          { reason: "no match" },
        )
      ).text;
    }
    async function opAdminPay(): Promise<string> {
      const m = pick(members);
      const amount = int(20, 400);
      return (
        await go(`admin-pay ${lab(m)} ${String(amount)}`, adm, "POST", "/admin/payments", {
          memberId: m.id,
          amountSek: amount,
          note: "fuzz",
        })
      ).text;
    }
    async function opWaiver(): Promise<string> {
      const m = pick(members);
      const bal = await balanceOf(m);
      if (bal > 0 && !chance(0.2)) {
        const amount = int(1, bal);
        const out = await go(
          `waiver ${lab(m)} ${String(amount)} (bal ${String(bal)})`,
          adm,
          "POST",
          "/admin/adjustments",
          {
            type: "waiver",
            memberId: m.id,
            amountSek: amount,
            note: "fuzz",
          },
        );
        if (out.res.status !== 201) {
          report(
            "waiver_within_balance_accepted",
            lab(m),
            `${out.text}: a waiver within the balance was refused`,
          );
        }
        return out.text;
      }
      const amount = Math.max(bal, 0) + int(1, 200);
      const out = await go(
        `waiver(over) ${lab(m)} ${String(amount)} (bal ${String(bal)})`,
        adm,
        "POST",
        "/admin/adjustments",
        {
          type: "waiver",
          memberId: m.id,
          amountSek: amount,
          note: "fuzz",
        },
      );
      if (out.res.status === 201) {
        report(
          "waiver_over_balance_refused",
          lab(m),
          `${out.text}: waiver above the balance was accepted`,
        );
      }
      return out.text;
    }
    async function opWaiverEntry(): Promise<string> {
      const rows = await t.db.select().from(ledgerEntry);
      const reversed = new Set(
        rows.filter((r) => r.kind === "reversal").map((r) => r.reversesEntryId),
      );
      const cands = rows.filter(
        (r) =>
          r.kind === "charge" &&
          (r.reason === "adhoc" || r.reason === "guest") &&
          !reversed.has(r.id),
      );
      if (cands.length === 0) return opWaiver();
      const c = pick(cands);
      return (
        await go(
          `waiver-entry ${c.id.slice(0, 14)} ${lab(byId.get(c.memberId)!)} ${String(c.amountSek)}`,
          adm,
          "POST",
          "/admin/adjustments",
          {
            type: "waiver",
            entryId: c.id,
            note: "fuzz",
          },
        )
      ).text;
    }
    async function opReplay(): Promise<string> {
      const w = lastWrite;
      if (!w) return opAdminPay();
      curDesc = `replay ${w.method} ${w.path} key=${w.key}`;
      const res = await call(w.as, w.method, w.path, { body: w.body, key: w.key, replay: true });
      if (w.status < 300 && res.status !== w.status) {
        report(
          "idempotent_replay_mismatch",
          w.path,
          `${curDesc}: original ${String(w.status)}, replay ${fmt(res)}`,
        );
      }
      return `${curDesc} -> ${fmt(res)}`;
    }
    async function opClose(): Promise<string> {
      curDesc = "close-due";
      try {
        const due = (await eventsNow()).filter(
          (e) =>
            e.status === "scheduled" &&
            e.closedProcessedAt === null &&
            e.rsvpCloseAt.getTime() <= clock.now().getTime(),
        );
        if (chance(0.5)) {
          const n = await closeDueEvents(t.db, clock, { limit: null });
          return `closeDueEvents -> ${String(n)}`;
        }
        for (const e of due) await closeEvent(t.db, clock, e.id);
        return `closeEvent x${String(due.length)}`;
      } catch (err) {
        report("no_escaped_errors", "close:throw", `close threw: ${String(err)}`);
        return `close threw ${String(err)}`;
      }
    }

    const OPS: Array<[number, string, () => Promise<string>]> = [
      [22, "rsvp_put", opPut],
      [10, "rsvp_cancel", opCancel],
      [3, "rsvp_decline", opDecline],
      [8, "guest_delta", opGuestDelta],
      [8, "late_cancel_guest", opLateCancelGuest],
      [9, "claim_spot", opClaim],
      [6, "capacity", opCapacity],
      [3, "pass_buy", opPassBuy],
      [1, "pass_grant", opPassGrant],
      [3, "pass_revoke", opPassRevoke],
      [5, "claim_file", opClaimFile],
      [4, "claim_confirm", opClaimConfirm],
      [2, "claim_reject", opClaimReject],
      [5, "admin_pay", opAdminPay],
      [5, "waiver", opWaiver],
      [2, "waiver_entry", opWaiverEntry],
      [3, "replay", opReplay],
      [3, "close_due", opClose],
    ];
    const totalWeight = OPS.reduce((s, o) => s + o[0], 0);
    const pickOp = () => {
      let r = rng() * totalWeight;
      for (const o of OPS) {
        r -= o[0];
        if (r < 0) return o;
      }
      return OPS[0]!;
    };

    function advanceClock(small: boolean) {
      if (small) {
        clock.advance(int(1, 20) * MIN);
        return;
      }
      if (!chance(0.55)) return;
      const r = rng();
      const ms =
        r < 0.7
          ? int(1, 45) * MIN
          : r < 0.99
            ? int(1, 6) * HOUR + int(0, 59) * MIN
            : int(12, 30) * HOUR;
      clock.set(new Date(Math.min(MAIN_CLOCK_CAP, clock.now().getTime() + ms)));
    }
    async function eagerClose() {
      const due = (await eventsNow()).filter(
        (e) =>
          e.status === "scheduled" &&
          e.closedProcessedAt === null &&
          e.rsvpCloseAt.getTime() <= clock.now().getTime(),
      );
      if (due.length === 0 || chance(0.25)) return; // 25%: leave it to the lazy close-on-read path
      curKind = "close_tick";
      curDesc = "close-tick";
      try {
        if (chance(0.5)) await closeDueEvents(t.db, clock, { limit: null });
        else for (const e of due) await closeEvent(t.db, clock, e.id);
      } catch (err) {
        report("no_escaped_errors", "close_tick:throw", `close tick threw: ${String(err)}`);
      }
    }

    async function runOps(n: number, small: boolean) {
      for (let i = 0; i < n; i++) {
        step += 1;
        curKind = "clock";
        advanceClock(small);
        await eagerClose();
        const [, kind, run] = pickOp();
        curKind = kind;
        const text = await run();
        trail.push(`#${String(step)} ${clock.now().toISOString().slice(5, 16)} ${text}`);
        curKind = "invariants";
        await checkInvariants();
      }
    }
    async function settle(toH: number, tag: string) {
      step += 1;
      clock.set(new Date(T0 + toH * HOUR));
      curKind = tag;
      curDesc = tag;
      await closeDueEvents(t.db, clock, { limit: null });
      trail.push(`#${String(step)} ${tag} clock=${clock.now().toISOString()}`);
      await checkInvariants();
    }

    // ------------------------------------------------------------------ run
    await checkInvariants();
    await runOps(MAIN_OPS, false);
    await settle(482, "settle-E2-closed");
    await runOps(TAIL_OPS, true);
    await settle(650, "settle-E3-closed");

    const ms = Math.round(performance.now() - startedAt);
    const summary = [...stats.entries()]
      .map(([k, v]) => `${k}{${[...v.entries()].map(([s, c]) => `${s}=${String(c)}`).join(" ")}}`)
      .join("\n  ");
    console.info(
      `[fuzz seed=${String(seed)}] steps=${String(step + 1)} runtimeMs=${String(ms)} breaches=${String(breaches.length)} clockEnd=${clock.now().toISOString()}\n  ${summary}`,
    );

    if (breaches.length > 0) {
      const msg = breaches
        .map(
          (b) =>
            `seed=${String(seed)} step=${String(b.step)} invariant=${b.inv} subject=${b.subject} at=${b.at} (+${String(b.later)} later repeats)\n    op: ${b.op}\n    ${b.detail}\n    last ops:\n      ${b.trail.join("\n      ")}`,
        )
        .join("\n\n");
      throw new Error(`conservation fuzz: ${String(breaches.length)} breach(es)\n${msg}`);
    }
  }

  it("repro: partial waiver, then revoke of the pass it covered, leaves credit with no payment behind it", async () => {
    await t.db.insert(term).values({
      id: "term_r",
      name: "Spring 2027",
      startsOn: "2027-01-01",
      endsOn: "2027-06-30",
      status: "active",
    });
    await t.db.insert(series).values({
      id: "ser_r",
      termId: "term_r",
      name: "Thursday Mixed",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      location: "Hall X",
      capacity: 6,
      passPrice: 600,
      adhocFee: FEE,
      maxGuestsDefault: 2,
      rsvpCloseOffsetMin: 1440,
      shareSlug: "ser-r",
      passCap: 6,
    });
    const admin = await makeMember(t.db, { role: "admin" });
    const m = await makeMember(t.db);
    let k = 0;
    const post = async (path: string, body: unknown) => {
      const res = await createApp().request(
        `/api/v1${path}`,
        {
          method: "POST",
          headers: {
            [TEST_IDENTITY_HEADER]: admin.clerkUserId,
            "Idempotency-Key": `repro_${String(++k)}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
        env,
      );
      return { status: res.status, body: (await res.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- test helper
    };
    const grant = await post("/admin/passes", { memberId: m.id, seriesId: "ser_r", priceSek: 400 });
    expect(grant.status).toBe(201);
    const waiver = await post("/admin/adjustments", {
      type: "waiver",
      memberId: m.id,
      amountSek: 300,
      note: "partial waiver",
    });
    expect(waiver.status).toBe(201); // balance 400 -> 100: within the #183 cap
    const revoke = await post(`/admin/passes/${String(grant.body.pass.id)}/revoke`, {});
    expect(revoke.status).toBe(200);
    const ledger = createLedgerService({ db: t.db, clock });
    const itemized = await ledger.itemize(m.id);
    const paid = (await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, m.id)))
      .filter((r) => r.kind === "payment")
      .reduce((sum, r) => sum - r.amountSek, 0);
    // Member paid nothing and owed 400 (+85 club fee); 300 was forgiven, then the revoke reversed
    // the FULL 400 pass charge: balance 485 - 300 - 400 = -215 of credit with no payment behind it.
    expect({ creditSek: itemized.creditSek, paid }).toEqual({ creditSek: 0, paid: 0 });
  });

  it.each(SEEDS)(
    "seed %i: ledger conservation + seat invariants hold after every step",
    async (seed) => {
      await runSeed(seed);
    },
    600_000,
  );
});
