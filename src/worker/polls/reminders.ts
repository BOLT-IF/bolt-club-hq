import { and, asc, eq, gt, lte, sql } from "drizzle-orm";

import { member, notification, poll, pollVote } from "../../../db/schema";
import { createNotifyPort } from "../notifications/notify";
import { registerTickHook, type TickContext } from "../scheduler/registry";
import { markDue } from "../scheduler/schedule";

/** PLAN §10: "Poll closing: 24h before." */
export const CLOSING_REMINDER_MS = 24 * 60 * 60 * 1000;

/** When the closing reminder for a poll is due (never in the past). */
export function reminderDueAt(closesAt: Date, now: Date): Date {
  return new Date(Math.max(closesAt.getTime() - CLOSING_REMINDER_MS, now.getTime()));
}

/** Wakes the scheduler for the poll's closing reminder. No closing date, nothing to do. */
export async function scheduleClosingReminder(
  kv: KVNamespace | undefined,
  closesAt: Date | null,
  now: Date,
): Promise<void> {
  if (!kv || closesAt === null || closesAt.getTime() <= now.getTime()) return;
  await markDue(kv, reminderDueAt(closesAt, now));
}

/**
 * Notifies active members who have not voted on a poll that closes within 24 h.
 * Idempotent per (poll, member), so every tick in the window may run it safely.
 * Re-arms the scheduler for the next poll whose reminder window has not opened yet: the
 * run that served `next_due_at` clears it, so without this a poll created behind an
 * earlier wake-up would only be reminded at the next daily maintenance run.
 */
export async function runClosingReminders({
  db,
  clock,
  now,
  kv,
}: Pick<TickContext, "db" | "clock" | "now"> & { kv?: KVNamespace }): Promise<void> {
  if (kv) {
    const [next] = await db
      .select({ closesAt: poll.closesAt })
      .from(poll)
      .where(gt(poll.closesAt, new Date(now.getTime() + CLOSING_REMINDER_MS)))
      .orderBy(asc(poll.closesAt))
      .limit(1);
    if (next?.closesAt) await markDue(kv, reminderDueAt(next.closesAt, now));
  }

  const dueTargets = await db
    .select({
      pollId: poll.id,
      question: poll.question,
      memberId: member.id,
    })
    .from(poll)
    .innerJoin(member, eq(member.status, "active"))
    .where(
      and(
        gt(poll.closesAt, now),
        lte(poll.closesAt, new Date(now.getTime() + CLOSING_REMINDER_MS)),
        sql`NOT EXISTS (
          SELECT 1 FROM ${pollVote}
          WHERE ${pollVote.pollId} = ${poll.id}
            AND ${pollVote.memberId} = ${member.id}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${notification}
          WHERE ${notification.idempotencyKey} = 'poll-closing:' || ${poll.id} || ':' || ${member.id}
        )`,
      ),
    );
  if (dueTargets.length === 0) return;

  const notify = createNotifyPort({ db, clock });
  for (const target of dueTargets) {
    await notify.notify({
      memberId: target.memberId,
      category: "polls",
      title: "Poll closing soon",
      body: target.question,
      link: `/polls/${target.pollId}`,
      idempotencyKey: `poll-closing:${target.pollId}:${target.memberId}`,
    });
  }
}

registerTickHook("poll-closing-reminders", runClosingReminders);
