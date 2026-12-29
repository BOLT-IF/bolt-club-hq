import { and, eq, gt, inArray, isNull, max, ne, or, sql, sum } from "drizzle-orm";

import {
  event,
  ledgerEntry,
  member,
  notificationSendLog,
  reminderRule,
  rsvp,
  series,
  term,
} from "../../../db/schema";
import {
  nextEventWakeUp,
  planEventUnrsvped,
  planPaymentDue,
  type PlannedSend,
  type ReminderRule,
  type RuleKind,
} from "../../domain/reminders";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import { resolveEventAudience } from "../events/audience";
import { createNotifyPort } from "../notifications/notify";
import type { NotificationPolicy } from "../notifications/policy";
import { markDue } from "../scheduler/schedule";

type Row = typeof reminderRule.$inferSelect;

/** Rule kind → notification category (PLAN §10), so members mute reminders per category. */
const CATEGORY: Record<RuleKind, string> = {
  payment_due: "payment_due",
  event_unrsvped: "new_events",
};

/**
 * Minutes between payment_due re-scans while any payment rule is enabled (#199).
 * 60 bounds payment-reminder latency to ~70 min after a balance crossing during
 * the day (hourly at night) at ~+30 KV writes/day over the pre-#199 baseline —
 * measured ~420-430/day total, under the docs/ops/budgets.md 500/day alert, with
 * idle ticks still outnumbering due runs. A 20-min cadence was measured at 622
 * writes/day and rejected (simulated-week probe, 2026-12-06).
 */
export const PAYMENT_RESCAN_MIN = 60;

/** True when any enabled payment_due rule exists — gates the #199 re-scan cadence. */
export async function hasPaymentRule(db: Db | Tx): Promise<boolean> {
  const rows = await db
    .select({ id: reminderRule.id })
    .from(reminderRule)
    .where(and(eq(reminderRule.enabled, true), eq(reminderRule.category, "payment_due")))
    .limit(1);
  return rows.length > 0;
}

export function toRule(row: Row): ReminderRule {
  return {
    id: row.id,
    kind: row.category as RuleKind,
    enabled: row.enabled,
    minIntervalDays: row.minIntervalDays,
    template: row.template,
    params: row.params,
  } as ReminderRule;
}

async function planPayment(
  db: Db | Tx,
  rule: Extract<ReminderRule, { kind: "payment_due" }>,
  now: Date,
): Promise<PlannedSend[]> {
  // Balance = Σ amount_sek (docs/areas/ledger.md), one grouped query instead of a call per member.
  // Inactive (exited) members keep getting reminders while they owe (PLAN §6.7).
  const balances = await db
    .select({
      id: member.id,
      displayName: member.displayName,
      paymentRef: member.paymentRef,
      balance: sum(ledgerEntry.amountSek).mapWith(Number),
    })
    .from(member)
    .innerJoin(ledgerEntry, eq(ledgerEntry.memberId, member.id))
    .where(inArray(member.status, ["active", "inactive"]))
    .groupBy(member.id)
    .having(sql`sum(${ledgerEntry.amountSek}) >= ${rule.params.thresholdSek}`);
  if (balances.length === 0) return [];

  const last = await db
    .select({ memberId: notificationSendLog.memberId, at: max(notificationSendLog.sentAt) })
    .from(notificationSendLog)
    .where(eq(notificationSendLog.ruleId, rule.id))
    .groupBy(notificationSendLog.memberId);
  const lastBy = new Map(last.map((l) => [l.memberId, l.at]));

  return planPaymentDue(rule, {
    now,
    members: balances.map((b) => ({
      id: b.id,
      displayName: b.displayName,
      paymentRef: b.paymentRef,
      balanceSek: b.balance,
      lastSentAt: lastBy.get(b.id) ?? null,
    })),
  });
}

const nonDraftTerm = or(isNull(term.status), ne(term.status, "draft"));

async function loadOpenEvents(db: Db | Tx, now: Date) {
  return db
    .select({
      id: event.id,
      title: event.title,
      slug: event.shareSlug,
      startsAt: event.startsAt,
      rsvpCloseAt: event.rsvpCloseAt,
      seriesId: event.seriesId,
      createdBy: event.createdBy,
      audienceKind: event.audienceKind,
      audienceSeriesId: event.audienceSeriesId,
    })
    .from(event)
    .leftJoin(series, eq(event.seriesId, series.id))
    .leftJoin(term, eq(series.termId, term.id))
    .where(and(eq(event.status, "scheduled"), gt(event.rsvpCloseAt, now), nonDraftTerm));
}

async function planEvents(
  db: Db | Tx,
  rule: Extract<ReminderRule, { kind: "event_unrsvped" }>,
  now: Date,
): Promise<{ sends: PlannedSend[]; wakeUp: Date | null }> {
  const events = await loadOpenEvents(db, now);
  if (events.length === 0) return { sends: [], wakeUp: null };
  const ids = events.map((e) => e.id);
  const [members, responses, sent] = await Promise.all([
    db
      .select({ id: member.id, displayName: member.displayName, role: member.role })
      .from(member)
      .where(eq(member.status, "active")),
    // Any RSVP row counts as a response, including a cancellation.
    db
      .select({ eventId: rsvp.eventId, memberId: rsvp.memberId })
      .from(rsvp)
      .where(inArray(rsvp.eventId, ids)),
    db
      .select({ id: notificationSendLog.id })
      .from(notificationSendLog)
      .where(eq(notificationSendLog.ruleId, rule.id)),
  ]);
  const memberById = new Map(members.map((m) => [m.id, m]));
  const activeAdminIds = members.filter((m) => m.role === "admin").map((m) => m.id);
  const responded = new Set(responses.map((r) => `${r.eventId}:${r.memberId}`));
  const sentKeys = new Set(sent.map((s) => s.id));
  const sendsByEvent = await Promise.all(
    events.map(async (e) => {
      const eligibleIds = await resolveEventAudience(db, e, { activeAdminIds });
      const eligibleMembers = eligibleIds.flatMap((id) => {
        const m = memberById.get(id);
        return m ? [m] : [];
      });
      return planEventUnrsvped(rule, {
        now,
        events: [e],
        members: eligibleMembers,
        responded,
        sentKeys,
      });
    }),
  );
  return {
    sends: sendsByEvent.flat(),
    wakeUp: nextEventWakeUp(rule, events, now),
  };
}

/** What `rule` would send right now. The preview and the real run both use this. */
export async function planRule(
  db: Db | Tx,
  rule: ReminderRule,
  now: Date,
): Promise<{ sends: PlannedSend[]; wakeUp: Date | null }> {
  return rule.kind === "payment_due"
    ? { sends: await planPayment(db, rule, now), wakeUp: null }
    : planEvents(db, rule, now);
}

/**
 * Schedules the earliest KV wake-up for a newly created event: the minimum of its
 * `rsvpCloseAt` and any enabled `event_unrsvped` reminder wake-up (#131).
 */
export async function scheduleEventWakeUp(
  db: Db | Tx,
  kv: KVNamespace,
  evt: { id: string; title: string; shareSlug: string; startsAt: Date; rsvpCloseAt: Date },
  now: Date,
): Promise<void> {
  const rows = await db
    .select()
    .from(reminderRule)
    .where(and(eq(reminderRule.enabled, true), eq(reminderRule.category, "event_unrsvped")));
  let earliest = evt.rsvpCloseAt;
  const openEvent = {
    id: evt.id,
    title: evt.title,
    slug: evt.shareSlug,
    startsAt: evt.startsAt,
    rsvpCloseAt: evt.rsvpCloseAt,
  };
  for (const row of rows) {
    const rule = toRule(row);
    if (rule.kind !== "event_unrsvped") continue;
    const wakeUp = nextEventWakeUp(rule, [openEvent], now);
    if (wakeUp && wakeUp.getTime() < earliest.getTime()) {
      earliest = wakeUp;
    }
  }
  await markDue(kv, earliest);
}

export interface RunDeps {
  db: Db;
  clock: Clock;
  /** Notification policies; production uses the auto-registered chain. */
  policies?: readonly NotificationPolicy[];
}

/**
 * Sends every enabled rule's due reminders. Each send writes the inbox row (through the notify
 * policy chain, so mute keeps the inbox entry and drops the push) and the send log row in one
 * transaction, both keyed by the send's key, so a retried tick sends nothing twice.
 * Returns the number sent and the earliest future wake-up.
 */
export async function runReminders(deps: RunDeps): Promise<{ sent: number; wakeUp: Date | null }> {
  const now = deps.clock.now();
  const rows = await deps.db.select().from(reminderRule).where(eq(reminderRule.enabled, true));
  let sent = 0;
  let wakeUp: Date | null = null;
  for (const rule of rows.map(toRule)) {
    const plan = await planRule(deps.db, rule, now);
    if (plan.wakeUp && (!wakeUp || plan.wakeUp < wakeUp)) wakeUp = plan.wakeUp;
    for (const send of plan.sends) {
      await deps.db.transaction(async (tx) => {
        const logged = await tx
          .insert(notificationSendLog)
          .values({
            id: send.key,
            memberId: send.memberId,
            category: CATEGORY[rule.kind],
            ruleId: rule.id,
            sentAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: notificationSendLog.id });
        if (logged.length === 0) return;
        const notifyDeps = deps.policies
          ? { db: tx, clock: deps.clock, policies: deps.policies }
          : { db: tx, clock: deps.clock };
        await createNotifyPort(notifyDeps).notify({
          memberId: send.memberId,
          category: CATEGORY[rule.kind],
          title: send.title,
          body: send.body,
          link: send.link,
          idempotencyKey: send.key,
        });
        sent++;
      });
    }
  }
  return { sent, wakeUp };
}
