import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";

import snapshot from "../../../../db/migrations/meta/0019_snapshot.json";
import { bookingAction, guest, rsvp, seriesInvitedMember } from "../../../../db/schema";

import { createTestDatabase, migrationFiles, type TestDatabase } from "../../test-support/database";

/** Every table named in docs/PLAN.md §5.1. */
const PLAN_TABLES = [
  "member",
  "invite",
  "join_request",
  "club_settings",
  "term",
  "series",
  "series_captain",
  "event",
  "pass",
  "rsvp",
  "guest",
  "ledger_entry",
  "payment_claim",
  "idempotency_record",
  "notification",
  "push_subscription",
  "notification_pref",
  "reminder_rule",
  "notification_send_log",
  "outbound_push",
  "scheduler_state",
  "poll",
  "poll_option",
  "poll_vote",
  "audit_log",
  "domain_event_outbox",
];

describe("migrations", () => {
  let t: TestDatabase;

  beforeEach(async () => {
    t = await createTestDatabase();
  });

  afterEach(async () => {
    await t.close();
  });

  it("applies cleanly to an empty Postgres schema and creates every PLAN §5.1 table", async () => {
    const rows = await t.db.execute<{ table_name: string }>(sql`
      select table_name from information_schema.tables
      where table_schema = current_schema() and table_type = 'BASE TABLE'
    `);
    const names = rows.rows.map((row) => row.table_name);
    for (const table of PLAN_TABLES) {
      expect(names, `missing table ${table}`).toContain(table);
    }
  });

  it("matches the foreign-key names in the backfilled snapshots to the deployed schema", async () => {
    const rows = await t.db.execute<{ table_name: string; constraint_name: string }>(sql`
      select table_name, constraint_name from information_schema.table_constraints
      where constraint_schema = 'public' and constraint_type = 'FOREIGN KEY'
        and table_name in ('booking_action', 'guest', 'rsvp', 'series_invited_member')
    `);
    for (const table of [bookingAction, guest, rsvp, seriesInvitedMember]) {
      const config = getTableConfig(table);
      const metadata =
        snapshot.tables[
          `public.${config.name as "booking_action" | "guest" | "rsvp" | "series_invited_member"}`
        ];
      const actual = rows.rows
        .filter((row) => row.table_name === config.name)
        .map((row) => row.constraint_name)
        .sort();
      expect(Object.keys(metadata.foreignKeys).sort(), config.name).toEqual(actual);
      expect(config.foreignKeys.map((fk) => fk.getName()).sort(), config.name).toEqual(actual);
    }
  });

  it("ships one contiguous chain that starts with the initial migration", () => {
    const files = migrationFiles().map((f) => f.replace("../../../db/migrations/", ""));
    expect(files[0]).toBe("0000_initial.sql");
    files.forEach((f, i) => {
      expect(f.slice(0, 5)).toBe(`${String(i).padStart(4, "0")}_`);
    });
  });

  it("0001_polls stores one vote row per chosen option (multi-choice)", async () => {
    const rows = await t.db.execute<{ column_name: string }>(sql`
      select a.attname as column_name
      from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = 'poll_vote'::regclass and i.indisprimary
    `);
    expect(rows.rows.map((r) => r.column_name).sort()).toEqual([
      "member_id",
      "option_id",
      "poll_id",
    ]);
  });

  it("0014_event_fee_mode defaults adhoc_fee_mode to per_person, settled_share_sek to NULL, and enforces check constraint", async () => {
    await t.db.execute(sql`
      insert into member (id, clerk_user_id, email, display_name, payment_ref, role, status)
      values ('mem_mig14', 'clk_mig14', 'mig14@example.com', 'Mig 14', 'BC-MIG14', 'admin', 'active')
    `);
    await t.db.execute(sql`
      insert into event (
        id, kind, created_by, title, format, starts_at, ends_at, capacity,
        adhoc_fee, rsvp_close_at, allocation_mode, share_slug
      ) values (
        'evt_mig14_default', 'admin_oneoff', 'mem_mig14', 'Default Mode', 'Open',
        '2027-04-02T18:00:00Z', '2027-04-02T19:30:00Z', 12,
        100, '2027-04-01T18:00:00Z', 'tiered', 'mig14-default'
      )
    `);
    const rows = await t.db.execute<{ adhoc_fee_mode: string; settled_share_sek: number | null }>(
      sql`select adhoc_fee_mode, settled_share_sek from event where id = 'evt_mig14_default'`,
    );
    expect(rows.rows).toEqual([{ adhoc_fee_mode: "per_person", settled_share_sek: null }]);

    await expect(
      t.db.execute(sql`
        insert into event (
          id, kind, created_by, title, format, starts_at, ends_at, capacity,
          adhoc_fee, adhoc_fee_mode, rsvp_close_at, allocation_mode, share_slug
        ) values (
          'evt_mig14_bad', 'admin_oneoff', 'mem_mig14', 'Bad Mode', 'Open',
          '2027-04-02T18:00:00Z', '2027-04-02T19:30:00Z', 12,
          200, 'bogus', '2027-04-01T18:00:00Z', 'tiered', 'mig14-bad'
        )
      `),
    ).rejects.toThrow();
  });

  it("0016_booking_v2_contracts stays compatible with old-app writes and enforces constraints", async () => {
    await t.db.execute(sql`
      insert into member (id, clerk_user_id, email, display_name, payment_ref, role, status)
      values ('mem_mig16', 'clk_mig16', 'mig16@example.com', 'Mig 16', 'BC-MIG16', 'admin', 'active')
    `);

    // Old application inserts omitting every 0016 column succeed with safe defaults.
    await t.db.execute(sql`
      insert into event (
        id, kind, created_by, title, format, starts_at, ends_at, capacity,
        adhoc_fee, rsvp_close_at, allocation_mode, share_slug
      ) values (
        'evt_mig16_old', 'admin_oneoff', 'mem_mig16', 'Old App Event', 'Open',
        '2027-05-02T18:00:00Z', '2027-05-02T19:30:00Z', 8,
        85, '2027-05-01T18:00:00Z', 'tiered', 'mig16-old'
      )
    `);
    await t.db.execute(sql`
      insert into rsvp (id, event_id, member_id, status, tier, requested_at)
      values ('rsv_mig16_old', 'evt_mig16_old', 'mem_mig16', 'confirmed', 2, '2027-04-30T10:00:00Z')
    `);
    await t.db.execute(sql`
      insert into guest (id, rsvp_id, name, status, tier, requested_at)
      values ('gst_mig16_old', 'rsv_mig16_old', 'Guest One', 'confirmed', 3, '2027-04-30T10:00:00Z')
    `);

    const eventRow = await t.db.execute<{ booking_policy: string }>(
      sql`select booking_policy from event where id = 'evt_mig16_old'`,
    );
    expect(eventRow.rows).toEqual([{ booking_policy: "legacy" }]);

    const rsvpRow = await t.db.execute<{
      first_late_cancelled_at: string | null;
      offer_id: string | null;
      active_charge_entry_id: string | null;
      active_charge_reused: boolean;
    }>(sql`
      select first_late_cancelled_at, offer_id, active_charge_entry_id, active_charge_reused
      from rsvp where id = 'rsv_mig16_old'
    `);
    expect(rsvpRow.rows).toEqual([
      {
        first_late_cancelled_at: null,
        offer_id: null,
        active_charge_entry_id: null,
        active_charge_reused: false,
      },
    ]);

    const guestRow = await t.db.execute<{
      first_late_cancelled_at: string | null;
      offer_id: string | null;
      active_charge_entry_id: string | null;
    }>(sql`
      select first_late_cancelled_at, offer_id, active_charge_entry_id
      from guest where id = 'gst_mig16_old'
    `);
    expect(guestRow.rows).toEqual([
      { first_late_cancelled_at: null, offer_id: null, active_charge_entry_id: null },
    ]);

    // event.booking_policy CHECK rejects unknown values.
    await expect(
      t.db.execute(sql`
        insert into event (
          id, kind, created_by, title, format, starts_at, ends_at, capacity,
          adhoc_fee, rsvp_close_at, allocation_mode, share_slug, booking_policy
        ) values (
          'evt_mig16_bad', 'admin_oneoff', 'mem_mig16', 'Bad Policy', 'Open',
          '2027-05-02T18:00:00Z', '2027-05-02T19:30:00Z', 8,
          85, '2027-05-01T18:00:00Z', 'tiered', 'mig16-bad', 'v3'
        )
      `),
    ).rejects.toThrow();

    // active_charge_entry_id FKs reference ledger_entry(id).
    await expect(
      t.db.execute(sql`
        update rsvp set active_charge_entry_id = 'led_missing' where id = 'rsv_mig16_old'
      `),
    ).rejects.toThrow();
    await expect(
      t.db.execute(sql`
        update guest set active_charge_entry_id = 'led_missing' where id = 'gst_mig16_old'
      `),
    ).rejects.toThrow();

    // booking_action enforces unique (idempotency_key, actor_id, event_id) even across different actions, plus FKs.
    await t.db.execute(sql`
      insert into booking_action (
        id, idempotency_key, actor_id, event_id, action, request_hash,
        status_code, response_json, created_at
      ) values (
        'act_1', 'key_1', 'mem_mig16', 'evt_mig16_old', 'claim', 'hash_1',
        200, '{"status":"confirmed"}'::jsonb, '2027-05-01T19:00:00Z'
      )
    `);
    await expect(
      t.db.execute(sql`
        insert into booking_action (
          id, idempotency_key, actor_id, event_id, action, request_hash,
          status_code, response_json, created_at
        ) values (
          'act_2', 'key_1', 'mem_mig16', 'evt_mig16_old', 'late_cancel', 'hash_2',
          200, '{"status":"late_cancelled"}'::jsonb, '2027-05-01T19:00:01Z'
        )
      `),
    ).rejects.toThrow();
    await expect(
      t.db.execute(sql`
        insert into booking_action (
          id, idempotency_key, actor_id, event_id, action, request_hash,
          status_code, response_json, created_at
        ) values (
          'act_bad_actor', 'key_2', 'mem_missing', 'evt_mig16_old', 'claim', 'hash_2',
          200, '{}'::jsonb, '2027-05-01T19:00:00Z'
        )
      `),
    ).rejects.toThrow();
    await expect(
      t.db.execute(sql`
        insert into booking_action (
          id, idempotency_key, actor_id, event_id, action, request_hash,
          status_code, response_json, created_at
        ) values (
          'act_bad_event', 'key_3', 'mem_mig16', 'evt_missing', 'claim', 'hash_3',
          200, '{}'::jsonb, '2027-05-01T19:00:00Z'
        )
      `),
    ).rejects.toThrow();

    const idxRow = await t.db.execute<{ indexname: string }>(sql`
      select indexname from pg_indexes
      where schemaname = current_schema()
        and tablename = 'booking_action'
        and indexname = 'booking_action_event_created_idx'
    `);
    expect(idxRow.rows).toHaveLength(1);
  });

  it("0017_series_access_mode defaults series.access_mode to open, enforces check, and wires series_invited_member FKs and PK", async () => {
    await t.db.execute(sql`
      insert into member (id, clerk_user_id, email, display_name, payment_ref, role, status)
      values
        ('mem_mig17_admin', 'clk_mig17_admin', 'mig17a@example.com', 'Mig 17 Admin', 'BC-MIG17A', 'admin', 'active'),
        ('mem_mig17_user', 'clk_mig17_user', 'mig17u@example.com', 'Mig 17 User', 'BC-MIG17U', 'member', 'active')
    `);
    await t.db.execute(sql`
      insert into term (id, name, starts_on, ends_on, status)
      values ('term_mig17', 'Spring 2027', '2027-01-01', '2027-06-30', 'active')
    `);

    // Old-app insert omitting access_mode defaults to 'open'.
    await t.db.execute(sql`
      insert into series (
        id, term_id, name, format, weekday, start_time, duration_min,
        capacity, pass_price, adhoc_fee, share_slug, pass_cap
      ) values (
        'ser_mig17_old', 'term_mig17', 'Open Night', 'Open', 4, '19:00', 90,
        12, 1000, 100, 'mig17-open', 12
      )
    `);
    const serRow = await t.db.execute<{ access_mode: string }>(
      sql`select access_mode from series where id = 'ser_mig17_old'`,
    );
    expect(serRow.rows).toEqual([{ access_mode: "open" }]);

    // CHECK rejects unknown access_mode values.
    await expect(
      t.db.execute(sql`
        insert into series (
          id, term_id, name, format, weekday, start_time, duration_min,
          capacity, pass_price, adhoc_fee, share_slug, pass_cap, access_mode
        ) values (
          'ser_mig17_bad', 'term_mig17', 'Bad Mode', 'Open', 4, '19:00', 90,
          12, 1000, 100, 'mig17-bad', 12, 'private'
        )
      `),
    ).rejects.toThrow();

    // series_invited_member composite PK, index, and FK behavior.
    await t.db.execute(sql`
      insert into series_invited_member (series_id, member_id, invited_by)
      values ('ser_mig17_old', 'mem_mig17_user', 'mem_mig17_admin')
    `);
    await expect(
      t.db.execute(sql`
        insert into series_invited_member (series_id, member_id, invited_by)
        values ('ser_mig17_old', 'mem_mig17_user', 'mem_mig17_admin')
      `),
    ).rejects.toThrow();

    // invited_by ON DELETE SET NULL keeps the invitation when inviter is deleted.
    await t.db.execute(sql`delete from member where id = 'mem_mig17_admin'`);
    const keptInvite = await t.db.execute<{ invited_by: string | null }>(sql`
      select invited_by from series_invited_member
      where series_id = 'ser_mig17_old' and member_id = 'mem_mig17_user'
    `);
    expect(keptInvite.rows).toEqual([{ invited_by: null }]);

    // member_id ON DELETE CASCADE deletes invitation when invitee is deleted.
    await t.db.execute(sql`delete from member where id = 'mem_mig17_user'`);
    const afterMemberDelete = await t.db.execute(sql`
      select 1 from series_invited_member where series_id = 'ser_mig17_old'
    `);
    expect(afterMemberDelete.rows).toHaveLength(0);

    // series_id ON DELETE CASCADE deletes invitation when series is deleted.
    await t.db.execute(sql`
      insert into member (id, clerk_user_id, email, display_name, payment_ref, role, status)
      values ('mem_mig17_user2', 'clk_mig17_user2', 'mig17u2@example.com', 'Mig 17 User 2', 'BC-MIG17U2', 'member', 'active')
    `);
    await t.db.execute(sql`
      insert into series_invited_member (series_id, member_id)
      values ('ser_mig17_old', 'mem_mig17_user2')
    `);
    await t.db.execute(sql`delete from series where id = 'ser_mig17_old'`);
    const afterSeriesDelete = await t.db.execute(sql`
      select 1 from series_invited_member where member_id = 'mem_mig17_user2'
    `);
    expect(afterSeriesDelete.rows).toHaveLength(0);

    const inviteIdx = await t.db.execute<{ indexname: string }>(sql`
      select indexname from pg_indexes
      where schemaname = current_schema()
        and tablename = 'series_invited_member'
        and indexname = 'series_invited_member_member_idx'
    `);
    expect(inviteIdx.rows).toHaveLength(1);
  });

  it("0018_independent_guests supports linked-guest compatibility trigger, independent guests, composite FK, and indexes", async () => {
    await t.db.execute(sql`
      insert into member (id, clerk_user_id, email, display_name, payment_ref, role, status)
      values
        ('mem_mig18_a', 'clk_mig18_a', 'mig18a@example.com', 'Mig 18 A', 'BC-MIG18A', 'admin', 'active'),
        ('mem_mig18_b', 'clk_mig18_b', 'mig18b@example.com', 'Mig 18 B', 'BC-MIG18B', 'member', 'active')
    `);
    await t.db.execute(sql`
      insert into event (
        id, kind, created_by, title, format, starts_at, ends_at, capacity,
        adhoc_fee, rsvp_close_at, allocation_mode, share_slug
      ) values
        (
          'evt_mig18_1', 'admin_oneoff', 'mem_mig18_a', 'Mig 18 Event 1', 'Open',
          '2027-06-01T18:00:00Z', '2027-06-01T19:30:00Z', 8,
          85, '2027-05-31T18:00:00Z', 'tiered', 'mig18-1'
        ),
        (
          'evt_mig18_2', 'admin_oneoff', 'mem_mig18_a', 'Mig 18 Event 2', 'Open',
          '2027-06-02T18:00:00Z', '2027-06-02T19:30:00Z', 8,
          85, '2027-06-01T18:00:00Z', 'tiered', 'mig18-2'
        )
    `);
    await t.db.execute(sql`
      insert into rsvp (id, event_id, member_id, status, tier, requested_at)
      values ('rsv_mig18_a', 'evt_mig18_1', 'mem_mig18_a', 'confirmed', 2, '2027-05-30T10:00:00Z')
    `);

    // 1. Old-app insert omitting BOTH event_id and host_member_id succeeds via trigger and populates both from rsvp.
    await t.db.execute(sql`
      insert into guest (id, rsvp_id, name, status, tier, requested_at)
      values ('gst_mig18_old', 'rsv_mig18_a', 'Old Linked Guest', 'confirmed', 3, '2027-05-30T10:01:00Z')
    `);
    const filled = await t.db.execute<{
      rsvp_id: string | null;
      event_id: string;
      host_member_id: string;
    }>(sql`
      select rsvp_id, event_id, host_member_id from guest where id = 'gst_mig18_old'
    `);
    expect(filled.rows).toEqual([
      { rsvp_id: "rsv_mig18_a", event_id: "evt_mig18_1", host_member_id: "mem_mig18_a" },
    ]);

    // 2. Partial inserts omitting only one of event_id / host_member_id fail fast (NOT NULL).
    await expect(
      t.db.execute(sql`
        insert into guest (id, rsvp_id, host_member_id, name, status, tier, requested_at)
        values ('gst_mig18_partial_evt', 'rsv_mig18_a', 'mem_mig18_a', 'Partial 1', 'confirmed', 3, '2027-05-30T10:02:00Z')
      `),
    ).rejects.toThrow();
    await expect(
      t.db.execute(sql`
        insert into guest (id, rsvp_id, event_id, name, status, tier, requested_at)
        values ('gst_mig18_partial_host', 'rsv_mig18_a', 'evt_mig18_1', 'Partial 2', 'confirmed', 3, '2027-05-30T10:02:00Z')
      `),
    ).rejects.toThrow();

    // 3. Mismatched (rsvp_id, event_id, host_member_id) fails composite FK guest_rsvp_event_host_fk.
    await expect(
      t.db.execute(sql`
        insert into guest (id, rsvp_id, event_id, host_member_id, name, status, tier, requested_at)
        values ('gst_mig18_bad_evt', 'rsv_mig18_a', 'evt_mig18_2', 'mem_mig18_a', 'Bad Evt', 'confirmed', 3, '2027-05-30T10:03:00Z')
      `),
    ).rejects.toThrow();
    await expect(
      t.db.execute(sql`
        insert into guest (id, rsvp_id, event_id, host_member_id, name, status, tier, requested_at)
        values ('gst_mig18_bad_host', 'rsv_mig18_a', 'evt_mig18_1', 'mem_mig18_b', 'Bad Host', 'confirmed', 3, '2027-05-30T10:03:00Z')
      `),
    ).rejects.toThrow();

    // 4. Independent guest with rsvp_id IS NULL succeeds with valid event_id + host_member_id and fails without either.
    await t.db.execute(sql`
      insert into guest (id, rsvp_id, event_id, host_member_id, name, status, tier, requested_at)
      values ('gst_mig18_ind', null, 'evt_mig18_1', 'mem_mig18_b', 'Independent Guest', 'confirmed', 3, '2027-05-30T10:04:00Z')
    `);
    const indRow = await t.db.execute<{
      rsvp_id: string | null;
      event_id: string;
      host_member_id: string;
    }>(sql`select rsvp_id, event_id, host_member_id from guest where id = 'gst_mig18_ind'`);
    expect(indRow.rows).toEqual([
      { rsvp_id: null, event_id: "evt_mig18_1", host_member_id: "mem_mig18_b" },
    ]);

    await expect(
      t.db.execute(sql`
        insert into guest (id, rsvp_id, host_member_id, name, status, tier, requested_at)
        values ('gst_mig18_ind_no_evt', null, 'mem_mig18_b', 'No Event', 'confirmed', 3, '2027-05-30T10:05:00Z')
      `),
    ).rejects.toThrow();
    await expect(
      t.db.execute(sql`
        insert into guest (id, rsvp_id, event_id, name, status, tier, requested_at)
        values ('gst_mig18_ind_no_host', null, 'evt_mig18_1', 'No Host', 'confirmed', 3, '2027-05-30T10:05:00Z')
      `),
    ).rejects.toThrow();

    // 5. Indexes guest_event_status_idx and guest_host_member_idx exist.
    const idxRows = await t.db.execute<{ indexname: string }>(sql`
      select indexname from pg_indexes
      where schemaname = current_schema()
        and tablename = 'guest'
        and indexname in ('guest_event_status_idx', 'guest_host_member_idx')
      order by indexname
    `);
    expect(idxRows.rows.map((r) => r.indexname)).toEqual([
      "guest_event_status_idx",
      "guest_host_member_idx",
    ]);
  });
});
