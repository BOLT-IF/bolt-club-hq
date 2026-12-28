import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  auditLog,
  clubSettings,
  event,
  ledgerEntry,
  receipt,
  receiptEntry,
  series,
  term,
} from "../../../db/schema";
import { indexMemberLedger, reviewStateFromIndex } from "../../domain/receipts";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import { createLedgerService } from "../ledger/service";
import { requestIdMiddleware } from "../ops/logging";
import termsRoutes from "../terms/routes";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { closeEvent } from "./close";
import { configureRsvpDeps } from "./deps";
import eventchangeRoutes from "./eventchange";
import postcloseRoutes from "./postclose";
import rsvpRoutes from "./routes";

const NOW = "2027-04-01T12:00:00Z";
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(new Date(NOW).getTime() + hours * HOUR);
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

describe("S14.1 commitment-safe edits (event + recurrence) & partially waived reversal review", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", rsvpRoutes)
      .route("/", postcloseRoutes)
      .route("/", eventchangeRoutes)
      .route("/", termsRoutes);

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

  async function seedSeriesAndEvent(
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
        capacity: 8,
        passPrice: 1000,
        adhocFee: 100,
        maxGuestsDefault: 1,
        rsvpCloseOffsetMin: 1440,
        shareSlug: "ser-1",
        passCap: 8,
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
        adhocFee: 100,
        maxGuestsPerMember: 1,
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

  it("Scenario 16: partially waived 85 kr charge flags ledger.reversal_review_needed without recrediting forgiven debt, and keeps issued receipt immutable", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db, { displayName: "Player" });
    const ev = await seedSeriesAndEvent(admin.id, { adhocFee: 85 });

    await send("PUT", `/events/${ev.id}/rsvp`, player.clerkUserId, { body: { guests: [] } });
    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);

    const [chargeRow] = await t.db
      .select()
      .from(ledgerEntry)
      .where(and(eq(ledgerEntry.memberId, player.id), eq(ledgerEntry.eventId, ev.id)));
    expect(chargeRow?.amountSek).toBe(85);

    const ledger = createLedgerService({ db: t.db, clock });
    await ledger.adjust({
      memberId: player.id,
      amountSek: -30,
      reason: "waiver",
      note: "Goodwill partial waiver",
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "waive-30",
    });
    expect(await ledger.balance(player.id)).toBe(55);

    // Whole-event cancel must NOT auto-reverse the partially waived charge; it must write audit review entry.
    clock.set(at(25));
    const cancelRes = await send("POST", `/events/${ev.id}/cancel`, admin.clerkUserId);
    expect(cancelRes.status).toBe(200);
    expect(await ledger.balance(player.id)).toBe(55);
    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "ledger.reversal_review_needed"));
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]!.after ?? "{}")).toMatchObject({
      entryId: chargeRow!.id,
      memberId: player.id,
      eventId: ev.id,
      amountSek: 85,
      waiverCoverSek: 30,
      reason: "partially_waived_charge",
    });

    // Separate full paid+receipted event: whole-event cancel leaves receipt row immutable and flags review state.
    clock.set(NOW);
    const receiptedMember = await makeMember(t.db, { displayName: "Receipted" });
    const ev2 = await seedSeriesAndEvent(admin.id, { adhocFee: 85 });
    await send("PUT", `/events/${ev2.id}/rsvp`, receiptedMember.clerkUserId, {
      body: { guests: [] },
    });
    clock.set(at(24));
    await closeEvent(t.db, clock, ev2.id);

    const [ev2Charge] = await t.db
      .select()
      .from(ledgerEntry)
      .where(and(eq(ledgerEntry.memberId, receiptedMember.id), eq(ledgerEntry.eventId, ev2.id)));
    await ledger.recordPayment({
      memberId: receiptedMember.id,
      amountSek: 85,
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "pay-rcpt",
    });
    const frozenLines = [{ description: "Drop-in", quantity: 1, unitSek: 85, sumSek: 85 }];
    await t.db.insert(receipt).values({
      id: "rcp_test_1",
      number: "20270001",
      memberId: receiptedMember.id,
      periodKind: "term",
      periodKey: "term_1",
      periodLabel: "Spring 2027",
      issuedAt: at(24.5),
      issuedBy: admin.id,
      status: "active",
      payerName: "Receipted",
      recipientSnapshot: {
        orgName: "BOLT",
        orgNr: "802552-8749",
        addressLine1: "Line 1",
        addressLine2: "Line 2",
        email: "club@example.com",
        reference: "Ref",
      },
      lines: frozenLines,
      totalSek: 85,
      layoutVersion: 1,
      idempotencyKey: "idem-rcp-1",
    });
    await t.db.insert(receiptEntry).values({
      receiptId: "rcp_test_1",
      ledgerEntryId: ev2Charge!.id,
      amountSek: 85,
      active: true,
    });

    clock.set(at(25));
    await send("POST", `/events/${ev2.id}/cancel`, admin.clerkUserId);

    const [rcpAfter] = await t.db.select().from(receipt).where(eq(receipt.id, "rcp_test_1"));
    expect(rcpAfter?.totalSek).toBe(85);
    expect(rcpAfter?.lines).toEqual(frozenLines);

    const rowsAfter = (await ledger.itemize(receiptedMember.id)).items.map((i) => i.entry);
    const review = await reviewStateFromIndex(
      indexMemberLedger(rowsAfter),
      [{ ledgerEntryId: ev2Charge!.id, amountSek: 85 }],
      null,
    );
    expect(review.needsReview).toBe(true);
  });

  it("Commitment-safe edits on PATCH /events/:id/details protect booked events and resolve overdue close first", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const oneoff = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Oneoff Paid",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        rsvpCloseAt: at(24),
        location: "Hall X",
        capacity: 8,
        adhocFee: 100,
        adhocFeeMode: "per_person",
        maxGuestsPerMember: 1,
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );

    await send("PUT", `/events/${oneoff.id}/rsvp`, player.clerkUserId, { body: { guests: [] } });

    // Higher fee, mode change, paid->free, earlier rsvpCloseAt are all blocked with 409 commitment_protected.
    for (const body of [
      { adhocFee: 120 },
      { adhocFeeMode: "total" },
      { adhocFee: 0 },
      { rsvpCloseAt: at(20).toISOString() },
    ]) {
      const res = await send("PATCH", `/events/${oneoff.id}/details`, admin.clerkUserId, { body });
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect(await res.json()).toEqual({ error: "commitment_protected" });
    }

    // Fee reduction within same paid basis (100 -> 60) and later rsvpCloseAt (<= startsAt) are allowed.
    const ok = await send("PATCH", `/events/${oneoff.id}/details`, admin.clerkUserId, {
      body: { adhocFee: 60, rsvpCloseAt: at(30).toISOString() },
    });
    expect(ok.status).toBe(200);

    // Overdue close is resolved inline before edit; editing fee/close now returns 409 event_closed, and event is closed & charged at 60 kr.
    clock.set(at(31));
    const afterDue = await send("PATCH", `/events/${oneoff.id}/details`, admin.clerkUserId, {
      body: { adhocFee: 50 },
    });
    expect(afterDue.status).toBe(409);
    expect(await afterDue.json()).toEqual({ error: "event_closed" });

    const [closedRow] = await t.db.select().from(event).where(eq(event.id, oneoff.id));
    expect(closedRow?.status).toBe("closed");
    const entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, oneoff.id));
    expect(entries.map((e) => e.amountSek)).toEqual([60]);
  });

  it("Commitment-safe edits on PATCH /series/:id/occurrences/:eventId enforce protections and close overdue events first", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await seedSeriesAndEvent(admin.id, { adhocFee: 100 });
    await send("PUT", `/events/${ev.id}/rsvp`, player.clerkUserId, { body: { guests: [] } });

    const path = `/series/ser_1/occurrences/${ev.id}`;
    // Higher fee, paid->free, earlier rsvpCloseAt (larger offset) -> 409 commitment_protected.
    for (const body of [{ adhocFee: 120 }, { adhocFee: 0 }, { rsvpCloseOffsetMin: 1800 }]) {
      const res = await send("PATCH", path, admin.clerkUserId, { body });
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect(await res.json()).toEqual({ error: "commitment_protected" });
    }

    // Fee reduction and later deadline (smaller offset) allowed.
    const ok = await send("PATCH", path, admin.clerkUserId, {
      body: { adhocFee: 60, rsvpCloseOffsetMin: 720 },
    });
    expect(ok.status).toBe(200);

    // Move clock past the new close (at(48) - 12h = at(36)); PATCH closes it inline FIRST and returns 409 event_closed.
    clock.set(at(37));
    const overdue = await send("PATCH", path, admin.clerkUserId, {
      body: { location: "Hall Z" },
    });
    expect(overdue.status).toBe(409);
    expect(await overdue.json()).toEqual({ error: "event_closed" });

    const [closedRow] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(closedRow?.status).toBe("closed");
    const entries = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, ev.id));
    expect(entries.map((e) => e.amountSek)).toEqual([60]);
  });
});
