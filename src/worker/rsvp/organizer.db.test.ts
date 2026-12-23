import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  auditLog,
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
import { requestIdMiddleware } from "../ops/logging";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { closeEvent } from "./close";
import { configureRsvpDeps } from "./deps";
import rsvpRoutes from "./routes";

const NOW = "2027-04-01T12:00:00Z";
const HOUR = 3_600_000;
const at = (hours: number): Date => new Date(new Date(NOW).getTime() + hours * HOUR);
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

describe("organizer roster management (add & remove)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .route("/", rsvpRoutes);

  const send = async (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string } = {},
  ) => {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: clerkUserId };
    if (method !== "GET") {
      headers["Idempotency-Key"] = opts.key ?? `k-${String(++keySeq)}`;
    }
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    return app().request(
      path,
      {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      },
      testEnv,
    );
  };

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
    prepaid = new FakePrepaid();
    keySeq = 0;
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
    configureRsvpDeps({ prepaid: () => prepaid });
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", autoPromoteCutoffMin: 180 })
      .onConflictDoNothing();
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  async function seedSeriesEvent(
    adminId: string,
    opts: {
      capacity?: number;
      adhocFee?: number;
      maxGuestsPerMember?: number;
      startsAt?: Date;
      rsvpCloseAt?: Date;
      allocationMode?: "tiered" | "instant";
    } = {},
  ) {
    const [trm] = await t.db
      .insert(term)
      .values({
        id: "trm_1",
        name: "Spring 2027",
        startsOn: "2027-01-01",
        endsOn: "2027-06-30",
        status: "active",
      })
      .returning();
    const [ser] = await t.db
      .insert(series)
      .values({
        id: "ser_1",
        termId: trm!.id,
        name: "Thursday Doubles",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        location: "Hall A",
        capacity: opts.capacity ?? 2,
        passPrice: 1200,
        adhocFee: opts.adhocFee ?? 120,
        maxGuestsDefault: 1,
        rsvpCloseOffsetMin: 60,
        shareSlug: "thu-doubles",
        passCap: 12,
      })
      .returning();

    const startsAt = opts.startsAt ?? at(4);
    const ev = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: ser!.id,
        kind: "series",
        title: "Thursday Doubles",
        format: "Mixed Doubles",
        startsAt,
        endsAt: new Date(startsAt.getTime() + 90 * 60_000),
        location: "Hall A",
        capacity: opts.capacity ?? 2,
        adhocFee: opts.adhocFee ?? 120,
        maxGuestsPerMember: opts.maxGuestsPerMember ?? 1,
        rsvpCloseAt: opts.rsvpCloseAt ?? at(2),
        allocationMode: opts.allocationMode ?? "tiered",
        createdBy: adminId,
      },
    );
    return { ser: ser!, ev };
  }

  it("enforces organizer permissions (admin, series captain, one-off creator vs plain member)", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin" });
    const captain = await makeMember(t.db, { displayName: "Captain" });
    const plain = await makeMember(t.db, { displayName: "Plain" });
    const target = await makeMember(t.db, { displayName: "Target" });

    const { ser, ev } = await seedSeriesEvent(admin.id, { capacity: 4 });
    await t.db.insert(seriesCaptain).values({ seriesId: ser.id, memberId: captain.id });

    // Plain member cannot add or remove.
    const forbiddenAdd = await send("POST", `/events/${ev.id}/roster/add`, plain.clerkUserId, {
      body: { memberId: target.id },
    });
    expect(forbiddenAdd.status).toBe(403);

    const forbiddenRem = await send("POST", `/events/${ev.id}/roster/remove`, plain.clerkUserId, {
      body: { memberId: target.id },
    });
    expect(forbiddenRem.status).toBe(403);

    // Series captain can add and remove.
    const okAdd = await send("POST", `/events/${ev.id}/roster/add`, captain.clerkUserId, {
      body: { memberId: target.id },
    });
    expect(okAdd.status).toBe(200);

    const okRem = await send("POST", `/events/${ev.id}/roster/remove`, captain.clerkUserId, {
      body: { memberId: target.id },
    });
    expect(okRem.status).toBe(200);
  });

  it("requires an open spot (409 event_full when full) and succeeds after removing someone", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const m1 = await makeMember(t.db, { displayName: "Alice" });
    const m2 = await makeMember(t.db, { displayName: "Bob" });
    const m3 = await makeMember(t.db, { displayName: "Charlie" });

    const { ev } = await seedSeriesEvent(admin.id, { capacity: 2, adhocFee: 120 });
    await send("PUT", `/events/${ev.id}/rsvp`, m1.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${ev.id}/rsvp`, m2.clerkUserId, { body: { guests: [] } });

    // Close the event -> m1 & m2 confirmed (capacity 2/2).
    clock.set(at(2.5));
    await closeEvent(t.db, clock, ev.id);

    // Past cutoff (startsAt is T+4, cutoff is 180m -> T+1).
    const fullRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: m3.id },
    });
    expect(fullRes.status).toBe(409);
    expect(await fullRes.json()).toMatchObject({ error: "event_full" });

    // Remove Alice -> opens 1 spot (does NOT auto-promote because past cutoff).
    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: m1.id },
    });
    expect(remRes.status).toBe(200);

    // Now organizer can add Charlie into the open spot.
    const addRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: m3.id },
    });
    expect(addRes.status).toBe(200);
    expect(await addRes.json()).toMatchObject({ rsvp: { status: "confirmed" } });
  });

  it("charges adhocFee on closed paid event for non-pass members, reverses on remove, and audits + notifies", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Coach" });
    const passHolder = await makeMember(t.db, { displayName: "Pass Holder" });
    const adhocPlayer = await makeMember(t.db, { displayName: "Adhoc Player" });
    const { ev } = await seedSeriesEvent(admin.id, { capacity: 3, adhocFee: 120 });
    prepaid.markPrepaid(passHolder.id, ev.id);
    // Close immediately with 0 RSVPs.
    clock.set(at(2.5));
    await closeEvent(t.db, clock, ev.id);

    // Add pass holder -> confirmed, 0 ledger entries.
    const resPass = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: passHolder.id },
      key: "add-pass-1",
    });
    expect(resPass.status).toBe(200);
    const passEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, passHolder.id));
    expect(passEntries).toHaveLength(0);

    // Add ad-hoc player -> confirmed + charged 120 kr.
    const resAdhoc = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: adhocPlayer.id },
      key: "add-adhoc-1",
    });
    expect(resAdhoc.status).toBe(200);
    const adhocEntries1 = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, adhocPlayer.id));
    expect(adhocEntries1.reduce((s, r) => s + r.amountSek, 0)).toBe(120);

    // Idempotent replay with same key does not double-charge.
    const replay = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: adhocPlayer.id },
      key: "add-adhoc-1",
    });
    expect(replay.status).toBe(200);
    const adhocEntries2 = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, adhocPlayer.id));
    expect(adhocEntries2.reduce((s, r) => s + r.amountSek, 0)).toBe(120);

    // Remove ad-hoc player -> cancels RSVP & reverses the 120 kr charge.
    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: adhocPlayer.id },
    });
    expect(remRes.status).toBe(200);
    const adhocEntries3 = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, adhocPlayer.id));
    expect(adhocEntries3.reduce((s, r) => s + r.amountSek, 0)).toBe(0);

    const [rsvpRow] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, adhocPlayer.id));
    expect(rsvpRow?.status).toBe("cancelled");

    const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, ev.id));
    expect(audits.map((a) => a.action)).toContain("event.roster_add");
    expect(audits.map((a) => a.action)).toContain("event.roster_remove");

    const notes = await t.db
      .select()
      .from(notification)
      .where(eq(notification.memberId, adhocPlayer.id));
    expect(notes.map((n) => n.title)).toEqual(["You've been added", "Removed from event"]);
  });

  it("promotes waitlisted/declined members to confirmed and rejects inactive members", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const active = await makeMember(t.db, { displayName: "Decliner" });
    const inactive = await makeMember(t.db, { displayName: "Inactive", status: "inactive" });

    const { ev } = await seedSeriesEvent(admin.id, { capacity: 2 });

    // Inactive member rejected.
    const badRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: inactive.id },
    });
    expect(badRes.status).toBe(409);

    // Member declines before close, then event closes.
    await send("POST", `/events/${ev.id}/rsvp/decline`, active.clerkUserId);
    clock.set(at(2.5));
    await closeEvent(t.db, clock, ev.id);

    // Organizer adds them after close -> overrides declined -> confirmed.
    const addRes = await send("POST", `/events/${ev.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: active.id },
    });
    expect(addRes.status).toBe(200);
    expect(await addRes.json()).toMatchObject({ rsvp: { status: "confirmed" } });

    // Removing on a cancelled event is 409 event_read_only.
    await t.db.update(event).set({ status: "cancelled" }).where(eq(event.id, ev.id));
    const cancelledRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: active.id },
    });
    expect(cancelledRes.status).toBe(409);
  });

  it("charges settledShareSek (not adhocFee) on closed total-mode admin one-off, reverses share on remove/refill, and skips ledger on member one-off", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const m1 = await makeMember(t.db);
    const m2 = await makeMember(t.db);
    const added = await makeMember(t.db);
    const replacer = await makeMember(t.db);

    const adminTotal = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: null,
        kind: "admin_oneoff",
        title: "Total Roster",
        format: "Open",
        startsAt: at(4),
        endsAt: at(6),
        location: "Hall A",
        capacity: 2,
        adhocFee: 200,
        adhocFeeMode: "total",
        maxGuestsPerMember: 0,
        rsvpCloseAt: at(2),
        allocationMode: "tiered",
        createdBy: admin.id,
      },
    );

    await send("PUT", `/events/${adminTotal.id}/rsvp`, m1.clerkUserId, { body: { guests: [] } });
    await send("PUT", `/events/${adminTotal.id}/rsvp`, m2.clerkUserId, { body: { guests: [] } });

    clock.set(at(2.5));
    await closeEvent(t.db, clock, adminTotal.id);

    // 200 / 2 = 100 kr settled share. m1 late-cancels (inside cutoff), freeing 1 spot (1/2 confirmed).
    clock.set(at(3));
    await send("POST", `/events/${adminTotal.id}/rsvp/late-cancel`, m1.clerkUserId, { body: {} });

    // Organizer adds `added` -> fills event to capacity 2/2, charges 100 kr (not 200), and refills m1 (reverses 100 kr).
    const addRes = await send("POST", `/events/${adminTotal.id}/roster/add`, admin.clerkUserId, {
      body: { memberId: added.id },
    });
    expect(addRes.status).toBe(200);
    const addedEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, added.id));
    expect(addedEntries.reduce((s, r) => s + r.amountSek, 0)).toBe(100);

    const m1AfterRefill = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, m1.id));
    expect(m1AfterRefill.reduce((s, r) => s + r.amountSek, 0)).toBe(0);
    const m1Notes = await t.db.select().from(notification).where(eq(notification.memberId, m1.id));
    expect(m1Notes.find((n) => n.title === "Spot refilled")?.body).toContain(
      "your 100 kr charge was reversed.",
    );

    // Organizer removes `added` -> reverses 100 kr charge; then adds `replacer` -> charged 100 kr.
    const remRes = await send("POST", `/events/${adminTotal.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: added.id },
    });
    expect(remRes.status).toBe(200);
    const afterRemove = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, added.id));
    expect(afterRemove.reduce((s, r) => s + r.amountSek, 0)).toBe(0);

    const addReplacer = await send(
      "POST",
      `/events/${adminTotal.id}/roster/add`,
      admin.clerkUserId,
      { body: { memberId: replacer.id } },
    );
    expect(addReplacer.status).toBe(200);
    const replacerEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, replacer.id));
    expect(replacerEntries.reduce((s, r) => s + r.amountSek, 0)).toBe(100);

    // Member total-mode one-off never touches ledger on organizer add.
    const organizer = await makeMember(t.db);
    const memberTotal = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: null,
        kind: "member_oneoff",
        title: "Member Total",
        format: "Open",
        startsAt: at(4),
        endsAt: at(6),
        location: "Hall A",
        capacity: 3,
        adhocFee: 200,
        adhocFeeMode: "total",
        maxGuestsPerMember: 0,
        rsvpCloseAt: at(2),
        allocationMode: "instant",
        createdBy: organizer.id,
      },
    );
    await closeEvent(t.db, clock, memberTotal.id);
    const memAdd = await send(
      "POST",
      `/events/${memberTotal.id}/roster/add`,
      organizer.clerkUserId,
      {
        body: { memberId: m1.id },
      },
    );
    expect(memAdd.status).toBe(200);
    expect(
      await t.db.select().from(ledgerEntry).where(eq(ledgerEntry.eventId, memberTotal.id)),
    ).toHaveLength(0);
  });

  it("removes a single guest on a closed paid event, reverses only that guest's charge, promotes waitlisted player, audits, and notifies host", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Coach" });
    const host = await makeMember(t.db, { displayName: "Host" });
    const waiter = await makeMember(t.db, { displayName: "Waiter" });

    // startsAt at T+10, cutoff 180m -> T+7, so close at T+2.5 is well before cutoff.
    const { ev } = await seedSeriesEvent(admin.id, {
      capacity: 3,
      adhocFee: 120,
      maxGuestsPerMember: 2,
      startsAt: at(10),
      rsvpCloseAt: at(2),
    });

    const hostPut = await send("PUT", `/events/${ev.id}/rsvp`, host.clerkUserId, {
      body: { guests: ["Guest A", "Guest B"] },
    });
    expect(hostPut.status).toBe(200);
    const hostRsvp = (
      await hostPut.json<{ rsvp: { id: string; guests: Array<{ id: string; name: string }> } }>()
    ).rsvp;
    const guestA = hostRsvp.guests[0]!;
    const guestB = hostRsvp.guests[1]!;

    // Close event -> host + Guest A + Guest B all confirmed (3/3), 3 charges of 120 kr = 360 kr.
    clock.set(at(2.5));
    await closeEvent(t.db, clock, ev.id);

    // Waiter late-RSVPs after close -> waitlisted because event is full.
    clock.set(at(3));
    const waiterRes = await send("PUT", `/events/${ev.id}/rsvp/late`, waiter.clerkUserId, {
      body: { guests: [] },
    });
    expect(waiterRes.status).toBe(200);
    expect(await waiterRes.json()).toMatchObject({ rsvp: { status: "waitlisted" } });

    const beforeEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, host.id));
    expect(beforeEntries.reduce((s, r) => s + r.amountSek, 0)).toBe(360);

    // Remove only Guest A.
    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: host.id, guestId: guestA.id },
    });
    expect(remRes.status).toBe(200);
    expect(await remRes.json()).toMatchObject({
      rsvp: {
        id: hostRsvp.id,
        status: "confirmed",
        guests: [{ id: guestB.id, name: "Guest B", status: "confirmed" }],
      },
    });

    // Host RSVP and Guest B remain confirmed; Guest A is cancelled.
    const [hostRow] = await t.db.select().from(rsvp).where(eq(rsvp.id, hostRsvp.id));
    expect(hostRow?.status).toBe("confirmed");
    const guestRows = await t.db.select().from(guest).where(eq(guest.rsvpId, hostRsvp.id));
    expect(guestRows.find((g) => g.id === guestA.id)?.status).toBe("cancelled");
    expect(guestRows.find((g) => g.id === guestA.id)?.cancelledAt).not.toBeNull();
    expect(guestRows.find((g) => g.id === guestB.id)?.status).toBe("confirmed");

    // Only Guest A's 120 kr charge is reversed; host (120) and Guest B (120) stay charged (240 net).
    const afterEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, host.id));
    expect(afterEntries.reduce((s, r) => s + r.amountSek, 0)).toBe(240);
    const guestACharge = afterEntries.find(
      (entry) => entry.kind === "charge" && entry.guestId === guestA.id,
    );
    const reversals = afterEntries.filter((entry) => entry.kind === "reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0]?.reversesEntryId).toBe(guestACharge?.id);

    // Waiter was promoted to confirmed (and charged 120 kr).
    const [waiterRow] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, waiter.id));
    expect(waiterRow?.status).toBe("confirmed");
    const waiterEntries = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, waiter.id));
    expect(waiterEntries.reduce((s, r) => s + r.amountSek, 0)).toBe(120);

    // Audit row written for event.roster_remove_guest.
    const audits = await t.db.select().from(auditLog).where(eq(auditLog.entityId, ev.id));
    const removeAudit = audits.find((a) => a.action === "event.roster_remove_guest");
    expect(removeAudit).toBeDefined();
    expect(removeAudit).toMatchObject({
      actorId: admin.id,
      action: "event.roster_remove_guest",
      entity: "event",
      entityId: ev.id,
    });
    expect(JSON.parse(removeAudit!.before!)).toEqual({
      memberId: host.id,
      guestId: guestA.id,
      status: "confirmed",
    });
    expect(JSON.parse(removeAudit!.after!)).toEqual({
      memberId: host.id,
      guestId: guestA.id,
      status: "cancelled",
    });

    // Host notified about the removed guest.
    const hostNotes = await t.db
      .select()
      .from(notification)
      .where(eq(notification.memberId, host.id));
    expect(hostNotes).toContainEqual(
      expect.objectContaining({
        category: "rsvp_status",
        title: "Guest removed from event",
        body: `An organizer removed your guest Guest A from ${ev.title}.`,
        link: `/events/${ev.shareSlug}`,
      }),
    );
  });

  it("removes a confirmed guest on a scheduled instant event and promotes the next waitlisted player", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db, { displayName: "Host" });
    const waiter = await makeMember(t.db, { displayName: "Waiter" });

    const { ev } = await seedSeriesEvent(admin.id, {
      capacity: 2,
      maxGuestsPerMember: 1,
      allocationMode: "instant",
    });

    const hostPut = await send("PUT", `/events/${ev.id}/rsvp`, host.clerkUserId, {
      body: { guests: ["Buddy"] },
    });
    const hostRsvp = (
      await hostPut.json<{ rsvp: { id: string; guests: Array<{ id: string; status: string }> } }>()
    ).rsvp;
    expect(hostRsvp.guests[0]?.status).toBe("confirmed");

    clock.advance(1_000);
    const waiterPut = await send("PUT", `/events/${ev.id}/rsvp`, waiter.clerkUserId, {
      body: { guests: [] },
    });
    expect(await waiterPut.json()).toMatchObject({ rsvp: { status: "waitlisted" } });

    const remRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: host.id, guestId: hostRsvp.guests[0]!.id },
    });
    expect(remRes.status).toBe(200);
    expect(await remRes.json()).toMatchObject({
      rsvp: { id: hostRsvp.id, status: "confirmed", guests: [] },
    });

    const [hostRow] = await t.db.select().from(rsvp).where(eq(rsvp.id, hostRsvp.id));
    expect(hostRow?.status).toBe("confirmed");
    const [waiterRow] = await t.db.select().from(rsvp).where(eq(rsvp.memberId, waiter.id));
    expect(waiterRow?.status).toBe("confirmed");
    expect(await t.db.select().from(ledgerEntry)).toHaveLength(0);
  });

  it("enforces guards and validation for guest removal (403, 404 guest_not_found, 400 invalid_body)", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const plain = await makeMember(t.db, { displayName: "Plain" });
    const host = await makeMember(t.db, { displayName: "Host" });
    const other = await makeMember(t.db, { displayName: "Other" });

    const { ev } = await seedSeriesEvent(admin.id, {
      capacity: 4,
      maxGuestsPerMember: 1,
      allocationMode: "instant",
    });

    const hostPut = await send("PUT", `/events/${ev.id}/rsvp`, host.clerkUserId, {
      body: { guests: ["Buddy"] },
    });
    const buddyId = (await hostPut.json<{ rsvp: { guests: Array<{ id: string }> } }>()).rsvp
      .guests[0]!.id;
    await send("PUT", `/events/${ev.id}/rsvp`, other.clerkUserId, { body: { guests: [] } });

    // Non-organizer gets 403.
    const forbidden = await send("POST", `/events/${ev.id}/roster/remove`, plain.clerkUserId, {
      body: { memberId: host.id, guestId: buddyId },
    });
    expect(forbidden.status).toBe(403);

    // Wrong memberId/guestId pair gets 404 guest_not_found.
    const wrongHost = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: other.id, guestId: buddyId },
    });
    expect(wrongHost.status).toBe(404);
    expect(await wrongHost.json()).toMatchObject({ error: "guest_not_found" });

    // Empty, blank, non-string guestId or unknown keys get 400 invalid_body.
    for (const badBody of [
      { memberId: host.id, guestId: "" },
      { memberId: host.id, guestId: "   " },
      { memberId: host.id, guestId: 123 },
      { memberId: host.id, guestId: null },
      { memberId: host.id, guestId: buddyId, extra: true },
    ]) {
      const badRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
        body: badBody,
      });
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toMatchObject({ error: "invalid_body" });
    }

    // First valid remove succeeds; removing the already-cancelled guest again gets 404 guest_not_found.
    const ok = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: host.id, guestId: buddyId },
    });
    expect(ok.status).toBe(200);

    const alreadyCancelled = await send(
      "POST",
      `/events/${ev.id}/roster/remove`,
      admin.clerkUserId,
      { body: { memberId: host.id, guestId: buddyId } },
    );
    expect(alreadyCancelled.status).toBe(404);
    expect(await alreadyCancelled.json()).toMatchObject({ error: "guest_not_found" });
  });
});
