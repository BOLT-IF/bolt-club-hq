import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { auditLog, event, guest, ledgerEntry, rsvp } from "../../../db/schema";
import { FixedClock } from "../core/clock";
import {
  createTestDatabase,
  type TestDatabase,
  waitForBlockedTransaction,
} from "../test-support/database";
import {
  makeLedgerEntry,
  makeMember,
  paidInstantOneoff,
  paidTieredSeries,
  protectedLegacyEvent,
  splitCostOneoff,
} from "../test-support/factories";
import {
  activateBookingPolicyV2,
  defaultBookingPolicyForNewEvent,
  inventoryPaidEvents,
  isPaidClubEvent,
  resolveEventBookingPolicy,
} from "./policy";

const NOW = "2027-03-10T12:00:00Z";

describe("booking policy & rollout (S14.0 / A01)", () => {
  let t: TestDatabase;
  let clock: FixedClock;

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
  });

  afterEach(async () => {
    await t.close();
  });

  it("resolves paid club policy deterministically from stored column, never dates or RSVP counts", () => {
    expect(isPaidClubEvent({ kind: "series", adhocFee: 85 })).toBe(true);
    expect(isPaidClubEvent({ kind: "admin_oneoff", adhocFee: 120 })).toBe(true);
    expect(isPaidClubEvent({ kind: "series", adhocFee: 0 })).toBe(false);
    expect(isPaidClubEvent({ kind: "member_oneoff", adhocFee: 85 })).toBe(false);

    expect(resolveEventBookingPolicy({ kind: "series", adhocFee: 85, bookingPolicy: "v2" })).toBe(
      "v2",
    );
    expect(
      resolveEventBookingPolicy({ kind: "series", adhocFee: 85, bookingPolicy: "legacy" }),
    ).toBe("legacy");
    expect(resolveEventBookingPolicy({ kind: "series", adhocFee: 0, bookingPolicy: "v2" })).toBe(
      "legacy",
    );
    expect(
      resolveEventBookingPolicy({ kind: "member_oneoff", adhocFee: 85, bookingPolicy: "v2" }),
    ).toBe("legacy");

    expect(
      defaultBookingPolicyForNewEvent(
        { kind: "admin_oneoff", adhocFee: 85 },
        { bookingV2Enabled: true },
      ),
    ).toBe("v2");
    expect(
      defaultBookingPolicyForNewEvent(
        { kind: "admin_oneoff", adhocFee: 85 },
        { bookingV2Enabled: false },
      ),
    ).toBe("legacy");
    expect(
      defaultBookingPolicyForNewEvent(
        { kind: "member_oneoff", adhocFee: 85 },
        { bookingV2Enabled: true },
      ),
    ).toBe("legacy");
    expect(
      defaultBookingPolicyForNewEvent({ kind: "series", adhocFee: 0 }, { bookingV2Enabled: true }),
    ).toBe("legacy");
  });

  it("protects a paid scheduled event that has already started", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const startsAt = new Date(clock.now().getTime() - 3_600_000);
    const overdue = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      bookingPolicy: "legacy",
      status: "scheduled",
      startsAt,
      rsvpCloseAt: startsAt,
    });

    const inv = await inventoryPaidEvents(t.db, clock);
    expect(inv.protected.map((row) => row.id)).toEqual([overdue.id]);
    expect(await activateBookingPolicyV2(t.db, clock, { actorId: admin.id })).toEqual({
      protectedIds: [overdue.id],
      promotedIds: [],
    });
  });

  it("clean deployment promotes eligible paid events (including empty future closed one-offs) and skips already-v2 events", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const tiered = await paidTieredSeries(t.db, { createdBy: admin.id, bookingPolicy: "legacy" });
    const emptyClosedFuture = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      bookingPolicy: "legacy",
    });
    expect(emptyClosedFuture.status).toBe("closed");
    const split = await splitCostOneoff(t.db, { createdBy: admin.id, bookingPolicy: "legacy" });
    const alreadyV2 = await paidInstantOneoff(t.db, { createdBy: admin.id, bookingPolicy: "v2" });
    const free = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      adhocFee: 0,
      bookingPolicy: "legacy",
    });
    const memberOneoff = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      kind: "member_oneoff",
      adhocFee: 85,
      bookingPolicy: "legacy",
    });
    const cancelled = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      status: "cancelled",
      bookingPolicy: "legacy",
    });
    const completed = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      status: "completed",
      bookingPolicy: "legacy",
    });

    const inv = await inventoryPaidEvents(t.db, clock);
    expect(inv.protected).toEqual([]);
    expect(inv.eligibleForV2.map((e) => e.id).sort()).toEqual(
      [tiered.event.id, emptyClosedFuture.id, split.id].sort(),
    );
    expect(inv.eligibleForV2.map((e) => e.id)).not.toContain(alreadyV2.id);

    const res = await activateBookingPolicyV2(t.db, clock, { actorId: admin.id });
    expect(res.protectedIds).toEqual([]);
    expect(res.promotedIds.sort()).toEqual(
      [tiered.event.id, emptyClosedFuture.id, split.id].sort(),
    );

    const rows = await t.db
      .select({ id: event.id, bookingPolicy: event.bookingPolicy })
      .from(event);
    const byId = new Map(rows.map((r) => [r.id, r.bookingPolicy]));
    expect(byId.get(tiered.event.id)).toBe("v2");
    expect(byId.get(emptyClosedFuture.id)).toBe("v2");
    expect(byId.get(split.id)).toBe("v2");
    expect(byId.get(alreadyV2.id)).toBe("v2");
    expect(byId.get(free.id)).toBe("legacy");
    expect(byId.get(memberOneoff.id)).toBe("legacy");
    expect(byId.get(cancelled.id)).toBe("legacy");
    expect(byId.get(completed.id)).toBe("legacy");

    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "booking_policy.activate_v2"));
    expect(audits).toHaveLength(1);

    // Re-running with nothing left to promote writes no extra audit row.
    const rerun = await activateBookingPolicyV2(t.db, clock, { actorId: admin.id });
    expect(rerun).toEqual({ promotedIds: [], protectedIds: [] });
    const auditsAfter = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "booking_policy.activate_v2"));
    expect(auditsAfter).toHaveLength(1);
  });

  it("protects booked, waitlisted, guest, started-closed, and ledger-obligation events even after all RSVPs are cancelled", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const p1 = await makeMember(t.db);
    const p2 = await makeMember(t.db);

    const withRsvp = await protectedLegacyEvent(t.db, { createdBy: admin.id, memberId: p1.id });
    // Cancel every RSVP on the event: protection MUST stick because historical rows remain.
    await t.db
      .update(rsvp)
      .set({ status: "cancelled", cancelledAt: new Date(NOW) })
      .where(eq(rsvp.eventId, withRsvp.event.id));

    const withWaitlist = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      bookingPolicy: "legacy",
    });
    await t.db.insert(rsvp).values({
      id: "rsv_wait_prot",
      eventId: withWaitlist.id,
      memberId: p2.id,
      status: "waitlisted",
      tier: 2,
      requestedAt: new Date(NOW),
    });

    const withGuest = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      bookingPolicy: "legacy",
    });
    await t.db.insert(rsvp).values({
      id: "rsv_guest_host",
      eventId: withGuest.id,
      memberId: p1.id,
      status: "late_cancelled",
      tier: 2,
      requestedAt: new Date(NOW),
    });
    await t.db.insert(guest).values({
      id: "gst_prot",
      rsvpId: "rsv_guest_host",
      eventId: withGuest.id,
      hostMemberId: p1.id,
      name: "Guest A",
      status: "late_cancelled",
      tier: 3,
      requestedAt: new Date(NOW),
    });

    const closedStarted = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      status: "closed",
      startsAt: new Date(NOW),
      endsAt: new Date("2027-03-10T13:30:00Z"),
      bookingPolicy: "legacy",
    });

    const withLedgerOnly = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      bookingPolicy: "legacy",
    });
    await makeLedgerEntry(t.db, p1.id, {
      amountSek: 85,
      reason: "adhoc",
      eventId: withLedgerOnly.id,
    });

    const fresh = await paidInstantOneoff(t.db, { createdBy: admin.id, bookingPolicy: "legacy" });

    const result = await activateBookingPolicyV2(t.db, clock, { actorId: admin.id });
    expect(result.promotedIds).toEqual([fresh.id]);
    expect(result.protectedIds.sort()).toEqual(
      [
        withRsvp.event.id,
        withWaitlist.id,
        withGuest.id,
        closedStarted.id,
        withLedgerOnly.id,
      ].sort(),
    );

    const rows = await t.db
      .select({ id: event.id, bookingPolicy: event.bookingPolicy })
      .from(event);
    const byId = new Map(rows.map((r) => [r.id, r.bookingPolicy]));
    for (const id of result.protectedIds) expect(byId.get(id)).toBe("legacy");
    expect(byId.get(fresh.id)).toBe("v2");
  });

  it("rescheduling a protected event across activation preserves legacy without auditing a no-op", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const prot = await protectedLegacyEvent(t.db, { createdBy: admin.id, memberId: player.id });

    await activateBookingPolicyV2(t.db, clock, { actorId: admin.id });
    await t.db
      .update(event)
      .set({
        startsAt: new Date("2027-06-15T18:00:00Z"),
        endsAt: new Date("2027-06-15T19:30:00Z"),
        rsvpCloseAt: new Date("2027-06-14T18:00:00Z"),
      })
      .where(eq(event.id, prot.event.id));

    const [updated] = await t.db.select().from(event).where(eq(event.id, prot.event.id));
    expect(updated?.bookingPolicy).toBe("legacy");
    expect(updated && resolveEventBookingPolicy(updated)).toBe("legacy");

    const rerun = await activateBookingPolicyV2(t.db, clock, { actorId: admin.id });
    expect(rerun.promotedIds).toEqual([]);
    expect(rerun.protectedIds).toEqual([prot.event.id]);

    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "booking_policy.activate_v2"));
    expect(audits).toHaveLength(0);
  });

  it("serializes concurrent booking during activateBookingPolicyV2 via FOR UPDATE fence", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const target = await paidInstantOneoff(t.db, { createdBy: admin.id, bookingPolicy: "legacy" });

    let pending!: ReturnType<typeof activateBookingPolicyV2>;
    await t.db.transaction(async (tx) => {
      await tx.select().from(event).where(eq(event.id, target.id)).for("update");
      await tx.insert(rsvp).values({
        id: "rsv_race_activate",
        eventId: target.id,
        memberId: player.id,
        status: "confirmed",
        tier: 2,
        requestedAt: new Date(NOW),
      });
      pending = activateBookingPolicyV2(t.db, clock, { actorId: admin.id });
      await waitForBlockedTransaction(tx);
    });

    const activation = await pending;
    expect(activation.promotedIds).toEqual([]);
    expect(activation.protectedIds).toEqual([target.id]);

    const [saved] = await t.db.select().from(event).where(eq(event.id, target.id));
    expect(saved?.bookingPolicy).toBe("legacy");
  });

  it("rollback safety: disabling FLAG_BOOKING_V2 keeps new events legacy while existing v2 events and ledger stay intact", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const liveV2 = await paidInstantOneoff(t.db, { createdBy: admin.id, bookingPolicy: "v2" });
    const charge = await makeLedgerEntry(t.db, player.id, {
      amountSek: 85,
      reason: "adhoc",
      eventId: liveV2.id,
    });

    const afterRollbackPolicy = defaultBookingPolicyForNewEvent(
      { kind: "admin_oneoff", adhocFee: 85 },
      { bookingV2Enabled: false },
    );
    const newAfterRollback = await paidInstantOneoff(t.db, {
      createdBy: admin.id,
      bookingPolicy: afterRollbackPolicy,
    });

    expect(newAfterRollback.bookingPolicy).toBe("legacy");
    const [existing] = await t.db.select().from(event).where(eq(event.id, liveV2.id));
    expect(existing?.bookingPolicy).toBe("v2");
    const [savedCharge] = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.id, charge.id));
    expect(savedCharge?.amountSek).toBe(85);
  });
});
