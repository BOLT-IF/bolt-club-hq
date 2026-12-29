import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { event, guest, pass, rsvp, series, term } from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { createLedgerService } from "../ledger/service";
import { requestIdMiddleware } from "../ops/logging";
import { closeEvent } from "../rsvp/close";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import type { AppEnv } from "../types";
import attendanceRoutes from "./routes";

const STARTS_AT = new Date("2027-04-01T18:00:00Z");
const ENDS_AT = new Date("2027-04-01T19:30:00Z");
const RSVP_CLOSE_AT = new Date("2027-04-01T12:00:00Z");
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

describe("member attendance & why history (S8.2)", () => {
  let t: TestDatabase;
  let clock: FixedClock;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/api/v1", attendanceRoutes);

  const getHistory = (clerkUserId: string, query = "") =>
    app().request(
      `/api/v1/me/attendance${query}`,
      { method: "GET", headers: { [TEST_IDENTITY_HEADER]: clerkUserId } },
      testEnv,
    );

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(new Date("2027-04-02T12:00:00Z"));
    configureRequestDeps({
      db: () => Promise.resolve(t.db),
      clock,
    });
  });

  afterEach(async () => {
    configureRequestDeps({});
    await t.close();
  });

  it("allows exited (inactive) members to view their own history, and blocks cross-member queries", async () => {
    const exited = await makeMember(t.db, {
      id: "mem_exited",
      status: "inactive",
      displayName: "Exited Member",
    });
    const other = await makeMember(t.db, {
      id: "mem_other",
      status: "active",
      displayName: "Other Member",
    });
    const admin = await makeMember(t.db, {
      id: "mem_admin",
      role: "admin",
      status: "active",
      displayName: "Admin",
    });
    const pending = await makeMember(t.db, {
      id: "mem_pending",
      status: "pending",
      displayName: "Pending",
    });

    await t.db.insert(event).values({
      id: "evt_1",
      kind: "admin_oneoff",
      createdBy: admin.id,
      title: "Thursday XD",
      format: "Mixed Doubles",
      startsAt: STARTS_AT,
      endsAt: ENDS_AT,
      location: "Hall A",
      capacity: 12,
      adhocFee: 120,
      maxGuestsPerMember: 1,
      rsvpCloseAt: RSVP_CLOSE_AT,
      allocationMode: "tiered",
      status: "closed",
      shareSlug: "thu-xd",
      closedProcessedAt: RSVP_CLOSE_AT,
    });

    await t.db.insert(rsvp).values([
      {
        id: "rsvp_exited",
        eventId: "evt_1",
        memberId: exited.id,
        status: "confirmed",
        tier: 2,
        requestedAt: new Date("2027-03-30T10:00:00Z"),
        confirmedAt: RSVP_CLOSE_AT,
        attendance: "attended",
      },
      {
        id: "rsvp_other",
        eventId: "evt_1",
        memberId: other.id,
        status: "confirmed",
        tier: 2,
        requestedAt: new Date("2027-03-30T10:05:00Z"),
        confirmedAt: RSVP_CLOSE_AT,
        attendance: "no_show",
      },
    ]);

    const res = await getHistory(exited.clerkUserId);
    expect(res.status).toBe(200);
    const body = await res.json<{ items: Array<{ eventId: string; rsvp: { id: string } }> }>();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.eventId).toBe("evt_1");
    expect(body.items[0]?.rsvp.id).toBe("rsvp_exited");

    // Own data only — even an admin cannot query another member's history.
    const crossByMember = await getHistory(exited.clerkUserId, `?memberId=${other.id}`);
    expect(crossByMember.status).toBe(403);

    const crossByAdmin = await getHistory(admin.clerkUserId, `?memberId=${exited.id}`);
    expect(crossByAdmin.status).toBe(403);

    // Pending member is rejected.
    const pendingRes = await getHistory(pending.clerkUserId);
    expect(pendingRes.status).toBe(403);
  });

  it("links every event-tied ledger row to its attendance & why history in both directions", async () => {
    const admin = await makeMember(t.db, {
      id: "mem_admin",
      role: "admin",
      displayName: "Admin",
    });
    const m = await makeMember(t.db, {
      id: "mem_1",
      displayName: "Alex",
    });

    await t.db.insert(term).values({
      id: "trm_1",
      name: "Spring 2027",
      startsOn: "2027-01-01",
      endsOn: "2027-06-30",
      status: "active",
    });
    await t.db.insert(series).values({
      id: "ser_1",
      termId: "trm_1",
      name: "Thursday XD",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "18:00",
      durationMin: 90,
      location: "Hall A",
      capacity: 12,
      passPrice: 1200,
      adhocFee: 120,
      maxGuestsDefault: 1,
      shareSlug: "thu-xd",
      passCap: 10,
    });
    await t.db.insert(pass).values({
      id: "pass_1",
      memberId: m.id,
      seriesId: "ser_1",
      priceCharged: 1200,
      eventsCovered: 12,
      status: "active",
    });

    // Event 1: prepaid series event with a guest (member is tier 1 no_show, guest is charged 120 kr)
    await t.db.insert(event).values({
      id: "evt_prepaid",
      seriesId: "ser_1",
      kind: "series",
      createdBy: admin.id,
      title: "Thu XD #1",
      format: "Mixed Doubles",
      startsAt: STARTS_AT,
      endsAt: ENDS_AT,
      location: "Hall A",
      capacity: 12,
      adhocFee: 120,
      maxGuestsPerMember: 1,
      rsvpCloseAt: RSVP_CLOSE_AT,
      allocationMode: "tiered",
      status: "scheduled",
      shareSlug: "thu-xd-1",
    });
    await t.db.insert(rsvp).values({
      id: "rsvp_1",
      eventId: "evt_prepaid",
      memberId: m.id,
      status: "confirmed",
      tier: 1,
      requestedAt: new Date("2027-03-30T10:00:00Z"),
      confirmedAt: new Date("2027-03-30T10:00:00Z"),
      attendance: "no_show",
    });
    await t.db.insert(guest).values({
      id: "gst_1",
      rsvpId: "rsvp_1",
      eventId: "evt_prepaid",
      hostMemberId: m.id,
      name: "Sam Guest",
      status: "requested",
      tier: 3,
      requestedAt: new Date("2027-03-30T10:01:00Z"),
    });

    await closeEvent(t.db, new FixedClock(new Date("2027-04-01T12:05:00Z")), "evt_prepaid");

    // Event 2: late-cancelled and refilled (charge + reversal -> net 0 kr)
    await t.db.insert(event).values({
      id: "evt_refilled",
      kind: "admin_oneoff",
      createdBy: admin.id,
      title: "Friday Open",
      format: "Open",
      startsAt: new Date("2027-04-02T18:00:00Z"),
      endsAt: new Date("2027-04-02T19:30:00Z"),
      location: "Hall B",
      capacity: 8,
      adhocFee: 100,
      maxGuestsPerMember: 0,
      rsvpCloseAt: new Date("2027-04-02T12:00:00Z"),
      allocationMode: "tiered",
      status: "closed",
      shareSlug: "fri-open",
      closedProcessedAt: new Date("2027-04-02T12:00:00Z"),
    });
    await t.db.insert(rsvp).values({
      id: "rsvp_2",
      eventId: "evt_refilled",
      memberId: m.id,
      status: "late_cancelled",
      tier: 2,
      requestedAt: new Date("2027-04-01T10:00:00Z"),
      confirmedAt: new Date("2027-04-02T12:00:00Z"),
      cancelledAt: new Date("2027-04-02T13:00:00Z"),
      refilled: true,
    });
    const ledger = createLedgerService({ db: t.db, clock });
    const charge = await ledger.charge({
      memberId: m.id,
      amountSek: 100,
      reason: "adhoc",
      eventId: "evt_refilled",
      idempotencyKey: "close:evt_refilled:mem_1",
    });
    await ledger.reverse({
      entryId: charge.entryId,
      idempotencyKey: `refill:${charge.entryId}`,
      note: "Spot refilled",
    });

    const res = await getHistory(m.clerkUserId);
    expect(res.status).toBe(200);
    const body = await res.json<{
      items: Array<{
        eventId: string;
        title: string;
        shareSlug: string;
        netChargedSek: number;
        why: string;
        rsvp: { status: string; attendance: string; effectiveAttendance: string | null } | null;
        guests: Array<{ id: string; name: string; status: string }>;
        ledgerEntries: Array<{ id: string; amountSek: number; guestId: string | null }>;
      }>;
    }>();

    // Newest event first
    expect(body.items.map((i) => i.eventId)).toEqual(["evt_refilled", "evt_prepaid"]);

    const refilledItem = body.items[0]!;
    expect(refilledItem.netChargedSek).toBe(0);
    expect(refilledItem.why.toLowerCase()).toContain("refill");
    expect(refilledItem.ledgerEntries).toHaveLength(2);
    expect(refilledItem.ledgerEntries.map((e) => e.amountSek)).toEqual([100, -100]);

    const prepaidItem = body.items[1]!;
    expect(prepaidItem.netChargedSek).toBe(120);
    expect(prepaidItem.rsvp?.attendance).toBe("no_show");
    expect(prepaidItem.rsvp?.effectiveAttendance).toBe("no_show");
    expect(prepaidItem.why.toLowerCase()).toContain("pass");
    expect(prepaidItem.guests).toHaveLength(1);
    expect(prepaidItem.guests[0]?.name).toBe("Sam Guest");
    expect(prepaidItem.ledgerEntries).toHaveLength(1);
    expect(prepaidItem.ledgerEntries[0]?.guestId).toBe("gst_1");
    expect(prepaidItem.ledgerEntries[0]?.amountSek).toBe(120);
  });

  it("explains v2 late cancellation and return coexistence without refill wording and excludes future confirmations from effectiveAttendance", async () => {
    const admin = await makeMember(t.db, {
      id: "mem_admin_v2",
      role: "admin",
      displayName: "Admin",
    });
    const m = await makeMember(t.db, { id: "mem_v2", displayName: "Erik" });
    const ledger = createLedgerService({ db: t.db, clock });

    // 1. Past v2 event: late cancelled, 85 kr charge stands (no refill wording).
    await t.db.insert(event).values({
      id: "evt_v2_lc",
      kind: "admin_oneoff",
      createdBy: admin.id,
      title: "Tuesday Singles",
      format: "Singles",
      startsAt: new Date("2027-04-01T18:00:00Z"),
      endsAt: new Date("2027-04-01T19:30:00Z"),
      location: "Hall A",
      capacity: 8,
      adhocFee: 85,
      maxGuestsPerMember: 0,
      rsvpCloseAt: new Date("2027-04-01T12:00:00Z"),
      allocationMode: "tiered",
      bookingPolicy: "v2",
      status: "closed",
      shareSlug: "tue-singles",
      closedProcessedAt: new Date("2027-04-01T12:00:00Z"),
    });
    await t.db.insert(rsvp).values({
      id: "rsvp_v2_lc",
      eventId: "evt_v2_lc",
      memberId: m.id,
      status: "late_cancelled",
      tier: 2,
      requestedAt: new Date("2027-03-31T10:00:00Z"),
      confirmedAt: new Date("2027-04-01T12:00:00Z"),
      cancelledAt: new Date("2027-04-01T14:00:00Z"),
      firstLateCancelledAt: new Date("2027-04-01T14:00:00Z"),
      refilled: false,
    });
    await ledger.charge({
      memberId: m.id,
      amountSek: 85,
      reason: "adhoc",
      eventId: "evt_v2_lc",
      idempotencyKey: "close:evt_v2_lc:mem_v2",
    });

    // 2. Past v2 event: returned after late cancellation (firstLateCancelledAt set + confirmed + attended).
    await t.db.insert(event).values({
      id: "evt_v2_ret",
      kind: "admin_oneoff",
      createdBy: admin.id,
      title: "Wednesday Doubles",
      format: "Mixed Doubles",
      startsAt: new Date("2027-04-02T09:00:00Z"),
      endsAt: new Date("2027-04-02T10:30:00Z"),
      location: "Hall B",
      capacity: 8,
      adhocFee: 85,
      maxGuestsPerMember: 0,
      rsvpCloseAt: new Date("2027-04-01T20:00:00Z"),
      allocationMode: "tiered",
      bookingPolicy: "v2",
      status: "closed",
      shareSlug: "wed-doubles",
      closedProcessedAt: new Date("2027-04-01T20:00:00Z"),
    });
    await t.db.insert(rsvp).values({
      id: "rsvp_v2_ret",
      eventId: "evt_v2_ret",
      memberId: m.id,
      status: "confirmed",
      tier: 2,
      requestedAt: new Date("2027-04-01T18:00:00Z"),
      confirmedAt: new Date("2027-04-02T08:00:00Z"),
      firstLateCancelledAt: new Date("2027-04-01T21:00:00Z"),
      attendance: "attended",
      activeChargeReused: true,
    });
    await ledger.charge({
      memberId: m.id,
      amountSek: 85,
      reason: "adhoc",
      eventId: "evt_v2_ret",
      idempotencyKey: "close:evt_v2_ret:mem_v2",
    });

    // 3. Future v2 event: confirmed but starts after clock.now() (2027-04-02T12:00:00Z).
    await t.db.insert(event).values({
      id: "evt_v2_future",
      kind: "admin_oneoff",
      createdBy: admin.id,
      title: "Next Week Open",
      format: "Open",
      startsAt: new Date("2027-04-09T18:00:00Z"),
      endsAt: new Date("2027-04-09T19:30:00Z"),
      location: "Hall C",
      capacity: 8,
      adhocFee: 85,
      maxGuestsPerMember: 0,
      rsvpCloseAt: new Date("2027-04-09T12:00:00Z"),
      allocationMode: "tiered",
      bookingPolicy: "v2",
      status: "closed",
      shareSlug: "next-week-open",
      closedProcessedAt: new Date("2027-04-09T12:00:00Z"),
    });
    await t.db.insert(rsvp).values({
      id: "rsvp_v2_future",
      eventId: "evt_v2_future",
      memberId: m.id,
      status: "confirmed",
      tier: 2,
      requestedAt: new Date("2027-04-02T08:00:00Z"),
      confirmedAt: new Date("2027-04-02T09:00:00Z"),
      attendance: "unknown",
    });

    const res = await getHistory(m.clerkUserId);
    expect(res.status).toBe(200);
    const body = await res.json<{
      items: Array<{
        eventId: string;
        bookingPolicy: string;
        isUpcoming: boolean;
        netChargedSek: number;
        why: string;
        rsvp: {
          status: string;
          firstLateCancelledAt: string | null;
          effectiveAttendance: string | null;
        } | null;
      }>;
    }>();

    const byId = new Map(body.items.map((i) => [i.eventId, i]));

    const lc = byId.get("evt_v2_lc")!;
    expect(lc.bookingPolicy).toBe("v2");
    expect(lc.isUpcoming).toBe(false);
    expect(lc.rsvp?.firstLateCancelledAt).toBe("2027-04-01T14:00:00.000Z");
    expect(lc.why).toBe("Late cancelled — 85 kr charge stands.");
    expect(lc.why.toLowerCase()).not.toContain("refill");

    const ret = byId.get("evt_v2_ret")!;
    expect(ret.bookingPolicy).toBe("v2");
    expect(ret.rsvp?.status).toBe("confirmed");
    expect(ret.rsvp?.firstLateCancelledAt).toBe("2027-04-01T21:00:00.000Z");
    expect(ret.rsvp?.effectiveAttendance).toBe("attended");
    expect(ret.why).toBe(
      "Returned after late cancellation — original 85 kr charge applied (no extra fee).",
    );

    const fut = byId.get("evt_v2_future")!;
    expect(fut.isUpcoming).toBe(true);
    expect(fut.rsvp?.effectiveAttendance).toBeNull();
  });

  it("uses member-only net charge in member why text when a guest is also charged, and uses 'share' for total-mode", async () => {
    const admin = await makeMember(t.db, {
      id: "mem_admin_split",
      role: "admin",
      displayName: "Admin",
    });
    const m = await makeMember(t.db, { id: "mem_split", displayName: "Maja" });
    const ledger = createLedgerService({ db: t.db, clock });

    await t.db.insert(event).values({
      id: "evt_v2_guest_split",
      kind: "admin_oneoff",
      createdBy: admin.id,
      title: "Split Doubles",
      format: "Mixed Doubles",
      startsAt: new Date("2027-04-02T09:00:00Z"),
      endsAt: new Date("2027-04-02T10:30:00Z"),
      location: "Hall A",
      capacity: 8,
      adhocFee: 170,
      adhocFeeMode: "total",
      settledShareSek: 85,
      maxGuestsPerMember: 1,
      rsvpCloseAt: new Date("2027-04-01T20:00:00Z"),
      allocationMode: "tiered",
      bookingPolicy: "v2",
      status: "closed",
      shareSlug: "split-doubles",
      closedProcessedAt: new Date("2027-04-01T20:00:00Z"),
    });
    await t.db.insert(rsvp).values({
      id: "rsvp_split",
      eventId: "evt_v2_guest_split",
      memberId: m.id,
      status: "confirmed",
      tier: 2,
      requestedAt: new Date("2027-04-01T10:00:00Z"),
      confirmedAt: new Date("2027-04-01T20:00:00Z"),
      attendance: "attended",
    });
    await t.db.insert(guest).values({
      id: "gst_split",
      rsvpId: "rsvp_split",
      eventId: "evt_v2_guest_split",
      hostMemberId: m.id,
      name: "Leo",
      status: "confirmed",
      tier: 3,
      requestedAt: new Date("2027-04-01T10:01:00Z"),
    });
    await ledger.charge({
      memberId: m.id,
      amountSek: 85,
      reason: "adhoc",
      eventId: "evt_v2_guest_split",
      idempotencyKey: "close:evt_v2_guest_split:mem_split",
    });
    await ledger.charge({
      memberId: m.id,
      amountSek: 85,
      reason: "guest",
      eventId: "evt_v2_guest_split",
      guestId: "gst_split",
      idempotencyKey: "close:evt_v2_guest_split:gst_split",
    });

    const res = await getHistory(m.clerkUserId);
    expect(res.status).toBe(200);
    const body = await res.json<{
      items: Array<{ eventId: string; netChargedSek: number; why: string }>;
    }>();
    const item = body.items.find((i) => i.eventId === "evt_v2_guest_split")!;
    // Total billed to host account is 170 kr, while member's own why explains their 85 kr share.
    expect(item.netChargedSek).toBe(170);
    expect(item.why).toBe("Confirmed spot — 85 kr share.");
  });

  it("Gate C: explainEventWhy reflects non-zero independent guest charges when member cancelled own RSVP", async () => {
    const admin = await makeMember(t.db, { id: "mem_adm_gc", role: "admin" });
    const m = await makeMember(t.db, { id: "mem_gc_payer", displayName: "Payer Pat" });
    const ledger = createLedgerService({ db: t.db, clock });

    await t.db.insert(event).values({
      id: "evt_gc_cancel_plus_guest",
      kind: "admin_oneoff",
      createdBy: admin.id,
      title: "Mixed Doubles Gate C",
      format: "Mixed Doubles",
      startsAt: new Date("2027-04-02T09:00:00Z"),
      endsAt: new Date("2027-04-02T10:30:00Z"),
      location: "Hall A",
      capacity: 8,
      adhocFee: 85,
      adhocFeeMode: "per_person",
      maxGuestsPerMember: 1,
      rsvpCloseAt: new Date("2027-04-01T20:00:00Z"),
      allocationMode: "tiered",
      bookingPolicy: "v2",
      status: "closed",
      shareSlug: "mixed-gc",
      closedProcessedAt: new Date("2027-04-01T20:00:00Z"),
    });
    await t.db.insert(rsvp).values({
      id: "rsvp_gc_cancelled",
      eventId: "evt_gc_cancel_plus_guest",
      memberId: m.id,
      status: "cancelled",
      tier: 2,
      requestedAt: new Date("2027-04-01T10:00:00Z"),
      cancelledAt: new Date("2027-04-01T11:00:00Z"),
    });
    await t.db.insert(guest).values({
      id: "gst_gc_ind",
      rsvpId: null,
      eventId: "evt_gc_cancel_plus_guest",
      hostMemberId: m.id,
      name: "Ravi",
      status: "confirmed",
      tier: 3,
      requestedAt: new Date("2027-04-01T21:00:00Z"),
    });
    await ledger.charge({
      memberId: m.id,
      amountSek: 85,
      reason: "guest",
      eventId: "evt_gc_cancel_plus_guest",
      guestId: "gst_gc_ind",
      idempotencyKey: "org-add-guest:evt_gc_cancel_plus_guest:gst_gc_ind",
    });

    const res = await getHistory(m.clerkUserId);
    expect(res.status).toBe(200);
    const body = await res.json<{
      items: Array<{ eventId: string; netChargedSek: number; why: string }>;
    }>();
    const item = body.items.find((i) => i.eventId === "evt_gc_cancel_plus_guest")!;
    expect(item.netChargedSek).toBe(85);
    expect(item.why).toContain("85 kr");
    expect(item.why.toLowerCase()).not.toContain("no charge");
  });
});
