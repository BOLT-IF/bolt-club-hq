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
  rsvp,
  notification,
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
import {
  createTestDatabase,
  waitForBlockedTransaction,
  type TestDatabase,
} from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import claimRoutes from "./claim";
import { closeEvent } from "./close";
import { configureRsvpDeps } from "./deps";
import eventchangeRoutes from "./eventchange";
import organizerRoutes from "./organizer";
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
      .route("/", claimRoutes)
      .route("/", postcloseRoutes)
      .route("/", eventchangeRoutes)
      .route("/", organizerRoutes)
      .route("/", termsRoutes);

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

  it.each([
    ["PUT", "/rsvp"],
    ["PUT", "/rsvp/late"],
    ["POST", "/rsvp/late-cancel"],
    ["POST", "/claim"],
  ])("rejects malformed JSON on %s %s", async (method, endpoint) => {
    const player = await makeMember(t.db);
    const response = await app().request(
      "/events/missing" + endpoint,
      {
        method,
        headers: {
          [TEST_IDENTITY_HEADER]: player.clerkUserId,
          "Idempotency-Key": "malformed-json",
          "Content-Type": "application/json",
        },
        body: "{",
      },
      testEnv,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_body" });
  });

  it("cancels the event when another admin wins the race to reverse its charge", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db);
    const ev = await seedSeriesAndEvent(admin.id);
    const ledger = createLedgerService({ db: t.db, clock });
    const { entryId } = await ledger.charge({
      memberId: payer.id,
      eventId: ev.id,
      amountSek: 100,
      reason: "adhoc",
      idempotencyKey: "event-race-charge",
    });
    const requests: Promise<Response>[] = [];

    const [manual] = await Promise.allSettled([
      t.db.transaction(async (tx) => {
        await tx
          .select({ id: ledgerEntry.id })
          .from(ledgerEntry)
          .where(eq(ledgerEntry.id, entryId))
          .for("update");
        requests.push(send("POST", `/events/${ev.id}/cancel`, admin.clerkUserId));
        await waitForBlockedTransaction(tx);
        return createLedgerService({ db: tx, clock }).reverse({
          entryId,
          actor: { ...admin, seriesIds: [] },
          note: "Manual correction",
          idempotencyKey: "event-race-manual",
        });
      }),
    ]);
    const [cancel] = await Promise.all(requests);

    expect(manual).toMatchObject({ status: "fulfilled", value: { created: true } });
    expect(cancel?.status).toBe(200);
    const [updated] = await t.db
      .select({ status: event.status })
      .from(event)
      .where(eq(event.id, ev.id));
    expect(updated?.status).toBe("cancelled");
    const reversals = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.reversesEntryId, entryId));
    expect(reversals).toHaveLength(1);
    expect(await ledger.balance(payer.id)).toBe(0);
  });

  it("rechecks the payer's waiver after a concurrent balance waiver commits", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db);
    const ev = await seedSeriesAndEvent(admin.id);
    const ledger = createLedgerService({ db: t.db, clock });
    const { entryId } = await ledger.charge({
      memberId: payer.id,
      eventId: ev.id,
      amountSek: 100,
      reason: "adhoc",
      idempotencyKey: "charge-before-waiver",
    });
    const requests: Promise<Response>[] = [];

    await t.db.transaction(async (tx) => {
      // Use the member lock held by POST /admin/adjustments for a balance waiver.
      await tx.select({ id: member.id }).from(member).where(eq(member.id, payer.id)).for("update");
      requests.push(send("POST", `/events/${ev.id}/cancel`, admin.clerkUserId));
      await waitForBlockedTransaction(tx);
      await createLedgerService({ db: tx, clock }).adjust({
        memberId: payer.id,
        amountSek: -30,
        reason: "waiver",
        note: "Concurrent balance waiver",
        actor: { ...admin, seriesIds: [] },
        idempotencyKey: "balance-waiver-during-cancel",
      });
    });

    const [cancel] = await Promise.all(requests);
    expect(cancel?.status).toBe(200);
    expect(await ledger.balance(payer.id)).toBe(70);
    const [review] = await t.db
      .select()
      .from(auditLog)
      .where(
        and(eq(auditLog.entityId, entryId), eq(auditLog.action, "ledger.reversal_review_needed")),
      );
    expect(review?.after).toContain('"waiverCoverSek":30');
  });

  it("rechecks waiver allocation after reversing another charge for the same payer", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db);
    const cancelled = await seedSeriesAndEvent(admin.id, { adhocFee: 85 });
    const other = await seedSeriesAndEvent(admin.id, { startsAt: at(72), endsAt: at(74) });
    const ledger = createLedgerService({ db: t.db, clock });
    const first = await ledger.charge({
      memberId: payer.id,
      eventId: cancelled.id,
      amountSek: 100,
      reason: "adhoc",
      idempotencyKey: "fifo-first",
    });
    clock.set(at(1));
    await ledger.charge({
      memberId: payer.id,
      eventId: other.id,
      amountSek: 100,
      reason: "adhoc",
      idempotencyKey: "fifo-other",
    });
    clock.set(at(2));
    const last = await ledger.charge({
      memberId: payer.id,
      eventId: cancelled.id,
      amountSek: 85,
      reason: "adhoc",
      idempotencyKey: "fifo-last",
    });
    clock.set(at(3));
    await ledger.recordPayment({
      memberId: payer.id,
      amountSek: 100,
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "fifo-payment",
    });
    clock.set(at(4));
    await ledger.adjust({
      memberId: payer.id,
      amountSek: -75,
      reason: "waiver",
      note: "Waive fees",
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "fifo-waiver",
    });

    const response = await send("POST", `/events/${cancelled.id}/cancel`, admin.clerkUserId, {
      body: { reason: "Court unavailable" },
    });
    expect(response.status).toBe(200);
    expect(await ledger.balance(payer.id)).toBe(10);
    const rows = await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.kind, "reversal"));
    expect(rows.map((row) => row.reversesEntryId)).toEqual([first.entryId]);
    const [review] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "ledger.reversal_review_needed"));
    expect(review?.entityId).toBe(last.entryId);
  });

  it("quotes the booking and individual guest reversals and refuses a stale quote", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await seedSeriesAndEvent(admin.id, { adhocFee: 85 });
    const base = `/events/${ev.id}/rsvp`;
    await send("PUT", base, player.clerkUserId, { body: { guests: ["Ravi"] } });
    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
    clock.set(at(25));
    await t.db.update(event).set({ materialChangeAt: clock.now() }).where(eq(event.id, ev.id));
    const [guestSeat] = await t.db.select().from(guest).where(eq(guest.eventId, ev.id));
    if (!guestSeat) throw new Error("Missing guest");
    const state = await send("GET", base + "/postclose", player.clerkUserId);
    expect(await state.json()).toMatchObject({
      freeCancelReversal: { bookingSek: 170, guestSek: { [guestSeat.id]: 85 } },
    });

    const ledger = createLedgerService({ db: t.db, clock });
    await ledger.adjust({
      memberId: player.id,
      amountSek: -10,
      reason: "waiver",
      note: "Partial waiver",
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "after-free-quote",
    });
    const cancel = await send("POST", base + "/late-cancel", player.clerkUserId, {
      body: { action: "late_cancel", expectedFreeCancel: true, expectedReversalSek: 170 },
    });
    expect(cancel.status).toBe(409);
    expect(await cancel.json()).toMatchObject({
      error: "stale_action",
      reason: "reversal_changed",
    });
    const [seat] = await t.db.select().from(rsvp).where(eq(rsvp.eventId, ev.id));
    expect(seat?.status).toBe("confirmed");
    expect(await ledger.balance(player.id)).toBe(160);
  });

  it.each([true, false])(
    "corrects a late cancellation with recorded charge attribution: %s",
    async (attributed) => {
      const admin = await makeMember(t.db, { role: "admin" });
      const player = await makeMember(t.db);
      const ev = await seedSeriesAndEvent(admin.id, { adhocFee: 85 });
      await send("PUT", `/events/${ev.id}/rsvp`, player.clerkUserId, { body: { guests: [] } });
      clock.set(at(24));
      expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
      clock.set(at(26));
      const cancelled = await send(
        "POST",
        `/events/${ev.id}/rsvp/late-cancel`,
        player.clerkUserId,
        {
          body: { action: "late_cancel" },
        },
      );
      expect(cancelled.status).toBe(200);
      if (!attributed)
        await t.db.delete(auditLog).where(eq(auditLog.action, "event.late_cancellation_charge"));
      clock.set(at(51));
      const path = `/events/${ev.id}/roster/remove`;
      const body = { memberId: player.id, reason: "admin_correction" };
      const quote = await send("POST", path + "/preview", admin.clerkUserId, { body });
      expect(quote.status).toBe(200);
      const { preview } = await quote.json<{ preview: { expected: unknown } }>();
      expect(preview).toMatchObject({
        reversedSek: attributed ? 85 : 0,
        reviewNeededCount: attributed ? 0 : 1,
      });
      const corrected = await send("POST", path, admin.clerkUserId, {
        body: {
          ...body,
          expected: preview.expected,
          note: "Received the cancellation request on time",
        },
      });
      expect(corrected.status).toBe(200);
      const [seat] = await t.db.select().from(rsvp).where(eq(rsvp.eventId, ev.id));
      expect(seat).toMatchObject({
        status: "cancelled",
        firstLateCancelledAt: null,
        cancelledAt: at(26),
      });
      const ledger = createLedgerService({ db: t.db, clock });
      expect(await ledger.balance(player.id)).toBe(attributed ? 0 : 85);
      const reviews = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "ledger.reversal_review_needed"));
      expect(reviews).toHaveLength(attributed ? 0 : 1);
    },
  );

  it("corrects a linked late guest without cancelling the host or changing capacity", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await seedSeriesAndEvent(admin.id, { adhocFee: 85 });
    const path = `/events/${ev.id}`;
    await send("PUT", path + "/rsvp", player.clerkUserId, { body: { guests: ["Ravi"] } });
    clock.set(at(24));
    expect(await closeEvent(t.db, clock, ev.id)).toBe(true);
    const [guestSeat] = await t.db.select().from(guest).where(eq(guest.eventId, ev.id));
    if (!guestSeat) throw new Error("Missing guest");
    clock.set(at(26));
    const cancelled = await send("POST", path + "/rsvp/late-cancel", player.clerkUserId, {
      body: { action: "late_cancel", guestId: guestSeat.id },
    });
    expect(cancelled.status).toBe(200);
    const adminRoster = await send("GET", path + "/attendees", admin.clerkUserId);
    expect(await adminRoster.json()).toMatchObject({
      declined: [{ guestId: guestSeat.id, status: "late_cancelled" }],
    });
    const memberRoster = await send("GET", path + "/attendees", player.clerkUserId);
    expect(await memberRoster.json()).toMatchObject({ declined: [] });
    const body = { memberId: player.id, guestId: guestSeat.id, reason: "admin_correction" };
    const quote = await send("POST", path + "/roster/remove/preview", admin.clerkUserId, { body });
    expect(quote.status).toBe(200);
    const { preview } = await quote.json<{ preview: { expected: unknown } }>();
    expect(preview).toMatchObject({
      reversedSek: 85,
      capacityAfter: ev.capacity,
      canRestoreCapacity: false,
    });
    const corrected = await send("POST", path + "/roster/remove", admin.clerkUserId, {
      body: { ...body, expected: preview.expected, note: "Documented timely guest cancellation" },
    });
    expect(corrected.status).toBe(200);
    expect(await corrected.json()).toMatchObject({
      rsvp: { status: "confirmed" },
      guest: { id: guestSeat.id, status: "cancelled" },
      capacityAfter: ev.capacity,
    });
    expect(await createLedgerService({ db: t.db, clock }).balance(player.id)).toBe(85);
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

  it("Draft-term edit after rsvpCloseAt does not close the draft event on either details or occurrence routes", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    await t.db.insert(term).values({
      id: "term_draft",
      name: "Autumn Draft",
      startsOn: "2027-08-01",
      endsOn: "2027-12-01",
      status: "draft",
    });
    await t.db.insert(series).values({
      id: "ser_draft",
      termId: "term_draft",
      name: "Draft Thu",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      location: "Hall A",
      capacity: 8,
      passPrice: 1000,
      adhocFee: 100,
      maxGuestsDefault: 1,
      rsvpCloseOffsetMin: 1440,
      shareSlug: "ser-draft",
      passCap: 8,
    });
    const draftEv = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_draft",
        kind: "series",
        createdBy: admin.id,
        title: "Draft Night",
        format: "Mixed Doubles",
        startsAt: at(48),
        endsAt: at(50),
        rsvpCloseAt: at(24),
        location: "Hall A",
        capacity: 8,
        adhocFee: 100,
        maxGuestsPerMember: 1,
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );

    clock.set(at(25));
    const detailRes = await send("PATCH", `/events/${draftEv.id}/details`, admin.clerkUserId, {
      body: { location: "Hall B" },
    });
    expect(detailRes.status).toBe(200);
    const [afterDetail] = await t.db.select().from(event).where(eq(event.id, draftEv.id));
    expect(afterDetail).toMatchObject({ status: "scheduled", closedProcessedAt: null });

    const occRes = await send(
      "PATCH",
      `/series/ser_draft/occurrences/${draftEv.id}`,
      admin.clerkUserId,
      { body: { location: "Hall C" } },
    );
    expect(occRes.status).toBe(409);
    expect(await occRes.json()).toEqual({ error: "event_closed" });
    const [afterOcc] = await t.db.select().from(event).where(eq(event.id, draftEv.id));
    expect(afterOcc).toMatchObject({ status: "scheduled", closedProcessedAt: null });
  });

  it("Mixed unwaived (Alice) and partially waived (Bob) charges on cancelEvent notify each accurately and audit reviewNeededCount; partial waiver on free-window lateCancelRsvp and organizerRemoveMember flag review", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const alice = await makeMember(t.db, { displayName: "Alice" });
    const bob = await makeMember(t.db, { displayName: "Bob" });
    const ev = await seedSeriesAndEvent(admin.id, { adhocFee: 85 });

    await send("PUT", `/events/${ev.id}/rsvp`, alice.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev.id}/rsvp`, bob.clerkUserId, { body: { guests: [] } });
    clock.set(at(24));
    await closeEvent(t.db, clock, ev.id);

    const ledger = createLedgerService({ db: t.db, clock });
    await ledger.adjust({
      memberId: bob.id,
      amountSek: -30,
      reason: "waiver",
      note: "Bob partial waiver",
      actor: { ...admin, seriesIds: [] },
      idempotencyKey: "bob-waive-30",
    });

    clock.set(at(25));
    expect((await send("POST", `/events/${ev.id}/cancel`, admin.clerkUserId)).status).toBe(200);

    expect(await ledger.balance(alice.id)).toBe(0);
    expect(await ledger.balance(bob.id)).toBe(55);

    const [aliceNote] = await t.db
      .select()
      .from(notification)
      .where(and(eq(notification.memberId, alice.id), eq(notification.title, "Event cancelled")));
    const [bobNote] = await t.db
      .select()
      .from(notification)
      .where(and(eq(notification.memberId, bob.id), eq(notification.title, "Event cancelled")));
    expect(aliceNote?.body).toBe(
      "Thursday Mixed has been cancelled. Any charges have been reversed.",
    );
    expect(bobNote?.body).toBe(
      "Thursday Mixed has been cancelled. Your partially waived charge is queued for admin review.",
    );

    const [cancelAudit] = await t.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "event.cancel"), eq(auditLog.entityId, ev.id)));
    expect(JSON.parse(cancelAudit!.after ?? "{}")).toMatchObject({
      status: "cancelled",
      reversedCount: 1,
      reviewNeededCount: 1,
    });

    // Partial waiver on free-window lateCancelRsvp and organizerRemoveMember.
    clock.set(NOW);
    const carol = await makeMember(t.db, { displayName: "Carol" });
    const dave = await makeMember(t.db, { displayName: "Dave" });
    const ev2 = await seedSeriesAndEvent(admin.id, {
      adhocFee: 85,
      startsAt: at(72),
      endsAt: at(74),
    });
    await send("PUT", `/events/${ev2.id}/rsvp`, carol.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev2.id}/rsvp`, dave.clerkUserId, { body: { guests: [] } });
    clock.set(at(24));
    await closeEvent(t.db, clock, ev2.id);

    for (const [m, key] of [
      [carol, "carol-w"],
      [dave, "dave-w"],
    ] as const) {
      await ledger.adjust({
        memberId: m.id,
        amountSek: -20,
        reason: "waiver",
        note: "Partial waiver",
        actor: { ...admin, seriesIds: [] },
        idempotencyKey: key,
      });
    }

    clock.set(at(25));
    await send("PATCH", `/events/${ev2.id}/details`, admin.clerkUserId, {
      body: { location: "Hall Y" },
    });
    clock.set(at(26));
    expect(
      (
        await send("POST", `/events/${ev2.id}/rsvp/late-cancel`, carol.clerkUserId, {
          body: { action: "late_cancel" },
        })
      ).status,
    ).toBe(200);
    const prevDave = await send(
      "POST",
      `/events/${ev2.id}/roster/remove/preview`,
      admin.clerkUserId,
      {
        body: { memberId: dave.id, reason: "player_cancelled" },
      },
    );
    expect(prevDave.status).toBe(200);
    const daveExpected = (await prevDave.json<{ preview: { expected: unknown } }>()).preview
      .expected;
    expect(
      (
        await send("POST", `/events/${ev2.id}/roster/remove`, admin.clerkUserId, {
          body: { memberId: dave.id, reason: "player_cancelled", expected: daveExpected },
        })
      ).status,
    ).toBe(200);

    expect(await ledger.balance(carol.id)).toBe(65);
    expect(await ledger.balance(dave.id)).toBe(65);
    const reviews = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "ledger.reversal_review_needed"));
    const flaggedMembers = reviews.map(
      (a) => (JSON.parse(a.after ?? "{}") as { memberId: string }).memberId,
    );
    expect(flaggedMembers).toContain(carol.id);
    expect(flaggedMembers).toContain(dave.id);
  });
});
