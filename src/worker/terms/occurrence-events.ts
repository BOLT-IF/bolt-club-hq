import { and, asc, eq, inArray } from "drizzle-orm";

import { auditLog, event } from "../../../db/schema";
import { localParts } from "../../domain/recurrence";
import type { Db, Tx } from "../core/db/client";

export async function loadOccurrenceEvents(db: Db | Tx, seriesIds: readonly string[]) {
  if (seriesIds.length === 0) return [];

  const rows = await db
    .select({ event, creation: auditLog.after })
    .from(event)
    .leftJoin(
      auditLog,
      and(
        eq(auditLog.entityId, event.id),
        eq(auditLog.entity, "event"),
        eq(auditLog.action, "event.create"),
      ),
    )
    .where(inArray(event.seriesId, seriesIds))
    .orderBy(asc(event.startsAt), asc(event.id));

  return rows.map(({ event: row, creation }) => {
    const currentDate = localParts(row.startsAt).date;
    return { event: row, currentDate, originalDate: readOriginalDate(creation) ?? currentDate };
  });
}

function readOriginalDate(creation: string | null): string | null {
  if (creation === null) return null;
  try {
    const snapshot = JSON.parse(creation) as { startsAt?: unknown } | null;
    if (typeof snapshot?.startsAt !== "string") return null;
    const startsAt = new Date(snapshot.startsAt);
    return Number.isNaN(startsAt.getTime()) ? null : localParts(startsAt).date;
  } catch {
    return null;
  }
}

export type OccurrenceEvent = Awaited<ReturnType<typeof loadOccurrenceEvents>>[number];

/** A moved event still represents the recurrence date on which it was created. */
export function occupiedOccurrenceDates(events: readonly OccurrenceEvent[]): Set<string> {
  const dates = new Set<string>();
  for (const { currentDate, originalDate } of events) {
    dates.add(currentDate);
    dates.add(originalDate);
  }
  return dates;
}
