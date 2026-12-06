import { registerTickHook } from "../scheduler/registry";
import { markDue } from "../scheduler/schedule";
import { hasPaymentRule, PAYMENT_RESCAN_MIN, runReminders } from "./service";

// Loaded through routes.ts (the backend registry imports every area's routes.ts eagerly).
// Runs on every due scheduler run and at least daily; it schedules its next pre-close
// or publish wake-up itself.
registerTickHook("reminders", async ({ db, clock, kv }) => {
  const { wakeUp } = await runReminders({ db, clock });
  // #199: a payment_due balance can cross its threshold between runs (manual admin
  // charge, close-time charge, promotion charge — including paths that never touch
  // an HTTP route). Event rules schedule their own wake-ups; payment rules had none,
  // so the reminder waited for the next unrelated wake-up or the 24 h maintenance run
  // (measured 6-24 h late). While any payment rule is enabled, stand a short re-scan
  // cadence. markDue keeps the EARLIER value, so this never delays event reminders.
  const rescan = (await hasPaymentRule(db))
    ? new Date(clock.now().getTime() + PAYMENT_RESCAN_MIN * 60_000)
    : null;
  const next =
    wakeUp !== null && rescan !== null ? (wakeUp < rescan ? wakeUp : rescan) : (wakeUp ?? rescan);
  if (next) await markDue(kv, next);
});
