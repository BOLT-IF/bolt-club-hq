import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  bookingAction,
  clubSettings,
  event,
  guest,
  notification,
  rsvp,
  series,
  term,
} from "../../../db/schema";
import { runAttendanceAlertTick } from "../attendance/alert-tick";
import attendanceRoutes from "../attendance/routes";
import { FixedClock } from "../core/clock";
import { configureRequestDeps, contextMiddleware } from "../core/context";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import rosterLinkRoutes from "../events/roster-link";
import { createLedgerService } from "../ledger/service";
import { requestIdMiddleware } from "../ops/logging";
import { configureClerkErase } from "../privacy/clerk";
import { eraseMember } from "../privacy/erasure";
import { exportMemberData } from "../privacy/export";
import termRoutes from "../terms/routes";
import {
  createTestDatabase,
  migrationFiles,
  migrationStatements,
  type TestDatabase,
} from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePrepaid, FakePublishOg } from "../test-support/fakes";
import type { AppEnv } from "../types";
import { realRsvpCancel } from "./cancel";
import { claimSpot } from "./claim";
import { closeEvent, closeEventLocked } from "./close";
import { BOOKING_CONTRACT_HEADER } from "./contracts";
import { configureRsvpDeps } from "./deps";
import { cancelEvent } from "./eventchange";
import { reconcilePaidOffers } from "./offers";
import { countConfirmedSpots } from "./organizer-preview";
import { inventoryPaidEvents } from "./policy";
import { loadRoster } from "./roster";
import rsvpRoutes from "./routes";

const NOW = "2027-06-01T10:00:00Z";
const HOUR = 3_600_000;
const at = (hours: number) => new Date(new Date(NOW).getTime() + hours * HOUR);
const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

function readBaseUrl(): string {
  const fromEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.DATABASE_URL;
  return fromEnv ?? "postgres://postgres:postgres@localhost:5432/club_test";
}

describe("S16.1 independent guests & 0018 migration (C01, C05)", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let prepaid: FakePrepaid;
  let og: FakePublishOg;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => clock.now().getTime() }))
      .use("*", contextMiddleware())
      .route("/", rsvpRoutes)
      .route("/", attendanceRoutes)
      .route("/", rosterLinkRoutes)
      .route("/", termRoutes);

  const send = (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    clerkUserId: string,
    opts: { body?: unknown; key?: string; contract?: string | null } = {},
  ) => {
    const headers: Record<string, string> = {
      [TEST_IDENTITY_HEADER]: clerkUserId,
    };
    if (opts.contract !== null) {
      headers[BOOKING_CONTRACT_HEADER] = opts.contract ?? "2";
    }
    if (method !== "GET") {
      headers["Idempotency-Key"] = opts.key ?? `s16-1-${String(++keySeq)}`;
    }
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    return app().request(path, init, testEnv);
  };

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
    prepaid = new FakePrepaid();
    og = new FakePublishOg();
    keySeq = 0;
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", autoPromoteCutoffMin: 180 })
      .onConflictDoNothing();
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => og });
    configureRsvpDeps({ prepaid: () => prepaid });
  });

  afterEach(async () => {
    await t.close();
  });

  it("C05 populated upgrade & reconciliation: 0018 preserves counts, balances, receipts, attendance, and erased hosts", async () => {
    const baseUrl = readBaseUrl();
    const dbName = `club_mig18_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Client({ connectionString: baseUrl });
    await admin.connect();
    await admin.query(`create database "${dbName}"`);
    await admin.end();

    const url = new URL(baseUrl);
    url.pathname = `/${dbName}`;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 5 });

    try {
      const files = migrationFiles();
      const preFiles = files.filter(
        (f) => f <= "../../../db/migrations/0017_series_access_mode.sql",
      );
      expect(preFiles.length).toBe(18);
      for (const file of preFiles) {
        for (const stmt of migrationStatements(file)) {
          await pool.query(stmt);
        }
      }

      // Seed members (including an erased account), term, series, events (scheduled, closed, completed)
      await pool.query(`
        insert into member (id, clerk_user_id, email, display_name, payment_ref, role, status) values
          ('m_adm', 'clk_adm', 'adm@example.com', 'Admin', 'BC-ADM', 'admin', 'active'),
          ('m_h1', 'clk_h1', 'h1@example.com', 'Host One', 'BC-H1', 'member', 'active'),
          ('m_h2', 'clk_h2', 'h2@example.com', 'Host Two', 'BC-H2', 'member', 'active'),
          ('m_erased', 'erased:m_erased', null, 'Former member #m_erased', 'ERASED-m_erased', 'member', 'erased')
      `);
      await pool.query(`
        insert into term (id, name, starts_on, ends_on, status)
        values ('trm_1', 'Spring 2027', '2027-01-01', '2027-06-30', 'active')
      `);
      await pool.query(`
        insert into series (id, term_id, name, format, weekday, start_time, duration_min, capacity, pass_price, adhoc_fee, share_slug, pass_cap)
        values ('ser_1', 'trm_1', 'Thursday', 'Open', 4, '18:00', 90, 12, 1000, 100, 'ser-1', 12)
      `);
      await pool.query(`
        insert into event (id, series_id, kind, created_by, title, format, starts_at, ends_at, capacity, adhoc_fee, rsvp_close_at, allocation_mode, status, closed_processed_at, share_slug, booking_policy) values
          ('e_sched', 'ser_1', 'series', 'm_adm', 'Sched', 'Open', '2027-06-10T18:00:00Z', '2027-06-10T19:30:00Z', 8, 100, '2027-06-09T18:00:00Z', 'tiered', 'scheduled', null, 'e-sched', 'legacy'),
          ('e_closed', null, 'admin_oneoff', 'm_adm', 'Closed', 'Open', '2027-06-05T18:00:00Z', '2027-06-05T19:30:00Z', 8, 100, '2027-06-04T18:00:00Z', 'tiered', 'closed', '2027-06-04T18:00:00Z', 'e-closed', 'v2'),
          ('e_done', null, 'admin_oneoff', 'm_adm', 'Done', 'Open', '2027-05-05T18:00:00Z', '2027-05-05T19:30:00Z', 8, 100, '2027-05-04T18:00:00Z', 'tiered', 'completed', '2027-05-04T18:00:00Z', 'e-done', 'legacy')
      `);

      await pool.query(`
        insert into rsvp (id, event_id, member_id, status, tier, requested_at, confirmed_at, attendance) values
          ('r_sched_1', 'e_sched', 'm_h1', 'requested', 2, '2027-06-01T10:00:00Z', null, 'unknown'),
          ('r_closed_1', 'e_closed', 'm_h1', 'confirmed', 2, '2027-06-01T10:00:00Z', '2027-06-04T18:00:00Z', 'unknown'),
          ('r_closed_2', 'e_closed', 'm_h2', 'confirmed', 2, '2027-06-01T10:05:00Z', '2027-06-04T18:00:00Z', 'unknown'),
          ('r_done_1', 'e_done', 'm_h1', 'confirmed', 2, '2027-05-01T10:00:00Z', '2027-05-04T18:00:00Z', 'attended'),
          ('r_done_erased', 'e_done', 'm_erased', 'confirmed', 2, '2027-05-01T10:01:00Z', '2027-05-04T18:00:00Z', 'no_show')
      `);

      await pool.query(`
        insert into ledger_entry (id, member_id, kind, amount_sek, reason, event_id, reverses_entry_id, note, created_by, idempotency_key) values
          ('led_1', 'm_h1', 'charge', 100, 'adhoc', 'e_done', null, 'done', 'm_adm', 'k_led_1'),
          ('led_2', 'm_h1', 'charge', 100, 'guest', 'e_done', null, 'done guest', 'm_adm', 'k_led_2'),
          ('led_3', 'm_h1', 'payment', -200, 'manual', null, null, 'paid', 'm_adm', 'k_led_3'),
          ('led_4', 'm_h2', 'charge', 100, 'guest', 'e_closed', null, 'late guest', 'm_adm', 'k_led_4'),
          ('led_5', 'm_erased', 'charge', 100, 'guest', 'e_done', null, 'erased guest', 'm_adm', 'k_led_5'),
          ('led_6', 'm_erased', 'reversal', -100, 'manual', 'e_done', 'led_5', 'waived', 'm_adm', 'k_led_6')
      `);

      await pool.query(`
        insert into guest (id, rsvp_id, name, status, tier, requested_at, cancelled_at, refilled, attendance, first_late_cancelled_at, offer_id, active_charge_entry_id) values
          ('g_cancelled', 'r_sched_1', 'Cancelled G', 'cancelled', 3, '2027-06-01T10:01:00Z', '2027-06-01T10:02:00Z', false, 'unknown', null, null, null),
          ('g_late', 'r_closed_2', 'Late G', 'late_cancelled', 3, '2027-06-01T10:06:00Z', '2027-06-04T19:00:00Z', false, 'unknown', '2027-06-04T19:00:00Z', null, null),
          ('g_wait', 'r_closed_1', 'Wait G', 'waitlisted', 3, '2027-06-01T10:07:00Z', null, false, 'unknown', null, null, null),
          ('g_offer', 'r_closed_2', 'Offer G', 'offered', 3, '2027-06-01T10:08:00Z', null, false, 'unknown', null, 'off_mig_1', null),
          ('g_conf', 'r_done_1', 'Conf G', 'confirmed', 3, '2027-05-01T10:02:00Z', null, false, 'attended', null, null, 'led_2'),
          ('g_erased', 'r_done_erased', 'Guest', 'confirmed', 3, '2027-05-01T10:03:00Z', null, false, 'no_show', null, null, 'led_5')
      `);

      await pool.query(`
        insert into receipt_number_seq (year, last_seq) values (2027, 1);
        insert into receipt (id, number, member_id, period_kind, period_key, period_label, issued_at, issued_by, status, payer_name, recipient_snapshot, lines, total_sek, layout_version, idempotency_key)
        values (
          'rcp_1', '2027-0001', 'm_h1', 'calendar_year', '2027', '2027', '2027-05-20T10:00:00Z', 'm_adm',
          'active', 'Host One', '{"orgName":"BOLT"}'::jsonb, '[{"label":"Badmintonspel","amountSek":200}]'::jsonb,
          200, 2, 'rcp-key-1'
        );
        insert into receipt_entry (receipt_id, ledger_entry_id, amount_sek, active) values
          ('rcp_1', 'led_1', 100, true),
          ('rcp_1', 'led_2', 100, true);
      `);

      // Snapshot pre-migration state
      const preExpected = await pool.query<{
        id: string;
        rsvp_id: string;
        event_id: string;
        host_member_id: string;
        status: string;
        attendance: string;
      }>(`
        select g.id, g.rsvp_id, r.event_id, r.member_id as host_member_id, g.status, g.attendance
        from guest g join rsvp r on r.id = g.rsvp_id
        order by g.id
      `);
      const preBalances = await pool.query<{ member_id: string; balance: string }>(
        `select member_id, sum(amount_sek)::text as balance from ledger_entry group by member_id order by member_id`,
      );
      const preReceipts = await pool.query<{ id: string; total_sek: number; entry_sum: string }>(
        `select r.id, r.total_sek, sum(re.amount_sek)::text as entry_sum from receipt r join receipt_entry re on re.receipt_id = r.id group by r.id order by r.id`,
      );

      // Apply 0018_independent_guests.sql
      const mig18 = files.find((f) => f.endsWith("0018_independent_guests.sql"));
      expect(mig18, "0018_independent_guests.sql must exist").toBeDefined();
      for (const stmt of migrationStatements(mig18!)) {
        await pool.query(stmt);
      }

      // Assert 100% parity
      const postGuests = await pool.query<{
        id: string;
        rsvp_id: string | null;
        event_id: string;
        host_member_id: string;
        status: string;
        attendance: string;
      }>(`select id, rsvp_id, event_id, host_member_id, status, attendance from guest order by id`);
      expect(postGuests.rows).toEqual(preExpected.rows);

      const postBalances = await pool.query<{ member_id: string; balance: string }>(
        `select member_id, sum(amount_sek)::text as balance from ledger_entry group by member_id order by member_id`,
      );
      expect(postBalances.rows).toEqual(preBalances.rows);

      const postReceipts = await pool.query<{ id: string; total_sek: number; entry_sum: string }>(
        `select r.id, r.total_sek, sum(re.amount_sek)::text as entry_sum from receipt r join receipt_entry re on re.receipt_id = r.id group by r.id order by r.id`,
      );
      expect(postReceipts.rows).toEqual(preReceipts.rows);
    } finally {
      await pool.end();
      const cleanup = new pg.Client({ connectionString: baseUrl });
      await cleanup.connect();
      await cleanup.query(`drop database if exists "${dbName}" with (force)`);
      await cleanup.end();
    }
  });

  it("C05 old + new guest writers and rollback drill: old SQL trigger & INNER JOIN readers stay compatible", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const host = await makeMember(t.db, { displayName: "Host Writer" });
    const ev = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Writer Compat",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        capacity: 6,
        adhocFee: 100,
        rsvpCloseAt: at(24),
        allocationMode: "tiered",
      },
    );
    await t.db.insert(rsvp).values({
      id: "rsv_compat",
      eventId: ev.id,
      memberId: host.id,
      status: "confirmed",
      tier: 2,
      requestedAt: at(1),
      confirmedAt: at(1),
    });

    // Old writer SQL (omitting event_id and host_member_id)
    await t.db.execute(sql`
      insert into guest (id, rsvp_id, name, status, tier, requested_at)
      values ('gst_old_writer', 'rsv_compat', 'Old Writer Guest', 'confirmed', 3, ${at(2)})
    `);
    // New writer Drizzle insert
    await t.db.insert(guest).values({
      id: "gst_new_writer",
      rsvpId: "rsv_compat",
      eventId: ev.id,
      hostMemberId: host.id,
      name: "New Writer Guest",
      status: "confirmed",
      tier: 3,
      requestedAt: at(3),
    });

    const rows = await t.db.execute<{
      id: string;
      rsvp_id: string | null;
      event_id: string;
      host_member_id: string;
    }>(sql`
      select g.id, g.rsvp_id, g.event_id, g.host_member_id
      from guest g
      inner join rsvp r on r.id = g.rsvp_id
      where r.event_id = ${ev.id}
      order by g.id
    `);
    expect(rows.rows).toEqual([
      {
        id: "gst_new_writer",
        rsvp_id: "rsv_compat",
        event_id: ev.id,
        host_member_id: host.id,
      },
      {
        id: "gst_old_writer",
        rsvp_id: "rsv_compat",
        event_id: ev.id,
        host_member_id: host.id,
      },
    ]);

    // Rollback drill: pre-S16.1-style update scoped by rsvp_id works cleanly.
    await t.db.execute(sql`
      update guest set status = 'cancelled' where rsvp_id = 'rsv_compat' and id = 'gst_old_writer'
    `);
    const [afterOldCancel] = await t.db
      .select({ status: guest.status })
      .from(guest)
      .where(eq(guest.id, "gst_old_writer"));
    expect(afterOldCancel?.status).toBe("cancelled");
  });

  it("C01 absent payer + playing payer across roster, attendees, roster-link, attendance, alert tick, /me/attendance, recurrence, privacy, cancel, and policy", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin A" });
    const absentPayer = await makeMember(t.db, { displayName: "Absent Payer" });
    const playingPayer = await makeMember(t.db, { displayName: "Playing Payer" });
    const regularMember = await makeMember(t.db, { displayName: "Regular Member" });

    // 1. Series + occurrence for recurrence check and closed v2 event for consumer checks.
    const [trm] = await t.db
      .insert(term)
      .values({
        id: "trm_c01",
        name: "Autumn 2027",
        startsOn: "2027-01-01",
        endsOn: "2027-12-31",
        status: "active",
      })
      .returning();
    await t.db.insert(series).values({
      id: "ser_c01",
      termId: trm!.id,
      name: "Friday Club",
      format: "Open",
      weekday: 5,
      startTime: "18:00",
      durationMin: 90,
      capacity: 6,
      passPrice: 1200,
      adhocFee: 100,
      shareSlug: "ser-c01",
      passCap: 6,
    });
    const occEv = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: "ser_c01",
        kind: "series",
        createdBy: admin.id,
        title: "Series Occurrence",
        format: "Open",
        startsAt: at(72),
        endsAt: at(74),
        capacity: 6,
        adhocFee: 100,
        maxGuestsPerMember: 1,
        rsvpCloseAt: at(48),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );

    // Seed 2 confirmed independent guests on occEv (only 1 RSVP) -> 3 confirmed total -> PATCH capacity=2 blocked.
    await t.db.insert(rsvp).values({
      id: "rsv_occ_play",
      eventId: occEv.id,
      memberId: playingPayer.id,
      status: "confirmed",
      tier: 1,
      requestedAt: at(1),
      confirmedAt: at(1),
    });
    await t.db.insert(guest).values([
      {
        id: "gst_occ_abs",
        rsvpId: null,
        eventId: occEv.id,
        hostMemberId: absentPayer.id,
        name: "Occ Absent Guest",
        status: "confirmed",
        tier: 3,
        requestedAt: at(2),
      },
      {
        id: "gst_occ_play",
        rsvpId: null,
        eventId: occEv.id,
        hostMemberId: playingPayer.id,
        name: "Occ Playing Guest",
        status: "confirmed",
        tier: 3,
        requestedAt: at(3),
      },
    ]);

    const occCapRes = await send(
      "PATCH",
      `/series/ser_c01/occurrences/${occEv.id}`,
      admin.clerkUserId,
      { body: { capacity: 2 } },
    );
    expect(occCapRes.status).toBe(409);
    expect(await occCapRes.json()).toMatchObject({
      error: "capacity_below_confirmed",
      confirmedCount: 3,
    });

    // 2. Closed v2 event with playingPayer (RSVP + linked guest + independent guest) & absentPayer (independent guest only).
    const closedEv = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Closed Court",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        capacity: 6,
        adhocFee: 100,
        maxGuestsPerMember: 1,
        rsvpCloseAt: at(-2),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );
    await t.db
      .update(event)
      .set({ status: "closed", closedProcessedAt: at(-2) })
      .where(eq(event.id, closedEv.id));

    await t.db.insert(rsvp).values({
      id: "rsv_closed_play",
      eventId: closedEv.id,
      memberId: playingPayer.id,
      status: "confirmed",
      tier: 2,
      requestedAt: at(-5),
      confirmedAt: at(-2),
    });
    await t.db.insert(guest).values([
      {
        id: "gst_closed_linked",
        rsvpId: "rsv_closed_play",
        eventId: closedEv.id,
        hostMemberId: playingPayer.id,
        name: "Linked Lena",
        status: "confirmed",
        tier: 3,
        requestedAt: at(-4),
      },
      {
        id: "gst_closed_ind_abs",
        rsvpId: null,
        eventId: closedEv.id,
        hostMemberId: absentPayer.id,
        name: "Indep Ivan",
        status: "confirmed",
        tier: 3,
        requestedAt: at(-3),
      },
      {
        id: "gst_closed_ind_play",
        rsvpId: null,
        eventId: closedEv.id,
        hostMemberId: playingPayer.id,
        name: "Indep Petra",
        status: "confirmed",
        tier: 3,
        requestedAt: at(-2),
      },
    ]);

    // loadRoster & countConfirmedSpots count all 4 confirmed seats once
    const rosterCheck = await t.db.transaction(async (tx) => {
      const r = await loadRoster(tx, closedEv);
      const count = await countConfirmedSpots(tx, closedEv.id);
      return { confirmed: r.roster.confirmed.length, count };
    });
    expect(rosterCheck).toEqual({ confirmed: 4, count: 4 });

    // postclose freeSpots = 6 - 4 = 2
    const postcloseRes = await send(
      "GET",
      `/events/${closedEv.id}/rsvp/postclose`,
      regularMember.clerkUserId,
    );
    expect(postcloseRes.status).toBe(200);
    expect(await postcloseRes.json()).toMatchObject({ freeSpots: 2 });

    // GET /events/:id/attendees: organizer sees IDs in independentGuests; member sees no IDs; zero guest name leak
    const attOrgRes = await send("GET", `/events/${closedEv.id}/attendees`, admin.clerkUserId);
    expect(attOrgRes.status).toBe(200);
    const attOrgBody = await attOrgRes.json<{
      attendees: Array<{ memberId: string; guests: Array<{ id?: string }> }>;
      independentGuests: Array<{
        id?: string;
        hostMemberId: string;
        hostDisplayName: string;
        status: string;
        requestedAt: string;
      }>;
    }>();
    expect(attOrgBody.attendees).toHaveLength(1);
    expect(attOrgBody.attendees[0]!.guests).toHaveLength(1);
    expect(attOrgBody.independentGuests).toEqual([
      {
        id: "gst_closed_ind_abs",
        hostMemberId: absentPayer.id,
        hostDisplayName: "Absent Payer",
        status: "confirmed",
        requestedAt: at(-3).toISOString(),
      },
      {
        id: "gst_closed_ind_play",
        hostMemberId: playingPayer.id,
        hostDisplayName: "Playing Payer",
        status: "confirmed",
        requestedAt: at(-2).toISOString(),
      },
    ]);

    const attMemRes = await send(
      "GET",
      `/events/${closedEv.id}/attendees`,
      regularMember.clerkUserId,
    );
    expect(attMemRes.status).toBe(200);
    const attMemText = await attMemRes.text();
    expect(attMemText).not.toContain("Indep Ivan");
    expect(attMemText).not.toContain("Indep Petra");
    expect(attMemText).not.toContain("Linked Lena");
    const attMemBody = JSON.parse(attMemText) as {
      independentGuests: Array<{ id?: string; hostMemberId: string }>;
    };
    expect(attMemBody.independentGuests).toHaveLength(2);
    expect(attMemBody.independentGuests.every((g) => g.id === undefined)).toBe(true);

    // GET /events/:id/roster-link includes both independent guests
    const linkRes = await send("GET", `/events/${closedEv.id}/roster-link`, admin.clerkUserId);
    expect(linkRes.status).toBe(200);
    const linkBody = await linkRes.json<{
      players: Array<{ name: string; guest: boolean }>;
      textList: string;
    }>();
    expect(linkBody.players.map((p) => p.name)).toContain("Indep Ivan");
    expect(linkBody.players.map((p) => p.name)).toContain("Indep Petra");
    expect(linkBody.textList).toContain("Indep Ivan");
    expect(linkBody.textList).toContain("Indep Petra");

    // GET /events/:id/attendance & PUT /events/:id/attendance (including replay)
    const getAttRes = await send("GET", `/events/${closedEv.id}/attendance`, admin.clerkUserId);
    expect(getAttRes.status).toBe(200);
    const getAttBody = await getAttRes.json<{
      attendees: Array<{
        kind: string;
        id: string;
        rsvpId?: string;
        hostMemberId?: string;
        isIndependent?: boolean;
      }>;
    }>();
    const indAttAbs = getAttBody.attendees.find((a) => a.id === "gst_closed_ind_abs");
    const indAttPlay = getAttBody.attendees.find((a) => a.id === "gst_closed_ind_play");
    expect(indAttAbs).toMatchObject({
      kind: "guest",
      hostMemberId: absentPayer.id,
      isIndependent: true,
    });
    expect(indAttAbs?.rsvpId).toBeUndefined();
    expect(indAttPlay).toMatchObject({
      kind: "guest",
      hostMemberId: playingPayer.id,
      isIndependent: true,
    });

    const attKey = "att-replay-key-1";
    const putAttRes1 = await send("PUT", `/events/${closedEv.id}/attendance`, admin.clerkUserId, {
      key: attKey,
      body: {
        rsvps: [{ id: "rsv_closed_play", attendance: "attended" }],
        guests: [
          { id: "gst_closed_ind_abs", attendance: "no_show" },
          { id: "gst_closed_ind_play", attendance: "attended" },
        ],
      },
    });
    expect(putAttRes1.status).toBe(200);
    const putAttRes2 = await send("PUT", `/events/${closedEv.id}/attendance`, admin.clerkUserId, {
      key: attKey,
      body: {
        rsvps: [{ id: "rsv_closed_play", attendance: "attended" }],
        guests: [
          { id: "gst_closed_ind_abs", attendance: "no_show" },
          { id: "gst_closed_ind_play", attendance: "attended" },
        ],
      },
    });
    expect(putAttRes2.status).toBe(200);
    expect(putAttRes2.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await putAttRes2.json()).toEqual(await putAttRes1.json());

    // runAttendanceAlertTick fires when ONLY unmarked attendee is an independent guest (zero RSVPs)
    const alertEv = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Unmarked Ind Guest Event",
        format: "Open",
        startsAt: at(-30),
        endsAt: at(-28),
        capacity: 4,
        adhocFee: 0,
        rsvpCloseAt: at(-32),
        allocationMode: "tiered",
      },
    );
    await t.db.insert(guest).values({
      id: "gst_alert_only",
      rsvpId: null,
      eventId: alertEv.id,
      hostMemberId: absentPayer.id,
      name: "Unmarked Ind",
      status: "confirmed",
      tier: 3,
      requestedAt: at(-31),
      attendance: "unknown",
    });
    await runAttendanceAlertTick({ db: t.db, clock, now: clock.now() });
    const alertNotifs = await t.db
      .select()
      .from(notification)
      .where(eq(notification.idempotencyKey, `attendance-unmarked:${alertEv.id}:${admin.id}`));
    expect(alertNotifs).toHaveLength(1);

    // GET /me/attendance for absent payer (no RSVPs, no ledger entries on closedEv -> must not hit early return!)
    const meAbsRes = await send("GET", "/me/attendance", absentPayer.clerkUserId);
    expect(meAbsRes.status).toBe(200);
    const meAbsBody = await meAbsRes.json<{
      items: Array<{
        eventId: string;
        rsvp: unknown;
        guests: Array<{ id: string; isIndependent?: boolean }>;
        why: string;
      }>;
    }>();
    const closedItemAbs = meAbsBody.items.find((i) => i.eventId === closedEv.id);
    expect(closedItemAbs).toBeDefined();
    expect(closedItemAbs?.rsvp).toBeNull();
    expect(
      closedItemAbs?.guests.map((g) => ({ id: g.id, isIndependent: g.isIndependent })),
    ).toEqual([{ id: "gst_closed_ind_abs", isIndependent: true }]);
    expect(closedItemAbs?.why).toBe("Guest recorded — no charge.");

    // GET /me/attendance for playing payer includes both linked (isIndependent: false) and independent (isIndependent: true)
    const mePlayRes = await send("GET", "/me/attendance", playingPayer.clerkUserId);
    expect(mePlayRes.status).toBe(200);
    const mePlayBody = await mePlayRes.json<{
      items: Array<{
        eventId: string;
        guests: Array<{ id: string; isIndependent?: boolean }>;
      }>;
    }>();
    const closedItemPlay = mePlayBody.items.find((i) => i.eventId === closedEv.id);
    expect(
      closedItemPlay?.guests.map((g) => ({ id: g.id, isIndependent: g.isIndependent })),
    ).toEqual([
      { id: "gst_closed_linked", isIndependent: false },
      { id: "gst_closed_ind_play", isIndependent: true },
    ]);

    // exportMemberData includes independent guests for absentPayer with eventId & hostMemberId
    const exported = await exportMemberData(t.db, clock, absentPayer.id);
    expect(exported?.guests.map((g) => g.id)).toContain("gst_closed_ind_abs");
    const exportedInd = exported?.guests.find((g) => g.id === "gst_closed_ind_abs");
    expect(exportedInd).toMatchObject({
      eventId: closedEv.id,
      hostMemberId: absentPayer.id,
      rsvpId: null,
    });

    // policy.ts: legacy event with only an independent guest and zero RSVPs is protected
    const legacyGuestOnly = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Legacy Guest Only",
        format: "Open",
        startsAt: at(100),
        endsAt: at(102),
        capacity: 6,
        adhocFee: 100,
        rsvpCloseAt: at(90),
        allocationMode: "tiered",
        bookingPolicy: "legacy",
      },
    );
    await t.db.insert(guest).values({
      id: "gst_legacy_prot",
      rsvpId: null,
      eventId: legacyGuestOnly.id,
      hostMemberId: absentPayer.id,
      name: "Legacy Ind",
      status: "confirmed",
      tier: 3,
      requestedAt: at(1),
    });
    const inv = await inventoryPaidEvents(t.db, clock);
    expect(inv.protected.map((e) => e.id)).toContain(legacyGuestOnly.id);
    expect(inv.eligibleForV2.map((e) => e.id)).not.toContain(legacyGuestOnly.id);

    // realRsvpCancel cancels future independent guests on closed v2 event & offers vacancy + eraseMember scrubs name
    const waiter = await makeMember(t.db, { displayName: "Waiter W" });
    await t.db.insert(rsvp).values({
      id: "rsv_closed_wait",
      eventId: closedEv.id,
      memberId: waiter.id,
      status: "waitlisted",
      tier: 2,
      requestedAt: at(-1),
    });
    await realRsvpCancel.cancelFutureRsvps({
      db: t.db,
      clock,
      memberId: absentPayer.id,
      at: clock.now(),
      idempotencyKey: "exit-absent-1",
    });
    const [afterExitGuest] = await t.db
      .select()
      .from(guest)
      .where(eq(guest.id, "gst_closed_ind_abs"));
    expect(afterExitGuest?.status).toBe("late_cancelled");
    expect(afterExitGuest?.firstLateCancelledAt).not.toBeNull();
    const [waiterAfterExit] = await t.db.select().from(rsvp).where(eq(rsvp.id, "rsv_closed_wait"));
    expect(waiterAfterExit?.status).toBe("offered");

    configureClerkErase({ deleteUser: () => Promise.resolve() });
    const eraseRes = await eraseMember(t.db, clock, testEnv, {
      targetId: absentPayer.id,
      actor: { id: admin.id, role: "admin", status: "active", seriesIds: [] },
    });
    expect(eraseRes.ok).toBe(true);
    const [scrubbed] = await t.db.select().from(guest).where(eq(guest.id, "gst_closed_ind_abs"));
    expect(scrubbed?.name).toBe("Guest");
  });

  it("C01 protection from pre-close allocation, automatic bumping, guest claims, and host edits/removals", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin B" });
    const absentPayer = await makeMember(t.db, { displayName: "Absent Close Payer" });
    const playingPayer = await makeMember(t.db, { displayName: "Playing Close Payer" });
    const member2 = await makeMember(t.db, { displayName: "Member Two" });

    // 1. closeEventLocked: total-mode scheduled event, capacity 2, 1 confirmed independent guest + 2 requested RSVPs
    const schedEv = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Close Split",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        capacity: 2,
        adhocFee: 200,
        adhocFeeMode: "total",
        maxGuestsPerMember: 1,
        rsvpCloseAt: at(-1),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );
    await t.db.insert(rsvp).values([
      {
        id: "r_close_1",
        eventId: schedEv.id,
        memberId: playingPayer.id,
        status: "requested",
        tier: 2,
        requestedAt: at(-5),
      },
      {
        id: "r_close_2",
        eventId: schedEv.id,
        memberId: member2.id,
        status: "requested",
        tier: 2,
        requestedAt: at(-4),
      },
    ]);
    await t.db.insert(guest).values({
      id: "gst_close_ind",
      rsvpId: null,
      eventId: schedEv.id,
      hostMemberId: absentPayer.id,
      name: "Already Indep",
      status: "confirmed",
      tier: 3,
      requestedAt: at(-6),
    });

    const closedRow = await t.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(event).where(eq(event.id, schedEv.id)).for("update");
      return closeEventLocked(tx, clock, locked!);
    });
    expect(closedRow?.status).toBe("closed");
    expect(closedRow?.settledShareSek).toBe(100); // 200 / 2 confirmed (1 member + 1 independent guest)
    const [gCloseAfter] = await t.db.select().from(guest).where(eq(guest.id, "gst_close_ind"));
    expect(gCloseAfter?.status).toBe("confirmed");
    expect(gCloseAfter?.activeChargeEntryId).not.toBeNull();
    const [r1After] = await t.db.select().from(rsvp).where(eq(rsvp.id, "r_close_1"));
    const [r2After] = await t.db.select().from(rsvp).where(eq(rsvp.id, "r_close_2"));
    expect(r1After?.status).toBe("confirmed");
    expect(r2After?.status).toBe("waitlisted");

    // Independent guest charges are never double-charged if activeChargeEntryId was already set
    const ledger = createLedgerService({ db: t.db, clock });
    expect(await ledger.balance(absentPayer.id)).toBe(100);

    // 2. Capacity reduction: independent guests are NEVER bumped, and reducing below independent count returns 409
    const capEv = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Cap Guard",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        capacity: 3,
        adhocFee: 100,
        maxGuestsPerMember: 1,
        rsvpCloseAt: at(-2),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );
    await t.db
      .update(event)
      .set({ status: "closed", closedProcessedAt: at(-2) })
      .where(eq(event.id, capEv.id));
    await t.db.insert(rsvp).values({
      id: "r_cap_play",
      eventId: capEv.id,
      memberId: playingPayer.id,
      status: "confirmed",
      tier: 2,
      requestedAt: at(-5),
      confirmedAt: at(-2),
    });
    await t.db.insert(guest).values([
      {
        id: "gst_cap_ind_1",
        rsvpId: null,
        eventId: capEv.id,
        hostMemberId: absentPayer.id,
        name: "Ind One",
        status: "confirmed",
        tier: 3,
        requestedAt: at(-4),
      },
      {
        id: "gst_cap_ind_2",
        rsvpId: null,
        eventId: capEv.id,
        hostMemberId: playingPayer.id,
        name: "Ind Two",
        status: "confirmed",
        tier: 3,
        requestedAt: at(-3),
      },
    ]);

    // Preview cut 3 -> 2: bumps playingPayer (NOT independent guests)
    const prev2 = await send("POST", `/events/${capEv.id}/capacity/preview`, admin.clerkUserId, {
      body: { capacity: 2 },
    });
    expect(prev2.status).toBe(200);
    const prev2Body = await prev2.json<{
      preview: {
        blockedByIndependentGuests: boolean;
        independentGuestCount: number;
        bumpedSeats: Array<{ seatId: string }>;
        expected: unknown;
      };
    }>();
    expect(prev2Body.preview.blockedByIndependentGuests).toBe(false);
    expect(prev2Body.preview.independentGuestCount).toBe(2);
    expect(prev2Body.preview.bumpedSeats.map((s) => s.seatId)).toEqual(["r_cap_play"]);

    // Preview cut 3 -> 1 (< 2 independent guests): blockedByIndependentGuests = true; apply -> 409 independent_guest_blocks_reduction
    const prev1 = await send("POST", `/events/${capEv.id}/capacity/preview`, admin.clerkUserId, {
      body: { capacity: 1 },
    });
    expect(prev1.status).toBe(200);
    const prev1Body = await prev1.json<{
      preview: {
        blockedByIndependentGuests: boolean;
        independentGuestCount: number;
        expected: unknown;
      };
    }>();
    expect(prev1Body.preview.blockedByIndependentGuests).toBe(true);
    expect(prev1Body.preview.independentGuestCount).toBe(2);

    const patch1 = await send("PATCH", `/events/${capEv.id}/capacity`, admin.clerkUserId, {
      body: { capacity: 1, override: true, expected: prev1Body.preview.expected },
    });
    expect(patch1.status).toBe(409);
    expect(await patch1.json()).toEqual({
      error: "independent_guest_blocks_reduction",
      independentGuestCount: 2,
    });

    // 3. reconcilePaidOffers & claimSpot never offer or allow claiming an independent guest
    await t.db.insert(guest).values({
      id: "gst_ind_wait",
      rsvpId: null,
      eventId: capEv.id,
      hostMemberId: absentPayer.id,
      name: "Should Not Offer",
      status: "waitlisted",
      tier: 3,
      requestedAt: at(-1),
    });
    await t.db.update(event).set({ capacity: 5 }).where(eq(event.id, capEv.id));
    await t.db.transaction(async (tx) => {
      const [ev] = await tx.select().from(event).where(eq(event.id, capEv.id));
      await reconcilePaidOffers(tx, clock, ev!, { reason: "vacancy" });
    });
    const [waitAfterRec] = await t.db.select().from(guest).where(eq(guest.id, "gst_ind_wait"));
    expect(waitAfterRec?.status).toBe("waitlisted");
    expect(waitAfterRec?.offerId).toBeNull();

    await t.db
      .update(guest)
      .set({ status: "offered", offerId: "off_forged" })
      .where(eq(guest.id, "gst_ind_wait"));
    const claimAttempt = await claimSpot(t.db, clock, {
      eventId: capEv.id,
      memberId: absentPayer.id,
      guestId: "gst_ind_wait",
      offerId: "off_forged",
      expectedFeeSek: 100,
    });
    expect(claimAttempt.ok).toBe(false);

    // 4. Host edits/cancels/declines/organizer host removal leave independent guests intact
    const hostEv = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Host Edit Guard",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        capacity: 6,
        adhocFee: 100,
        maxGuestsPerMember: 2,
        rsvpCloseAt: at(24),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );
    await t.db.insert(guest).values({
      id: "gst_host_ind_keep",
      rsvpId: null,
      eventId: hostEv.id,
      hostMemberId: playingPayer.id,
      name: "Keep Indep",
      status: "confirmed",
      tier: 3,
      requestedAt: at(0),
    });

    // Host adds/edits linked guests, then cancels, then re-adds and declines
    await send("PUT", `/events/${hostEv.id}/rsvp`, playingPayer.clerkUserId, {
      body: { guests: ["Linked 1"] },
    });
    await send("PUT", `/events/${hostEv.id}/rsvp`, playingPayer.clerkUserId, {
      body: { guests: [] },
    });
    await send("DELETE", `/events/${hostEv.id}/rsvp`, playingPayer.clerkUserId);
    await send("POST", `/events/${hostEv.id}/rsvp/decline`, playingPayer.clerkUserId);
    expect(
      (await t.db.select().from(guest).where(eq(guest.id, "gst_host_ind_keep")))[0]?.status,
    ).toBe("confirmed");

    // Reopen, close, late edit, late cancel host, and organizer remove host without guestId
    await send("PUT", `/events/${hostEv.id}/rsvp`, playingPayer.clerkUserId, {
      body: { guests: [] },
    });
    clock.set(at(25));
    await closeEvent(t.db, clock, hostEv.id);
    await send("POST", `/events/${hostEv.id}/rsvp/late-cancel`, playingPayer.clerkUserId, {
      body: { action: "late_cancel", expectedStatus: "confirmed", expectedFreeCancel: false },
    });
    expect(
      (await t.db.select().from(guest).where(eq(guest.id, "gst_host_ind_keep")))[0]?.status,
    ).toBe("confirmed");

    // Add host back via organizer and remove host without guestId -> independent guest remains confirmed
    const [hostRsvp] = await t.db
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, hostEv.id), eq(rsvp.memberId, playingPayer.id)));
    expect(hostRsvp?.status).toBe("late_cancelled");
    await t.db
      .update(rsvp)
      .set({ status: "confirmed", confirmedAt: at(25) })
      .where(eq(rsvp.id, hostRsvp!.id));
    const remPrev = await send(
      "POST",
      `/events/${hostEv.id}/roster/remove/preview`,
      admin.clerkUserId,
      { body: { memberId: playingPayer.id, reason: "player_cancelled" } },
    );
    const remPrevJson = await remPrev.json<{ preview: { expected: unknown } }>();
    const remRes = await send("POST", `/events/${hostEv.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: playingPayer.id,
        reason: "player_cancelled",
        expected: remPrevJson.preview.expected,
      },
    });
    expect(remRes.status).toBe(200);
    expect(
      (await t.db.select().from(guest).where(eq(guest.id, "gst_host_ind_keep")))[0]?.status,
    ).toBe("confirmed");
  });

  it("C05 old-client removal safety, explicit independent guest removal + PII-free replay, and cancelEvent", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin C" });
    const absentPayer = await makeMember(t.db, { displayName: "Absent Remover" });
    const ledger = createLedgerService({ db: t.db, clock });

    const ev = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Removal Event",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        capacity: 5,
        adhocFee: 100,
        rsvpCloseAt: at(-2),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );
    await t.db
      .update(event)
      .set({ status: "closed", closedProcessedAt: at(-2) })
      .where(eq(event.id, ev.id));

    await t.db.insert(guest).values([
      {
        id: "gst_rem_1",
        rsvpId: null,
        eventId: ev.id,
        hostMemberId: absentPayer.id,
        name: "Secret Name One",
        status: "confirmed",
        tier: 3,
        requestedAt: at(-4),
      },
      {
        id: "gst_rem_2",
        rsvpId: null,
        eventId: ev.id,
        hostMemberId: absentPayer.id,
        name: "Secret Name Two",
        status: "confirmed",
        tier: 3,
        requestedAt: at(-3),
      },
      {
        id: "gst_rem_3",
        rsvpId: null,
        eventId: ev.id,
        hostMemberId: absentPayer.id,
        name: "Secret Name Three",
        status: "confirmed",
        tier: 3,
        requestedAt: at(-2),
      },
    ]);

    const c1 = await ledger.charge({
      memberId: absentPayer.id,
      amountSek: 100,
      reason: "guest",
      eventId: ev.id,
      guestId: "gst_rem_1",
      idempotencyKey: "rem-c1",
    });
    const c2 = await ledger.charge({
      memberId: absentPayer.id,
      amountSek: 100,
      reason: "guest",
      eventId: ev.id,
      guestId: "gst_rem_2",
      idempotencyKey: "rem-c2",
    });
    const c3 = await ledger.charge({
      memberId: absentPayer.id,
      amountSek: 100,
      reason: "guest",
      eventId: ev.id,
      guestId: "gst_rem_3",
      idempotencyKey: "rem-c3",
    });
    await t.db
      .update(guest)
      .set({ activeChargeEntryId: c1.entryId })
      .where(eq(guest.id, "gst_rem_1"));
    await t.db
      .update(guest)
      .set({ activeChargeEntryId: c2.entryId })
      .where(eq(guest.id, "gst_rem_2"));
    await t.db
      .update(guest)
      .set({ activeChargeEntryId: c3.entryId })
      .where(eq(guest.id, "gst_rem_3"));

    // 1. Old client without X-Booking-Contract: 2 cannot remove on v2 -> 409 refresh_required
    const oldClientRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      contract: null,
      body: { memberId: absentPayer.id },
    });
    expect(oldClientRes.status).toBe(409);
    expect(await oldClientRes.json()).toEqual({
      error: "refresh_required",
      minBookingContract: "2",
    });

    // 2. Absent payer without guestId -> 404 no_active_rsvp (independent guests untouched)
    const noGuestIdRes = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: { memberId: absentPayer.id },
    });
    expect(noGuestIdRes.status).toBe(404);

    // 3. Explicit independent guest removal on v2:
    // 3a. player_cancelled -> late_cancelled, charge retained
    const p1 = await send("POST", `/events/${ev.id}/roster/remove/preview`, admin.clerkUserId, {
      body: { memberId: absentPayer.id, guestId: "gst_rem_1", reason: "player_cancelled" },
    });
    expect(p1.status).toBe(200);
    const p1Body = await p1.json<{ preview: { expected: unknown } }>();
    const r1 = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: absentPayer.id,
        guestId: "gst_rem_1",
        reason: "player_cancelled",
        expected: p1Body.preview.expected,
      },
    });
    expect(r1.status).toBe(200);
    expect((await t.db.select().from(guest).where(eq(guest.id, "gst_rem_1")))[0]?.status).toBe(
      "late_cancelled",
    );
    expect(await ledger.balance(absentPayer.id)).toBe(300);

    // 3b. reduce_headcount -> cancelled, charge reversed, capacity 5 -> 1 (remaining confirmed)
    const p2 = await send("POST", `/events/${ev.id}/roster/remove/preview`, admin.clerkUserId, {
      body: { memberId: absentPayer.id, guestId: "gst_rem_2", reason: "reduce_headcount" },
    });
    const p2Body = await p2.json<{ preview: { expected: unknown } }>();
    const r2 = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      body: {
        memberId: absentPayer.id,
        guestId: "gst_rem_2",
        reason: "reduce_headcount",
        expected: p2Body.preview.expected,
      },
    });
    expect(r2.status).toBe(200);
    expect((await t.db.select().from(guest).where(eq(guest.id, "gst_rem_2")))[0]?.status).toBe(
      "cancelled",
    );
    expect((await t.db.select().from(event).where(eq(event.id, ev.id)))[0]?.capacity).toBe(1);
    expect(await ledger.balance(absentPayer.id)).toBe(200);

    // 3c. admin_correction -> cancelled, charge reversed, capacity stays 1, PII-free booking_action & clean replay
    const p3 = await send("POST", `/events/${ev.id}/roster/remove/preview`, admin.clerkUserId, {
      body: { memberId: absentPayer.id, guestId: "gst_rem_3", reason: "admin_correction" },
    });
    const p3Body = await p3.json<{ preview: { expected: unknown } }>();
    const corrKey = "ind-corr-key-1";
    const corrBody = {
      memberId: absentPayer.id,
      guestId: "gst_rem_3",
      reason: "admin_correction",
      note: "Entered by mistake",
      expected: p3Body.preview.expected,
    };
    const r3 = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      key: corrKey,
      body: corrBody,
    });
    expect(r3.status).toBe(200);
    const r3Json = await r3.json<Record<string, unknown>>();
    expect(r3Json.rsvp).toBeNull();
    expect(await ledger.balance(absentPayer.id)).toBe(100);

    // Check booking_action has NO guest name PII
    const [actRow] = await t.db
      .select()
      .from(bookingAction)
      .where(and(eq(bookingAction.eventId, ev.id), eq(bookingAction.idempotencyKey, corrKey)));
    expect(actRow).toBeDefined();
    expect(JSON.stringify(actRow!.responseJson)).not.toContain("Secret Name Three");

    // Replay returns 200 with Idempotent-Replayed: true
    const r3Replay = await send("POST", `/events/${ev.id}/roster/remove`, admin.clerkUserId, {
      key: corrKey,
      body: corrBody,
    });
    expect(r3Replay.status).toBe(200);
    expect(r3Replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await r3Replay.json()).toEqual(r3Json);

    // 4. Legacy event without X-Booking-Contract: 2 removing an independent guest returns 409 refresh_required
    const legacyEv = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Legacy Ind Removal",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        capacity: 5,
        adhocFee: 100,
        rsvpCloseAt: at(24),
        allocationMode: "tiered",
        bookingPolicy: "legacy",
      },
    );
    await t.db.insert(guest).values({
      id: "gst_leg_ind",
      rsvpId: null,
      eventId: legacyEv.id,
      hostMemberId: absentPayer.id,
      name: "Legacy Ind Guest",
      status: "confirmed",
      tier: 3,
      requestedAt: at(0),
    });
    const legacyOldRes = await send(
      "POST",
      `/events/${legacyEv.id}/roster/remove`,
      admin.clerkUserId,
      {
        contract: null,
        body: { memberId: absentPayer.id, guestId: "gst_leg_ind" },
      },
    );
    expect(legacyOldRes.status).toBe(409);
    expect(await legacyOldRes.json()).toEqual({
      error: "refresh_required",
      minBookingContract: "2",
    });

    // 5. cancelEvent cancels active independent guests (even with 0 RSVPs) & notifies absent payers
    const cancelEv = await createEvent(
      { db: t.db, clock, publishOg: og },
      {
        seriesId: null,
        kind: "admin_oneoff",
        createdBy: admin.id,
        title: "Cancelled Event With Ind Guest",
        format: "Open",
        startsAt: at(48),
        endsAt: at(50),
        capacity: 5,
        adhocFee: 100,
        rsvpCloseAt: at(-2),
        allocationMode: "tiered",
        bookingPolicy: "v2",
      },
    );
    await t.db
      .update(event)
      .set({ status: "closed", closedProcessedAt: at(-2) })
      .where(eq(event.id, cancelEv.id));
    await t.db.insert(guest).values({
      id: "gst_cancel_ind",
      rsvpId: null,
      eventId: cancelEv.id,
      hostMemberId: absentPayer.id,
      name: "Cancel Indep",
      status: "confirmed",
      tier: 3,
      requestedAt: at(-1),
    });
    const c4 = await ledger.charge({
      memberId: absentPayer.id,
      amountSek: 100,
      reason: "guest",
      eventId: cancelEv.id,
      guestId: "gst_cancel_ind",
      idempotencyKey: "cancel-c4",
    });
    await t.db
      .update(guest)
      .set({ activeChargeEntryId: c4.entryId })
      .where(eq(guest.id, "gst_cancel_ind"));
    const cancelRes = await cancelEvent(t.db, clock, {
      eventId: cancelEv.id,
      actor: { id: admin.id, role: "admin", status: "active", seriesIds: [] },
      publishOg: og,
    });
    expect(cancelRes.ok).toBe(true);
    const [gCancelled] = await t.db.select().from(guest).where(eq(guest.id, "gst_cancel_ind"));
    expect(gCancelled?.status).toBe("cancelled");
    expect(await ledger.balance(absentPayer.id)).toBe(100); // c4 reversed
    const cancelNotifs = await t.db
      .select()
      .from(notification)
      .where(
        eq(notification.idempotencyKey, `event-cancel-notify:${cancelEv.id}:${absentPayer.id}`),
      );
    expect(cancelNotifs).toHaveLength(1);
  });
});
