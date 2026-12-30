import { and, asc, eq, gt, lte, ne, notExists, or, sql } from "drizzle-orm";

import { event, guest, member, notification, rsvp } from "../../../db/schema";
import { createNotifyPort } from "../notifications/notify";
import { registerTickHook, type TickContext } from "../scheduler/registry";
import { markDue } from "../scheduler/schedule";
import { ATTENDANCE_ALERT_DELAY_MS } from "./model";

export const ATTENDANCE_ALERT_TICK_HOOK = "attendance-unmarked-alert";

function hasUnmarkedAttendanceSql() {
  return or(
    sql`EXISTS (
      SELECT 1 FROM ${rsvp}
      WHERE ${rsvp.eventId} = ${event.id}
        AND ${rsvp.status} = 'confirmed'
        AND ${rsvp.attendance} = 'unknown'
    )`,
    sql`EXISTS (
      SELECT 1 FROM ${guest}
      WHERE ${guest.eventId} = ${event.id}
        AND ${guest.status} = 'confirmed'
        AND ${guest.attendance} = 'unknown'
    )`,
  );
}

/**
 * Alerts active admins (`admin_tasks`) when a non-cancelled event still has unmarked
 * confirmed attendees 24h after `endsAt`. Idempotent per event and admin.
 */
export async function runAttendanceAlertTick(
  ctx: Pick<TickContext, "db" | "clock" | "now"> & { kv?: KVNamespace },
): Promise<void> {
  const cutoff = new Date(ctx.now.getTime() - ATTENDANCE_ALERT_DELAY_MS);
  const idempotencyKey = sql<string>`'attendance-unmarked:' || ${event.id} || ':' || ${member.id}`;
  const dueAlerts = await ctx.db
    .select({
      memberId: member.id,
      title: event.title,
      shareSlug: event.shareSlug,
      idempotencyKey,
    })
    .from(event)
    .innerJoin(member, and(eq(member.role, "admin"), eq(member.status, "active")))
    .where(
      and(
        ne(event.status, "cancelled"),
        lte(event.endsAt, cutoff),
        hasUnmarkedAttendanceSql(),
        notExists(
          ctx.db
            .select({ id: notification.id })
            .from(notification)
            .where(eq(notification.idempotencyKey, idempotencyKey)),
        ),
      ),
    );

  const notify = createNotifyPort({ db: ctx.db, clock: ctx.clock });
  for (const alert of dueAlerts) {
    await notify.notify({
      memberId: alert.memberId,
      category: "admin_tasks",
      title: "Attendance unmarked",
      body: `Attendance for "${alert.title}" is still unmarked 24 hours after the event.`,
      link: `/events/${alert.shareSlug}`,
      idempotencyKey: alert.idempotencyKey,
    });
  }

  if (!ctx.kv) return;
  const [next] = await ctx.db
    .select({ endsAt: event.endsAt })
    .from(event)
    .where(and(ne(event.status, "cancelled"), gt(event.endsAt, cutoff), hasUnmarkedAttendanceSql()))
    .orderBy(asc(event.endsAt))
    .limit(1);

  if (!next) return;
  const wakeAt = new Date(
    Math.max(next.endsAt.getTime() + ATTENDANCE_ALERT_DELAY_MS, ctx.now.getTime() + 1),
  );
  await markDue(ctx.kv, wakeAt);
}

registerTickHook(ATTENDANCE_ALERT_TICK_HOOK, runAttendanceAlertTick);
