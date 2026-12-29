import { Hono } from "hono";
import { and, eq, like } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  auditLog,
  bookingAction,
  clubSettings,
  event,
  guest,
  idempotencyRecord,
  ledgerEntry,
  member,
  notification,
  outboundPush,
  rsvp,
  series,
  seriesCaptain,
  seriesInvitedMember,
  term,
} from "../../../db/schema";
import type { AdminReceiptView } from "../../domain/receipts/types";
import attendanceRoutes from "../attendance/routes";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import eventsRoutes from "../events/routes";
import { createLedgerService } from "../ledger/service";
import { createNotifyPort } from "../notifications/notify";
import { requestIdMiddleware } from "../ops/logging";
import { configureClerkErase } from "../privacy/clerk";
import { eraseMember, formerMemberName } from "../privacy/erasure";
import { exportMemberData } from "../privacy/export";
import receiptsRoutes from "../receipts/routes";
import { configureRsvpDeps } from "./deps";
import { closeEvent } from "./close";
import { BOOKING_CONTRACT_HEADER } from "./contracts";
import rsvpRoutes from "./routes";
import { organizerAddGuest, organizerAddMember } from "./organizer";
import {
  createTestDatabase,
  type TestDatabase,
  waitForBlockedTransaction,
} from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";

const T_SETUP = "2027-03-24T08:00:00Z";
const T_CLOSE = "2027-03-24T09:00:00Z";
const T_ADD = "2027-03-24T10:00:00Z";
const T_CHANGE = "2027-03-24T12:00:00Z";
const T_STARTS = "2027-03-25T17:00:00Z"; // Thu 25 Mar, 18:00 Europe/Stockholm (CET = UTC+1)
const T_ENDS = "2027-03-25T18:30:00Z";
const T_LATE_CORRECTION = "2027-03-26T20:00:00Z"; // past 24h free window and past endsAt
const FEE = 85;
const testEnv = {
  ENV: "test",
  FLAG_EVENTS: "on",
  FLAG_MONEY: "on",
  FLAG_RECEIPTS: "on",
} as unknown as Cloudflare.Env;

interface AddGuestPreviewDto {
  preview: {
    chargeSek: number;
    currentConfirmed: number;
    currentCapacity: number;
    isFull: boolean;
    finalConfirmed: number;
    finalCapacity: number;
    requiresCapacityBump: boolean;
    expected: {
      chargeSek: number;
      currentCapacity: number;
      finalCapacity: number;
      currentConfirmed: number;
      displacedOfferCount: number;
      displacedSeatIds: string[];
    };
  };
}

interface RemovePreviewDto {
  preview: {
    canAdminCorrect: boolean;
    canRestoreCapacity: boolean;
    capacityBefore: number;
    capacityAfter: number;
    reversedSek: number;
    retainedSek: number;
    expected: {
      reason: string;
      reversedSek: number;
      retainedSek: number;
      reviewNeededCount: number;
      finalCapacity: number;
      affectedSeatIds: string[];
      withdrawnOfferCount: number;
    };
  };
}

describe("S16.3 guest financial lifecycle, notifications, privacy & History (C04)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/api/v1", eventsRoutes)
      .route("/api/v1", rsvpRoutes)
      .route("/api/v1", attendanceRoutes)
      .route("/api/v1", receiptsRoutes);

  const send = async (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string; contract?: string | null } = {},
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (opts.contract !== null) {
      headers[BOOKING_CONTRACT_HEADER] = opts.contract ?? "2";
    }
    if (method !== "GET" && !path.endsWith("/preview")) {
      headers["Idempotency-Key"] = opts.key ?? `s163-k-${String(++keySeq)}`;
    }
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    return app().request(
      `/api/v1${path}`,
      {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      },
      testEnv,
    );
  };

  async function seedRestrictedSeriesEvent(
    adminId: string,
    opts: {
      capacity?: number;
      adhocFee?: number;
      startsAt?: Date;
      endsAt?: Date;
      rsvpCloseAt?: Date;
      accessMode?: "open" | "restricted";
    } = {},
  ) {
    const termId = "trm_s163";
    const seriesId = "ser_s163";
    await t.db
      .insert(term)
      .values({
        id: termId,
        name: "Spring 2027",
        startsOn: "2027-01-01",
        endsOn: "2027-06-30",
        status: "active",
      })
      .onConflictDoNothing();
    await t.db
      .insert(series)
      .values({
        id: seriesId,
        termId,
        name: "Restricted Thursday",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "18:00",
        durationMin: 90,
        location: "Hall A",
        capacity: opts.capacity ?? 8,
        passPrice: 1000,
        adhocFee: opts.adhocFee ?? FEE,
        maxGuestsDefault: 0,
        rsvpCloseOffsetMin: 540,
        shareSlug: "restricted-thu",
        passCap: 12,
        accessMode: opts.accessMode ?? "restricted",
      })
      .onConflictDoNothing();

    const ev = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId,
        kind: "series",
        title: "Restricted Thursday #1",
        format: "Mixed Doubles",
        startsAt: opts.startsAt ?? new Date(T_STARTS),
        endsAt: opts.endsAt ?? new Date(T_ENDS),
        location: "Hall A",
        capacity: opts.capacity ?? 8,
        adhocFee: opts.adhocFee ?? FEE,
        maxGuestsPerMember: 0,
        rsvpCloseAt: opts.rsvpCloseAt ?? new Date(T_CLOSE),
        allocationMode: "tiered",
        createdBy: adminId,
        bookingPolicy: "v2",
      },
    );
    return { termId, seriesId, ev };
  }

  async function addGuestViaApi(
    actorClerkId: string,
    eventId: string,
    hostMemberId: string,
    guestName: string,
    opts: { bumpCapacity?: boolean; key?: string } = {},
  ) {
    const prevRes = await send(
      "POST",
      `/events/${eventId}/roster/add-guest/preview`,
      actorClerkId,
      {
        body: { hostMemberId, guestName },
      },
    );
    expect(prevRes.status).toBe(200);
    const { preview } = await prevRes.json<AddGuestPreviewDto>();
    const addRes = await send("POST", `/events/${eventId}/roster/add-guest`, actorClerkId, {
      ...(opts.key !== undefined ? { key: opts.key } : {}),
      body: {
        hostMemberId,
        guestName,
        ...(opts.bumpCapacity ? { bumpCapacity: true } : {}),
        expected: preview.expected,
      },
    });
    expect(addRes.status).toBe(200);
    const body = await addRes.json<{
      guest: { id: string; hostMemberId: string; status: string };
      chargedSek: number;
      capacityBefore: number;
      capacityAfter: number;
    }>();
    return { preview, body };
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(T_SETUP);
    prepaid = new FakePrepaid();
    keySeq = 0;
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
    configureRsvpDeps({ prepaid: () => prepaid });
    configureClerkErase({
      deleteUser: () => Promise.resolve(),
    });
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", autoPromoteCutoffMin: 180 })
      .onConflictDoNothing();
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    configureRsvpDeps({});
    configureClerkErase(undefined);
    await t.close();
  });

  it("absent payer who never had or later lost series access gets History + /history?eventId= link while direct event/attendees stay 403 not_eligible", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Lead" });
    const captain = await makeMember(t.db, { displayName: "Captain Greta" });
    const neverInvited = await makeMember(t.db, { displayName: "Never Invited" });
    const lostInvite = await makeMember(t.db, { displayName: "Lost Invite" });

    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    await t.db.insert(seriesInvitedMember).values({
      seriesId,
      memberId: lostInvite.id,
      invitedBy: admin.id,
      createdAt: new Date(T_SETUP),
    });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    const gNever = await addGuestViaApi(captain.clerkUserId, ev.id, neverInvited.id, "Guest Uno");
    const gLost = await addGuestViaApi(captain.clerkUserId, ev.id, lostInvite.id, "Guest Due");

    // Notification link routes never-invited payer to /history?eventId=... and invited payer to /events/<slug>.
    const [nNever] = await t.db
      .select()
      .from(notification)
      .where(
        eq(notification.idempotencyKey, `org-add-guest-notify:${ev.id}:${gNever.body.guest.id}`),
      );
    expect(nNever?.link).toBe(`/history?eventId=${ev.id}`);
    expect(nNever?.body).toContain("Captain Greta");
    expect(nNever?.body).toContain("Guest Uno");
    expect(nNever?.body).toContain(`${String(FEE)} kr`);

    const [nLost] = await t.db
      .select()
      .from(notification)
      .where(
        eq(notification.idempotencyKey, `org-add-guest-notify:${ev.id}:${gLost.body.guest.id}`),
      );
    expect(nLost?.link).toBe(`/events/${ev.shareSlug}`);

    // Now revoke lostInvite's series access.
    await t.db
      .delete(seriesInvitedMember)
      .where(
        and(
          eq(seriesInvitedMember.seriesId, seriesId),
          eq(seriesInvitedMember.memberId, lostInvite.id),
        ),
      );

    for (const payer of [neverInvited, lostInvite]) {
      // Zero roster/event leak on direct endpoints.
      const evGet = await send("GET", `/events/${ev.id}`, payer.clerkUserId);
      expect(evGet.status).toBe(403);
      expect(await evGet.json()).toMatchObject({ error: "not_eligible" });

      const attGet = await send("GET", `/events/${ev.id}/attendees`, payer.clerkUserId);
      expect(attGet.status).toBe(403);
      expect(await attGet.json()).toMatchObject({ error: "not_eligible" });

      // /me/attendance exposes their own guest billing record with canOpenEvent: false.
      const histRes = await send("GET", "/me/attendance", payer.clerkUserId);
      expect(histRes.status).toBe(200);
      const hist = await histRes.json<{
        items: Array<{
          eventId: string;
          canOpenEvent: boolean;
          netChargedSek: number;
          why: string;
          rsvp: unknown;
          guests: Array<{ id: string; name: string; isIndependent: boolean }>;
        }>;
      }>();
      const item = hist.items.find((i) => i.eventId === ev.id);
      expect(item).toBeDefined();
      expect(item?.rsvp).toBeNull();
      expect(item?.canOpenEvent).toBe(false);
      expect(item?.netChargedSek).toBe(FEE);
      expect(item?.guests).toHaveLength(1);
      expect(item?.guests[0]?.isIndependent).toBe(true);
    }
  });

  it("venue/time change sends absent independent-guest payer notice with guest name, fee, bounded Stockholm deadline, live organizer contact, and /history?eventId= link", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Lead" });
    const captain = await makeMember(t.db, { displayName: "Live Captain" });
    const absentPayer = await makeMember(t.db, { displayName: "Absent Payer" });
    const playingMember = await makeMember(t.db, { displayName: "Playing Member" });

    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    await t.db.insert(seriesInvitedMember).values({
      seriesId,
      memberId: playingMember.id,
      invitedBy: admin.id,
      createdAt: new Date(T_SETUP),
    });

    await send("PUT", `/events/${ev.id}/rsvp`, playingMember.clerkUserId, { body: { guests: [] } });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    await addGuestViaApi(captain.clerkUserId, ev.id, absentPayer.id, "Guest Mia");

    // Move to 12:00 UTC on 24 Mar -> +24h would be 25 Mar 12:00 UTC, but startsAt is 25 Mar 17:00 UTC (18:00 Stockholm)
    // Now test bounded-by-startsAt: change at 25 Mar 14:00 UTC (3h before startsAt 17:00 UTC / 18:00 Stockholm).
    clock.set(new Date("2027-03-25T14:00:00Z"));
    const patchRes = await send("PATCH", `/events/${ev.id}/details`, admin.clerkUserId, {
      body: { location: "Court 4" },
    });
    expect(patchRes.status).toBe(200);

    const [absentNotif] = await t.db
      .select()
      .from(notification)
      .where(
        and(eq(notification.memberId, absentPayer.id), eq(notification.category, "event_changes")),
      );
    expect(absentNotif).toBeDefined();
    expect(absentNotif?.link).toBe(`/history?eventId=${ev.id}`);
    expect(absentNotif?.body).toContain("Guest Mia");
    expect(absentNotif?.body).toContain(`${String(FEE)} kr`);
    expect(absentNotif?.body).toContain("Thu 25 Mar, 18:00");
    expect(absentNotif?.body).toContain("Live Captain");

    const [rsvpNotif] = await t.db
      .select()
      .from(notification)
      .where(
        and(
          eq(notification.memberId, playingMember.id),
          eq(notification.category, "event_changes"),
        ),
      );
    expect(rsvpNotif?.link).toBe(`/events/${ev.shareSlug}`);
    expect(rsvpNotif?.body).toContain("Thu 25 Mar, 18:00");
    expect(rsvpNotif?.body).toContain(`${String(FEE)} kr`);
    expect(rsvpNotif?.body).toContain("Live Captain");
  });

  it("documented timely cancellation processed late blocks captain (409 event_read_only) and lets admin admin_correction reverse exact guest charge", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db, { displayName: "Captain" });
    const payer = await makeMember(t.db, { displayName: "Payer" });

    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    const { body: added } = await addGuestViaApi(
      captain.clerkUserId,
      ev.id,
      payer.id,
      "Guest Timely",
    );

    // Venue change opens free-cancel window, but organizer processes it late after endsAt and >24h.
    clock.set(new Date(T_CHANGE));
    await send("PATCH", `/events/${ev.id}/details`, captain.clerkUserId, {
      body: { location: "Hall B" },
    });

    clock.set(new Date(T_LATE_CORRECTION));
    const capRemRes = await send("POST", `/events/${ev.id}/roster/remove`, captain.clerkUserId, {
      body: { memberId: payer.id, guestId: added.guest.id, reason: "player_cancelled" },
    });
    expect(capRemRes.status).toBe(409);
    expect(await capRemRes.json()).toMatchObject({ error: "event_read_only" });

    const prevRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      {
        body: { memberId: payer.id, guestId: added.guest.id, reason: "admin_correction" },
      },
    );
    expect(prevRes.status).toBe(200);
    const { preview } = await prevRes.json<RemovePreviewDto>();
    expect(preview.canAdminCorrect).toBe(true);
    expect(preview.reversedSek).toBe(FEE);

    const corrRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: payer.id,
        guestId: added.guest.id,
        reason: "admin_correction",
        note: "Payer requested cancel at 12:30 before venue-change deadline",
        expected: preview.expected,
      },
    });
    expect(corrRes.status).toBe(200);

    const balance = await createLedgerService({ db: t.db, clock }).balance(payer.id);
    expect(balance).toBe(0);

    const [corrAudit] = await t.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, ev.id), eq(auditLog.action, "event.roster_correction")));
    expect(corrAudit?.after).toContain("Payer requested cancel at 12:30");
    expect(corrAudit?.after).not.toContain("Guest Timely");
  });

  it("wrong-payer correction with an issued receipt flags receipt needs_review while leaving receipt immutable and unrelated entries untouched", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin" });
    const wrongPayer = await makeMember(t.db, { displayName: "Wrong Payer" });
    const rightPayer = await makeMember(t.db, { displayName: "Right Payer" });

    const { ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    // Unrelated paid session + wrong-payer guest charge, both paid and receipted.
    const ledger = createLedgerService({ db: t.db, clock });
    const unrelated = await ledger.charge({
      memberId: wrongPayer.id,
      amountSek: 120,
      reason: "adhoc",
      idempotencyKey: "unrelated-charge-1",
    });
    const added = await addGuestViaApi(admin.clerkUserId, ev.id, wrongPayer.id, "Guest Misbilled");
    await ledger.recordPayment({
      memberId: wrongPayer.id,
      amountSek: 120 + FEE,
      actor: { id: admin.id, role: "admin", status: "active", seriesIds: [] },
      idempotencyKey: "pay-wrong-payer-1",
    });

    // Issue receipt covering both charges.
    const rPrevRes = await send(
      "GET",
      "/me/receipts/preview?kind=calendar_year&key=2027",
      wrongPayer.clerkUserId,
    );
    expect(rPrevRes.status).toBe(200);
    const rPrev = await rPrevRes.json<{
      previewHash: string;
      lines: Array<{ description: string }>;
    }>();
    const issueRes = await send("POST", "/me/receipts", wrongPayer.clerkUserId, {
      body: {
        kind: "calendar_year",
        key: "2027",
        previewHash: rPrev.previewHash,
        payer: { name: "Wrong Payer" },
        lineDescriptions: rPrev.lines.map((l) => l.description),
      },
    });
    expect(issueRes.status).toBe(201);
    const issued = await issueRes.json<{ id: string; totalSek: number }>();
    expect(issued.totalSek).toBe(120 + FEE);

    // Admin corrects wrong payer's guest and adds right payer.
    clock.set(new Date(T_CHANGE));
    const remPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      {
        body: { memberId: wrongPayer.id, guestId: added.body.guest.id, reason: "admin_correction" },
      },
    );
    const remPrev = (await remPrevRes.json<RemovePreviewDto>()).preview;
    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: wrongPayer.id,
        guestId: added.body.guest.id,
        reason: "admin_correction",
        note: "Wrong payer corrected to Right Payer",
        expected: remPrev.expected,
      },
    });
    expect(remRes.status).toBe(200);

    await addGuestViaApi(admin.clerkUserId, ev.id, rightPayer.id, "Guest Misbilled");

    // Wrong payer's receipt stays immutable at original totalSek, while needsReview becomes true.
    const viewRes = await send("GET", `/admin/receipts/${issued.id}`, admin.clerkUserId);
    expect(viewRes.status).toBe(200);
    const view = await viewRes.json<AdminReceiptView>();
    expect(view.totalSek).toBe(120 + FEE);
    expect(view.needsReview).toBe(true);

    // Wrong payer retains 120 kr unrelated charge minus 205 kr payment = -85 kr credit; right payer owes 85 kr.
    expect(await ledger.balance(wrongPayer.id)).toBe(-FEE);
    expect(await ledger.balance(rightPayer.id)).toBe(FEE);
    const unrelatedReversals = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.reversesEntryId, unrelated.entryId));
    expect(unrelatedReversals).toHaveLength(0);
  });

  it("safe attributable capacity restoration: restores 9->8 when attributable, refuses when manual capacity edit broke attribution, and offers vacancy when restoreCapacity omitted", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db, { displayName: "Payer" });
    const waiter = await makeMember(t.db, { displayName: "Waiter" });

    // Case 1: Attributable bump 8 -> 9, restoreCapacity: true restores 9 -> 8.
    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesInvitedMember).values({
      seriesId,
      memberId: waiter.id,
      invitedBy: admin.id,
      createdAt: new Date(T_SETUP),
    });
    for (let i = 0; i < 8; i++) {
      const m = await makeMember(t.db, { displayName: `Starter ${String(i + 1)}` });
      await t.db.insert(seriesInvitedMember).values({
        seriesId,
        memberId: m.id,
        invitedBy: admin.id,
        createdAt: new Date(T_SETUP),
      });
      await send("PUT", `/events/${ev.id}/rsvp`, m.clerkUserId, { body: { guests: [] } });
    }
    clock.advance(1000);
    await send("PUT", `/events/${ev.id}/rsvp`, waiter.clerkUserId, { body: { guests: [] } });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);
    const [waiterAfterClose] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, waiter.id)));
    expect(waiterAfterClose?.status).toBe("waitlisted");

    clock.set(new Date(T_ADD));
    const added = await addGuestViaApi(admin.clerkUserId, ev.id, payer.id, "Bumped Guest", {
      bumpCapacity: true,
    });
    expect(added.body.capacityAfter).toBe(9);

    const prevRestoreRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      {
        body: {
          memberId: payer.id,
          guestId: added.body.guest.id,
          reason: "admin_correction",
          restoreCapacity: true,
        },
      },
    );
    expect(prevRestoreRes.status).toBe(200);
    const prevRestore = (await prevRestoreRes.json<RemovePreviewDto>()).preview;
    expect(prevRestore.canRestoreCapacity).toBe(true);
    expect(prevRestore.capacityAfter).toBe(8);

    // Sub-case A: omitting restoreCapacity preserves capacity 9 and offers the real vacancy to waiter!
    const prevPreserveRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      {
        body: {
          memberId: payer.id,
          guestId: added.body.guest.id,
          reason: "admin_correction",
        },
      },
    );
    const prevPreserve = (await prevPreserveRes.json<RemovePreviewDto>()).preview;
    expect(prevPreserve.canRestoreCapacity).toBe(true);
    expect(prevPreserve.capacityAfter).toBe(9);

    // Re-test attributable restore cleanly on a fresh guest bump: first let's execute restoreCapacity: true.
    const execRestoreRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: payer.id,
        guestId: added.body.guest.id,
        reason: "admin_correction",
        note: "Restore bump 9 -> 8",
        restoreCapacity: true,
        expected: prevRestore.expected,
      },
    });
    expect(execRestoreRes.status).toBe(200);
    const [evAfterRestore] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evAfterRestore?.capacity).toBe(8);
    const [waiterStillWaiting] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, waiter.id)));
    expect(waiterStillWaiting?.status).toBe("waitlisted");

    // Case 2: Add another bumped guest 8 -> 9, then manual capacity edit breaks attribution (9 -> 10 -> 9),
    // then preview shows canRestoreCapacity: false; omitting restoreCapacity preserves cap 9 and offers vacancy!
    clock.advance(60_000);
    const added2 = await addGuestViaApi(admin.clerkUserId, ev.id, payer.id, "Bumped Guest 2", {
      bumpCapacity: true,
    });
    expect(added2.body.capacityAfter).toBe(9);

    clock.advance(60_000);
    const cap10PrevRes = await send(
      "POST",
      `/events/${ev.id}/capacity/preview`,
      admin.clerkUserId,
      {
        body: { capacity: 10 },
      },
    );
    expect(cap10PrevRes.status).toBe(200);
    const cap10Prev = await cap10PrevRes.json<{ preview: { expected: unknown } }>();
    const cap10Res = await send("PATCH", `/events/${ev.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 10, expected: cap10Prev.preview.expected },
    });
    expect(cap10Res.status).toBe(200);

    clock.advance(60_000);
    const capPrevRes = await send("POST", `/events/${ev.id}/capacity/preview`, admin.clerkUserId, {
      body: { capacity: 9 },
    });
    expect(capPrevRes.status).toBe(200);
    const capPrev = await capPrevRes.json<{ preview: { expected: unknown } }>();
    const cap9Res = await send("PATCH", `/events/${ev.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 9, expected: capPrev.preview.expected },
    });
    expect(cap9Res.status).toBe(200);

    clock.advance(60_000);
    const brokenPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      {
        body: {
          memberId: payer.id,
          guestId: added2.body.guest.id,
          reason: "admin_correction",
          restoreCapacity: true,
        },
      },
    );
    const brokenPrev = (await brokenPrevRes.json<RemovePreviewDto>()).preview;
    expect(brokenPrev.canRestoreCapacity).toBe(false);
    expect(brokenPrev.capacityAfter).toBe(9);

    const execNoRestoreRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove`,
      admin.clerkUserId,
      {
        body: {
          memberId: payer.id,
          guestId: added2.body.guest.id,
          reason: "admin_correction",
          note: "Keep cap 9 and offer to waiter",
          restoreCapacity: false,
          expected: brokenPrev.expected,
        },
      },
    );
    expect(execNoRestoreRes.status).toBe(200);
    const [evKept] = await t.db.select().from(event).where(eq(event.id, ev.id));
    expect(evKept?.capacity).toBe(9);
    const [waiterOffered] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, waiter.id)));
    expect(waiterOffered?.status).toBe("offered");
  });

  it("whole-event cancellation cancels independent guest, reverses charge, and notifies absent payer with /history?eventId=", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const absentPayer = await makeMember(t.db, { displayName: "Absent Payer" });
    const { ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    const added = await addGuestViaApi(admin.clerkUserId, ev.id, absentPayer.id, "Guest Cancel");

    clock.set(new Date(T_CHANGE));
    const cancelRes = await send("POST", `/events/${ev.id}/cancel`, admin.clerkUserId);
    expect(cancelRes.status).toBe(200);

    const [gRow] = await t.db.select().from(guest).where(eq(guest.id, added.body.guest.id));
    expect(gRow?.status).toBe("cancelled");
    expect(await createLedgerService({ db: t.db, clock }).balance(absentPayer.id)).toBe(0);

    const [cancelNotif] = await t.db
      .select()
      .from(notification)
      .where(eq(notification.idempotencyKey, `event-cancel-notify:${ev.id}:${absentPayer.id}`));
    expect(cancelNotif).toBeDefined();
    expect(cancelNotif?.link).toBe(`/history?eventId=${ev.id}`);
  });

  it("deactivation between opening preview and submitting add-guest returns 409 member_inactive with zero charge", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db, { displayName: "Soon Inactive" });
    const { ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    const prevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      admin.clerkUserId,
      {
        body: { hostMemberId: payer.id, guestName: "Late Guest" },
      },
    );
    expect(prevRes.status).toBe(200);
    const { preview } = await prevRes.json<AddGuestPreviewDto>();

    await t.db.update(member).set({ status: "inactive" }).where(eq(member.id, payer.id));

    const submitRes = await send("POST", `/events/${ev.id}/roster/add-guest`, admin.clerkUserId, {
      body: { hostMemberId: payer.id, guestName: "Late Guest", expected: preview.expected },
    });
    expect(submitRes.status).toBe(409);
    expect(await submitRes.json()).toMatchObject({ error: "member_inactive" });
    expect(await createLedgerService({ db: t.db, clock }).balance(payer.id)).toBe(0);
    expect(await t.db.select().from(guest).where(eq(guest.eventId, ev.id))).toHaveLength(0);
  });

  it("erasure scrubs independent guest name, scrubs erased actor name from other members' guest notices, drops notifications to erased recipients, rejects add-guest after erasure, and export includes guest-only rows", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Lead" });
    const captain = await makeMember(t.db, { displayName: "Captain To Erase" });
    const absentPayer = await makeMember(t.db, { displayName: "Absent Payer To Export" });

    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    const added = await addGuestViaApi(
      captain.clerkUserId,
      ev.id,
      absentPayer.id,
      "Secret Guest Name",
    );

    // Export for absent payer with zero RSVPs includes independent guest with eventId & hostMemberId.
    const exported = await exportMemberData(t.db, clock, absentPayer.id);
    expect(exported?.rsvps).toHaveLength(0);
    expect(exported?.guests).toHaveLength(1);
    expect(exported?.guests[0]).toMatchObject({
      id: added.body.guest.id,
      eventId: ev.id,
      hostMemberId: absentPayer.id,
      rsvpId: null,
    });

    // Erase the captain (who added the guest) and verify actor name scrubbed from absentPayer's notification.
    const eraseCapRes = await eraseMember(t.db, clock, testEnv, {
      targetId: captain.id,
      actor: { id: admin.id, role: "admin", status: "active", seriesIds: [] },
    });
    expect(eraseCapRes.ok).toBe(true);

    const [payerNotif] = await t.db
      .select()
      .from(notification)
      .where(
        like(notification.idempotencyKey, `org-add-guest-notify:${ev.id}:${added.body.guest.id}`),
      );
    expect(payerNotif?.body).not.toContain("Captain To Erase");
    expect(payerNotif?.body).toContain(formerMemberName(captain.id));

    // Settle absentPayer's balance to 0, then erase absentPayer.
    await createLedgerService({ db: t.db, clock }).recordPayment({
      memberId: absentPayer.id,
      amountSek: FEE,
      actor: { id: admin.id, role: "admin", status: "active", seriesIds: [] },
      idempotencyKey: "settle-before-erase",
    });
    const erasePayerRes = await eraseMember(t.db, clock, testEnv, {
      targetId: absentPayer.id,
      actor: { id: admin.id, role: "admin", status: "active", seriesIds: [] },
    });
    expect(erasePayerRes.ok).toBe(true);

    const [scrubbedGuest] = await t.db
      .select()
      .from(guest)
      .where(eq(guest.id, added.body.guest.id));
    expect(scrubbedGuest?.name).toBe("Guest");

    // Notification replay / new notify to erased recipient inserts 0 notifications and 0 pushes.
    const pushesBefore = await t.db.select().from(outboundPush);
    await createNotifyPort({ db: t.db, clock, policies: [] }).notify({
      memberId: absentPayer.id,
      category: "rsvp_status",
      title: "Replay test",
      body: "Should be dropped",
      idempotencyKey: `replay-after-erase:${absentPayer.id}`,
    });
    expect(
      await t.db.select().from(notification).where(eq(notification.memberId, absentPayer.id)),
    ).toHaveLength(0);
    expect(await t.db.select().from(outboundPush)).toHaveLength(pushesBefore.length);

    // Attempting add-guest against erased payer fails with 409 member_inactive and creates zero charges.
    const afterErasePrev = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      admin.clerkUserId,
      { body: { hostMemberId: absentPayer.id, guestName: "Post Erase" } },
    );
    expect(afterErasePrev.status).toBe(409);
    expect(await afterErasePrev.json()).toMatchObject({ error: "member_inactive" });
    expect(await createLedgerService({ db: t.db, clock }).balance(absentPayer.id)).toBe(0);
  });

  it("cached PUT /events/:id/attendance idempotency replay reflects live corrected roster and stores zero guest names in idempotency_record/audit_log/booking_action", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db, { displayName: "Payer" });
    const { ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    const added = await addGuestViaApi(admin.clerkUserId, ev.id, payer.id, "Sensitive Guest PII");

    // Verify add-guest response body and tables contain zero guestName.
    expect(JSON.stringify(added.body)).not.toContain("Sensitive Guest PII");

    clock.set(new Date(T_LATE_CORRECTION));
    const replayKey = "att-put-replay-1";
    const put1 = await send("PUT", `/events/${ev.id}/attendance`, admin.clerkUserId, {
      key: replayKey,
      body: {
        rsvps: [],
        guests: [{ id: added.body.guest.id, attendance: "attended" }],
      },
    });
    expect(put1.status).toBe(200);

    // Admin removes the guest via admin_correction.
    const remPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      { body: { memberId: payer.id, guestId: added.body.guest.id, reason: "admin_correction" } },
    );
    const remPrev = (await remPrevRes.json<RemovePreviewDto>()).preview;
    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: payer.id,
        guestId: added.body.guest.id,
        reason: "admin_correction",
        note: "Removed wrong entry",
        expected: remPrev.expected,
      },
    });
    expect(remRes.status).toBe(200);

    // Idempotent replay of PUT /attendance reflects the live corrected list (corrected guest removed).
    const putReplay = await send("PUT", `/events/${ev.id}/attendance`, admin.clerkUserId, {
      key: replayKey,
      body: {
        rsvps: [],
        guests: [{ id: added.body.guest.id, attendance: "attended" }],
      },
    });
    expect(putReplay.status).toBe(200);
    const replayBody = await putReplay.json<{ attendees: Array<{ id: string }> }>();
    expect(replayBody.attendees.map((a) => a.id)).not.toContain(added.body.guest.id);

    // Zero guest PII in audit_log, booking_action, and idempotency_record.
    for (const row of await t.db.select().from(auditLog)) {
      expect(row.before ?? "").not.toContain("Sensitive Guest PII");
      expect(row.after ?? "").not.toContain("Sensitive Guest PII");
    }
    for (const row of await t.db.select().from(bookingAction)) {
      expect(JSON.stringify(row.responseJson)).not.toContain("Sensitive Guest PII");
    }
    for (const row of await t.db.select().from(idempotencyRecord)) {
      expect(row.responseBody ?? "").not.toContain("Sensitive Guest PII");
    }
  });

  it("Gate C: playing payers (confirmed and waitlisted) with an independent guest receive independent-guest notice on material event change", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Ann" });
    const captain = await makeMember(t.db, { displayName: "Captain Bea" });
    const playingPayer = await makeMember(t.db, { displayName: "Playing Pat" });
    const waitingPayer = await makeMember(t.db, { displayName: "Waiting Will" });
    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    await t.db.insert(seriesInvitedMember).values([
      { seriesId, memberId: playingPayer.id, invitedBy: admin.id },
      { seriesId, memberId: waitingPayer.id, invitedBy: admin.id },
    ]);

    await t.db.insert(rsvp).values([
      {
        id: "rsvp_play_payer",
        eventId: ev.id,
        memberId: playingPayer.id,
        status: "confirmed",
        tier: 2,
        requestedAt: new Date(T_SETUP),
        confirmedAt: new Date(T_CLOSE),
      },
      {
        id: "rsvp_wait_payer",
        eventId: ev.id,
        memberId: waitingPayer.id,
        status: "waitlisted",
        tier: 2,
        requestedAt: new Date(T_SETUP),
      },
    ]);

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    await addGuestViaApi(captain.clerkUserId, ev.id, playingPayer.id, "Maya");
    await addGuestViaApi(captain.clerkUserId, ev.id, waitingPayer.id, "Niko");

    clock.set(new Date(T_CHANGE));
    const changeRes = await send("PATCH", `/events/${ev.id}`, admin.clerkUserId, {
      body: { location: "Hall Z" },
    });
    expect(changeRes.status).toBe(200);

    const playingNotifs = await t.db
      .select()
      .from(notification)
      .where(
        and(
          eq(notification.memberId, playingPayer.id),
          like(notification.idempotencyKey, `event-change-notify:${ev.id}:%`),
        ),
      );
    expect(playingNotifs).toHaveLength(1);
    expect(playingNotifs[0]?.body).toContain("Maya");
    expect(playingNotifs[0]?.body).toContain(`${String(FEE)} kr`);
    expect(playingNotifs[0]?.body).toContain("Captain Bea");

    const waitingNotifs = await t.db
      .select()
      .from(notification)
      .where(
        and(
          eq(notification.memberId, waitingPayer.id),
          like(notification.idempotencyKey, `event-change-notify:${ev.id}:%`),
        ),
      );
    expect(waitingNotifs).toHaveLength(1);
    expect(waitingNotifs[0]?.body).toContain("Niko");
    expect(waitingNotifs[0]?.body).toContain(`${String(FEE)} kr`);
    expect(waitingNotifs[0]?.body).toContain("Captain Bea");
  });

  it("Gate C: GDPR erasure scrubs erased captain displayName (including period) from org-add-guest and event-change contact lists", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Ann" });
    const captainA = await makeMember(t.db, { displayName: "Captain Aaron" });
    const captainB = await makeMember(t.db, { displayName: "Dr. Alice" });
    const payer = await makeMember(t.db, { displayName: "Payer Pia" });
    const player = await makeMember(t.db, { displayName: "Player Leo" });
    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    await t.db.insert(seriesCaptain).values([
      { seriesId, memberId: captainA.id },
      { seriesId, memberId: captainB.id },
    ]);
    await t.db
      .insert(seriesInvitedMember)
      .values({ seriesId, memberId: player.id, invitedBy: admin.id });
    await t.db.insert(rsvp).values({
      id: "rsvp_leo",
      eventId: ev.id,
      memberId: player.id,
      status: "confirmed",
      tier: 2,
      requestedAt: new Date(T_SETUP),
      confirmedAt: new Date(T_CLOSE),
    });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Captain A adds the guest, while Captain B ("Dr. Alice") appears in Contact list.
    clock.set(new Date(T_ADD));
    await addGuestViaApi(captainA.clerkUserId, ev.id, payer.id, "Guest Gina");

    // Material change creates event-change-notify rows listing Captain A and Dr. Alice.
    clock.set(new Date(T_CHANGE));
    const changeRes = await send("PATCH", `/events/${ev.id}`, admin.clerkUserId, {
      body: { location: "Hall C" },
    });
    expect(changeRes.status).toBe(200);

    // Erase Captain B ("Dr. Alice") — NOT the actor who added the guest.
    const eraseRes = await eraseMember(t.db, clock, testEnv, {
      targetId: captainB.id,
      actor: { id: admin.id, role: "admin", status: "active", seriesIds: [] },
    });
    expect(eraseRes.ok).toBe(true);

    const addGuestNotifs = await t.db
      .select()
      .from(notification)
      .where(like(notification.idempotencyKey, `org-add-guest-notify:${ev.id}:%`));
    expect(addGuestNotifs).toHaveLength(1);
    expect(addGuestNotifs[0]?.body).not.toContain("Dr. Alice");
    expect(addGuestNotifs[0]?.body).toContain(formerMemberName(captainB.id));
    expect(addGuestNotifs[0]?.body).toContain("Captain Aaron");
    expect(addGuestNotifs[0]?.body).toContain("Guest Gina");

    const changeNotifs = await t.db
      .select()
      .from(notification)
      .where(like(notification.idempotencyKey, `event-change-notify:${ev.id}:%`));
    expect(changeNotifs.length).toBeGreaterThanOrEqual(2);
    for (const n of changeNotifs) {
      expect(n.body).not.toContain("Dr. Alice");
      expect(n.body).toContain(formerMemberName(captainB.id));
      expect(n.body).toContain("Captain Aaron");
    }
  });

  it("Gate C: organizerAddGuest and organizerAddMember serialize with concurrent member erasure/deactivation via FOR SHARE lock", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db, { displayName: "Erasing Eli" });
    const memberToDeactivate = await makeMember(t.db, { displayName: "Leaving Liv" });
    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });
    await t.db
      .insert(seriesInvitedMember)
      .values({ seriesId, memberId: memberToDeactivate.id, invitedBy: admin.id });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    const prevRes = await send(
      "POST",
      `/events/${ev.id}/roster/add-guest/preview`,
      admin.clerkUserId,
      { body: { hostMemberId: payer.id, guestName: "Race Guest" } },
    );
    expect(prevRes.status).toBe(200);
    const preview = (await prevRes.json<AddGuestPreviewDto>()).preview;

    const adminActor = {
      id: admin.id,
      role: "admin" as const,
      status: "active" as const,
      seriesIds: [],
    };

    // 1. Concurrent erasure holds member FOR UPDATE while organizerAddGuest runs.
    let pendingAddGuest!: ReturnType<typeof organizerAddGuest>;
    let addGuestSettled = false;
    await t.db.transaction(async (tx) => {
      await tx.select().from(member).where(eq(member.id, payer.id)).for("update");
      pendingAddGuest = organizerAddGuest(t.db, clock, {
        eventId: ev.id,
        actor: adminActor,
        hostMemberId: payer.id,
        guestName: "Race Guest",
        expected: preview.expected,
      }).then((res) => {
        addGuestSettled = true;
        return res;
      });
      await waitForBlockedTransaction(tx);
      expect(addGuestSettled).toBe(false);
      await tx.update(member).set({ status: "erased" }).where(eq(member.id, payer.id));
    });
    const addGuestRes = await pendingAddGuest;
    expect(addGuestRes).toMatchObject({ ok: false, error: "member_inactive" });
    expect(await t.db.select().from(guest).where(eq(guest.eventId, ev.id))).toHaveLength(0);
    expect(
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.memberId, payer.id)),
    ).toHaveLength(0);
    expect(
      await t.db.select().from(notification).where(eq(notification.memberId, payer.id)),
    ).toHaveLength(0);

    // 2. Concurrent deactivation holds member FOR UPDATE while organizerAddMember runs.
    let addMemberSettled = false;
    let pendingAddMember!: ReturnType<typeof organizerAddMember>;
    await t.db.transaction(async (tx) => {
      await tx.select().from(member).where(eq(member.id, memberToDeactivate.id)).for("update");
      pendingAddMember = organizerAddMember(t.db, clock, prepaid, {
        eventId: ev.id,
        actor: adminActor,
        memberId: memberToDeactivate.id,
      }).then((res) => {
        addMemberSettled = true;
        return res;
      });
      await waitForBlockedTransaction(tx);
      expect(addMemberSettled).toBe(false);
      await tx
        .update(member)
        .set({ status: "inactive" })
        .where(eq(member.id, memberToDeactivate.id));
    });
    const addMemberRes = await pendingAddMember;
    expect(addMemberRes).toMatchObject({ ok: false, error: "member_inactive" });
    expect(
      await t.db
        .select()
        .from(rsvp)
        .where(and(eq(rsvp.eventId, ev.id), eq(rsvp.memberId, memberToDeactivate.id))),
    ).toHaveLength(0);
  });

  it("Gate C: v2 remove omits guest.name from response and legacy add/remove store zero guest names in idempotency_record", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const payer = await makeMember(t.db, { displayName: "Payer" });
    const { ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 8 });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    clock.set(new Date(T_ADD));
    const added = await addGuestViaApi(admin.clerkUserId, ev.id, payer.id, "Hidden Name");

    const remPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      { body: { memberId: payer.id, guestId: added.body.guest.id, reason: "admin_correction" } },
    );
    const remPrev = (await remPrevRes.json<RemovePreviewDto>()).preview;
    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      key: "v2-rem-pii-check",
      body: {
        memberId: payer.id,
        guestId: added.body.guest.id,
        reason: "admin_correction",
        note: "Wrong guest",
        expected: remPrev.expected,
      },
    });
    expect(remRes.status).toBe(200);
    const remJson = await remRes.text();
    expect(remJson).not.toContain("Hidden Name");

    // Replay also omits guest.name.
    const remReplay = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      key: "v2-rem-pii-check",
      body: {
        memberId: payer.id,
        guestId: added.body.guest.id,
        reason: "admin_correction",
        note: "Wrong guest",
        expected: remPrev.expected,
      },
    });
    expect(remReplay.status).toBe(200);
    expect(await remReplay.text()).not.toContain("Hidden Name");

    // Legacy event add + remove with linked guest stores zero guest names in idempotency_record.
    const legacyEv = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        kind: "admin_oneoff",
        title: "Legacy Oneoff",
        format: "Mixed Doubles",
        startsAt: new Date(T_STARTS),
        endsAt: new Date(T_ENDS),
        location: "Hall L",
        capacity: 8,
        adhocFee: FEE,
        maxGuestsPerMember: 1,
        rsvpCloseAt: new Date("2027-03-26T09:00:00Z"),
        allocationMode: "instant",
        createdBy: admin.id,
        bookingPolicy: "legacy",
      },
    );
    const legacyHost = await makeMember(t.db, { displayName: "Legacy Host" });
    await t.db.insert(rsvp).values({
      id: "rsvp_leg_host",
      eventId: legacyEv.id,
      memberId: legacyHost.id,
      status: "confirmed",
      tier: 2,
      requestedAt: new Date(T_SETUP),
      confirmedAt: new Date(T_SETUP),
    });
    await t.db.insert(guest).values({
      id: "gst_leg_1",
      rsvpId: "rsvp_leg_host",
      eventId: legacyEv.id,
      hostMemberId: legacyHost.id,
      name: "Secret Legacy Guest",
      status: "confirmed",
      tier: 3,
      requestedAt: new Date(T_SETUP),
    });

    const legAddExisting = await send(
      "POST",
      `/events/${legacyEv.id}/roster/add`,
      admin.clerkUserId,
      {
        key: "leg-add-existing-pii-check",
        body: { memberId: legacyHost.id },
      },
    );
    expect(legAddExisting.status).toBe(200);
    for (const row of await t.db.select().from(idempotencyRecord)) {
      expect(row.responseBody ?? "").not.toContain("Secret Legacy Guest");
    }

    const legRem = await send("POST", `/events/${legacyEv.id}/roster/remove`, admin.clerkUserId, {
      key: "leg-rem-pii-check",
      body: { memberId: legacyHost.id, guestId: "gst_leg_1" },
    });
    expect(legRem.status).toBe(200);
    for (const row of await t.db.select().from(idempotencyRecord)) {
      expect(row.responseBody ?? "").not.toContain("Secret Legacy Guest");
    }
    const legRemReplay = await send(
      "POST",
      `/events/${legacyEv.id}/roster/remove`,
      admin.clerkUserId,
      {
        key: "leg-rem-pii-check",
        body: { memberId: legacyHost.id, guestId: "gst_leg_1" },
      },
    );
    expect(legRemReplay.status).toBe(200);
    expect(legRemReplay.headers.get("Idempotent-Replayed")).toBe("true");
  });

  it("Gate C: isCapacityRestoreAttributableAndSafe is immune to MVCC ctid shifts from erasure at the same timestamp", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const captain = await makeMember(t.db, { displayName: "Temp Captain" });
    const payer = await makeMember(t.db, { displayName: "Payer" });
    const { seriesId, ev } = await seedRestrictedSeriesEvent(admin.id, { capacity: 1 });
    await t.db.insert(seriesCaptain).values({ seriesId, memberId: captain.id });
    const filler = await makeMember(t.db, { displayName: "Filler" });
    await t.db.insert(rsvp).values({
      id: "rsvp_fill_ctid",
      eventId: ev.id,
      memberId: filler.id,
      status: "confirmed",
      tier: 2,
      requestedAt: new Date(T_SETUP),
      confirmedAt: new Date(T_CLOSE),
    });

    clock.set(new Date(T_CLOSE));
    await closeEvent(t.db, clock, ev.id);

    // Same exact timestamp for both bump add-guest AND a subsequent capacity edit (2 -> 3 -> 2).
    clock.set(new Date(T_ADD));
    const added = await addGuestViaApi(captain.clerkUserId, ev.id, payer.id, "Bump Guest", {
      bumpCapacity: true,
    });
    expect(added.body.capacityAfter).toBe(2);

    // Directly insert a capacity mutation audit row at the exact same timestamp.
    await t.db.insert(auditLog).values({
      id: "aud_cap_same_ts",
      actorId: admin.id,
      action: "event.capacity",
      entity: "event",
      entityId: ev.id,
      before: JSON.stringify({ capacity: 2 }),
      after: JSON.stringify({ capacity: 2 }),
      at: new Date(T_ADD),
    });

    // Erase captain so the earlier event.roster_add_guest row is updated in place (getting a higher ctid!).
    const eraseCapRes = await eraseMember(t.db, clock, testEnv, {
      targetId: captain.id,
      actor: { id: admin.id, role: "admin", status: "active", seriesIds: [] },
    });
    expect(eraseCapRes.ok).toBe(true);

    const remPrevRes = await send(
      "POST",
      `/events/${ev.id}/roster/remove/preview`,
      admin.clerkUserId,
      { body: { memberId: payer.id, guestId: added.body.guest.id, reason: "admin_correction" } },
    );
    expect(remPrevRes.status).toBe(200);
    const remPrev = (await remPrevRes.json<RemovePreviewDto>()).preview;
    expect(remPrev.canRestoreCapacity).toBe(false);
  });
});
