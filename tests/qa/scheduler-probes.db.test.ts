/**
 * Scheduler + time probes (docs/qa/WHITEBOX-PLAN-v2.md I1, from /tmp/i1-facts/time.md).
 * Run on demand (NOT in CI — a probe may fail on purpose while proving a bug):
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/club_test \
 *     npx vitest run --config tests/qa/vitest.config.ts tests/qa/scheduler-probes.db.test.ts
 */
import { describe, expect, it } from "vitest";

import { zonedTimeToUtc } from "../../src/domain/recurrence";
import { FixedClock } from "../../src/worker/core/clock";
import { resetCronHooks } from "../../src/worker/core/cron";
import {
  CRON_FREQUENT,
  NEXT_DUE_KEY,
  markDue,
  readNextDue,
} from "../../src/worker/scheduler/schedule";
import { registerTickHook, resetTickHooks } from "../../src/worker/scheduler/registry";
import { runTick } from "../../src/worker/scheduler/run";
import { createTestDatabase, type TestDatabase } from "../../src/worker/test-support/database";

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

describe("scheduler wake-up probes (time fact sheet §1, S5)", () => {
  let t: TestDatabase;
  let kv: ReturnType<typeof fakeKv>;
  let clock: FixedClock;

  const setup = async () => {
    t = await createTestDatabase();
    kv = fakeKv();
    clock = new FixedClock("2027-03-25T12:00:00Z");
    resetCronHooks();
    resetTickHooks();
  };

  it("keeps a future wake-up scheduled by a hook during a due run", async () => {
    await setup();
    const futureMs = clock.now().getTime() + 3_600_000;
    registerTickHook("qa-wake-probe", async ({ kv: hookKv, clock: hookClock }) => {
      // Exactly what reminders/rsvp-close/push hooks do: schedule their next wake-up
      // while the current due run is in flight (registry.ts contract, "Call markDue").
      await markDue(hookKv, new Date(hookClock.now().getTime() + 3_600_000));
    });
    // A past next_due_at makes the run "due" (the trigger condition).
    await kv.put(NEXT_DUE_KEY, String(clock.now().getTime() - 60_000));

    const env = { KV: kv as unknown as KVNamespace } as unknown as Cloudflare.Env;
    const summary = await runTick(
      { cron: CRON_FREQUENT, scheduledTime: clock.now().getTime() },
      env,
      {
        clock,
        openDb: () => Promise.resolve(t.db),
        closeDb: () => Promise.resolve(),
        ping: () => Promise.resolve(),
        recordRun: () => Promise.resolve(),
        alertStale: () => Promise.resolve(),
      },
    );

    expect(summary.outcome).toBe("ran");
    expect(summary.failures).toEqual([]);
    // Expected: the hook's future wake-up survives the run (run.ts:210 says "keep that").
    // Actual per code: markDue cannot write (schedule.ts:64 writes only when earlier,
    // and the stored value is still the past trigger), then run.ts:211-212 deletes the
    // stale key — dropping the future wake-up entirely until the next daily maintenance.
    expect(await readNextDue(kv as unknown as KVNamespace)).toBe(futureMs);
    await t.close();
  });

  it("an idle tick (nothing due, maintenance fresh) opens no database", async () => {
    await setup();
    let opened = 0;
    // last_run_at fresh (10 min ago) and no next_due_at => idle path.
    kv.store.set("scheduler:last_run_at", String(clock.now().getTime() - 600_000));
    const env = { KV: kv as unknown as KVNamespace } as unknown as Cloudflare.Env;
    const summary = await runTick(
      { cron: CRON_FREQUENT, scheduledTime: clock.now().getTime() },
      env,
      {
        clock,
        openDb: () => {
          opened += 1;
          return Promise.resolve(t.db);
        },
        closeDb: () => Promise.resolve(),
        ping: () => Promise.resolve(),
        recordRun: () => Promise.resolve(),
        alertStale: () => Promise.resolve(),
      },
    );
    expect(summary.outcome).toBe("idle");
    expect(opened).toBe(0);
    await t.close();
  });
});

describe("DST occurrence probes (time fact sheet §3)", () => {
  it("series 19:00 across the 2026-10-25 fall-back stays 19:00 Stockholm (18:00Z)", () => {
    // No existing test covers 2026-10-25 (fact sheet §3). Documents current behaviour.
    expect(zonedTimeToUtc("2026-10-25", "19:00").toISOString()).toBe("2026-10-25T18:00:00.000Z");
  });

  it("the repeated hour 02:30 on 2027-10-31 resolves to the FIRST occurrence server-side", () => {
    // Server picks 00:30Z (CEST). The client's stockholmToUtc (src/app/routes/events/new/
    // stockholm.ts:21-27) picks 01:30Z (CET) for the same wall time — S1 in the fact
    // sheet: one-off events created via the form and series-generated events disagree.
    expect(zonedTimeToUtc("2027-10-31", "02:30").toISOString()).toBe("2027-10-31T00:30:00.000Z");
  });
});
