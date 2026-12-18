import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";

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
});
