import { and, eq, exists, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";

import {
  event,
  eventEligibleMember,
  member,
  pass,
  rsvp,
  series,
  seriesCaptain,
  seriesInvitedMember,
} from "../../../db/schema";
import type { Db, Tx } from "../core/db/client";
import type { CurrentMember } from "../core/ports";

export type EventAudienceKind = "all" | "series" | "members";

export const ACTIVE_BOOKING_STATUSES = ["requested", "confirmed", "waitlisted", "offered"] as const;

export interface EventAudienceTarget {
  readonly id: string;
  readonly seriesId?: string | null;
  readonly createdBy: string;
  readonly audienceKind: string;
  readonly audienceSeriesId: string | null;
}

const unique = (ids: readonly string[]): string[] => [...new Set(ids)].sort();

async function getSeriesAccessMode(
  db: Db | Tx,
  seriesId: string,
): Promise<"open" | "restricted" | null> {
  const [row] = await db
    .select({ accessMode: series.accessMode })
    .from(series)
    .where(eq(series.id, seriesId))
    .limit(1);
  return row?.accessMode ?? null;
}

async function hasRestrictedSeriesCredential(
  db: Db | Tx,
  memberId: string,
  seriesId: string,
): Promise<boolean> {
  const [captain, invite, activePass] = await Promise.all([
    db
      .select({ memberId: seriesCaptain.memberId })
      .from(seriesCaptain)
      .where(and(eq(seriesCaptain.seriesId, seriesId), eq(seriesCaptain.memberId, memberId)))
      .limit(1),
    db
      .select({ memberId: seriesInvitedMember.memberId })
      .from(seriesInvitedMember)
      .where(
        and(eq(seriesInvitedMember.seriesId, seriesId), eq(seriesInvitedMember.memberId, memberId)),
      )
      .limit(1),
    db
      .select({ id: pass.id })
      .from(pass)
      .where(
        and(eq(pass.seriesId, seriesId), eq(pass.memberId, memberId), eq(pass.status, "active")),
      )
      .limit(1),
  ]);
  return captain.length > 0 || invite.length > 0 || activePass.length > 0;
}

/**
 * Whether `actor` may access `seriesId` (view dates, buy passes, target with one-offs).
 * Queries live credentials from the DB rather than trusting cached `actor.seriesIds`.
 */
export async function canAccessSeries(
  db: Db | Tx,
  actor: CurrentMember | null,
  seriesId: string,
): Promise<boolean> {
  if (!actor || actor.status !== "active") return false;
  const mode = await getSeriesAccessMode(db, seriesId);
  if (!mode) return false;
  if (mode === "open" || actor.role === "admin") return true;
  return hasRestrictedSeriesCredential(db, actor.id, seriesId);
}

/** Batched version of `canAccessSeries` (avoids N+1 queries on list endpoints). */
export async function filterAccessibleSeries<T extends { id: string; accessMode?: string }>(
  db: Db | Tx,
  actor: CurrentMember | null,
  rows: readonly T[],
): Promise<T[]> {
  if (!actor || actor.status !== "active" || rows.length === 0) return [];
  if (actor.role === "admin") return [...rows];

  const missingModeIds = unique(rows.filter((r) => r.accessMode === undefined).map((r) => r.id));
  const modeById = new Map<string, string>();
  for (const r of rows) {
    if (r.accessMode !== undefined) modeById.set(r.id, r.accessMode);
  }
  if (missingModeIds.length > 0) {
    const lookedUp = await db
      .select({ id: series.id, accessMode: series.accessMode })
      .from(series)
      .where(inArray(series.id, missingModeIds));
    for (const s of lookedUp) modeById.set(s.id, s.accessMode);
  }

  const restrictedIds = unique(
    rows.filter((r) => modeById.get(r.id) === "restricted").map((r) => r.id),
  );
  if (restrictedIds.length === 0) {
    return rows.filter((r) => modeById.get(r.id) === "open");
  }

  const [captains, invites, passes] = await Promise.all([
    db
      .select({ seriesId: seriesCaptain.seriesId })
      .from(seriesCaptain)
      .where(
        and(inArray(seriesCaptain.seriesId, restrictedIds), eq(seriesCaptain.memberId, actor.id)),
      ),
    db
      .select({ seriesId: seriesInvitedMember.seriesId })
      .from(seriesInvitedMember)
      .where(
        and(
          inArray(seriesInvitedMember.seriesId, restrictedIds),
          eq(seriesInvitedMember.memberId, actor.id),
        ),
      ),
    db
      .select({ seriesId: pass.seriesId })
      .from(pass)
      .where(
        and(
          inArray(pass.seriesId, restrictedIds),
          eq(pass.memberId, actor.id),
          eq(pass.status, "active"),
        ),
      ),
  ]);

  const allowedRestricted = new Set<string>([
    ...captains.map((c) => c.seriesId),
    ...invites.map((i) => i.seriesId),
    ...passes.map((p) => p.seriesId),
  ]);

  return rows.filter((r) => {
    const mode = modeById.get(r.id);
    if (mode === "open") return true;
    if (mode === "restricted") return allowedRestricted.has(r.id);
    return false;
  });
}

/** Active members belonging to the event's configured audience (used for notifications and reminders). */
export async function resolveEventAudience(db: Db | Tx, e: EventAudienceTarget): Promise<string[]> {
  const active = eq(member.status, "active");

  if (e.seriesId != null) {
    const mode = await getSeriesAccessMode(db, e.seriesId);
    if (!mode) return [];
    if (mode === "restricted") {
      const [admins, captains, invites, passes, rsvps] = await Promise.all([
        db
          .select({ id: member.id })
          .from(member)
          .where(and(active, eq(member.role, "admin"))),
        db
          .select({ id: member.id })
          .from(seriesCaptain)
          .innerJoin(member, eq(member.id, seriesCaptain.memberId))
          .where(and(active, eq(seriesCaptain.seriesId, e.seriesId))),
        db
          .select({ id: member.id })
          .from(seriesInvitedMember)
          .innerJoin(member, eq(member.id, seriesInvitedMember.memberId))
          .where(and(active, eq(seriesInvitedMember.seriesId, e.seriesId))),
        db
          .select({ id: member.id })
          .from(pass)
          .innerJoin(member, eq(member.id, pass.memberId))
          .where(and(active, eq(pass.seriesId, e.seriesId), eq(pass.status, "active"))),
        db
          .select({ id: member.id })
          .from(rsvp)
          .innerJoin(member, eq(member.id, rsvp.memberId))
          .where(
            and(active, eq(rsvp.eventId, e.id), inArray(rsvp.status, [...ACTIVE_BOOKING_STATUSES])),
          ),
      ]);
      return unique([
        ...admins.map((r) => r.id),
        ...captains.map((r) => r.id),
        ...invites.map((r) => r.id),
        ...passes.map((r) => r.id),
        ...rsvps.map((r) => r.id),
      ]);
    }
  }

  if (e.audienceKind === "series" && e.audienceSeriesId) {
    const rows = await db
      .select({ id: member.id })
      .from(pass)
      .innerJoin(member, eq(member.id, pass.memberId))
      .where(and(active, eq(pass.seriesId, e.audienceSeriesId), eq(pass.status, "active")));
    return unique(rows.map((r) => r.id));
  }
  if (e.audienceKind === "members") {
    const rows = await db
      .select({ id: member.id })
      .from(eventEligibleMember)
      .innerJoin(member, eq(member.id, eventEligibleMember.memberId))
      .where(and(active, eq(eventEligibleMember.eventId, e.id)));
    return unique(rows.map((r) => r.id));
  }
  const rows = await db.select({ id: member.id }).from(member).where(active);
  return unique(rows.map((r) => r.id));
}

/**
 * Whether `actor` may view and interact with `e`.
 * Series events obey the parent series access policy (no `createdBy` bypass on restricted series);
 * one-off events preserve `audienceKind` plus the organizer/admin rule.
 */
export async function canAccessEvent(
  db: Db | Tx,
  actor: CurrentMember | null,
  e: EventAudienceTarget,
): Promise<boolean> {
  if (!actor || actor.status !== "active") return false;

  if (e.seriesId != null) {
    if (actor.role === "admin") return true;
    const mode = await getSeriesAccessMode(db, e.seriesId);
    if (!mode) return false;
    if (mode === "open") return true;
    if (await hasRestrictedSeriesCredential(db, actor.id, e.seriesId)) return true;
    const [activeRsvp] = await db
      .select({ id: rsvp.id })
      .from(rsvp)
      .where(
        and(
          eq(rsvp.eventId, e.id),
          eq(rsvp.memberId, actor.id),
          inArray(rsvp.status, [...ACTIVE_BOOKING_STATUSES]),
        ),
      )
      .limit(1);
    return activeRsvp !== undefined;
  }

  if (e.audienceKind === "all") return true;
  if (actor.role === "admin" || e.createdBy === actor.id) return true;

  if (e.audienceKind === "series" && e.audienceSeriesId) {
    const [hit] = await db
      .select({ id: pass.id })
      .from(pass)
      .where(
        and(
          eq(pass.seriesId, e.audienceSeriesId),
          eq(pass.memberId, actor.id),
          eq(pass.status, "active"),
        ),
      )
      .limit(1);
    return hit !== undefined;
  }
  if (e.audienceKind === "members") {
    const [hit] = await db
      .select({ memberId: eventEligibleMember.memberId })
      .from(eventEligibleMember)
      .where(and(eq(eventEligibleMember.eventId, e.id), eq(eventEligibleMember.memberId, actor.id)))
      .limit(1);
    return hit !== undefined;
  }
  return false;
}

/** Convenience wrapper that loads a fresh `member` row before checking `canAccessEvent`. */
export async function canMemberAccessEvent(
  db: Db | Tx,
  memberId: string,
  e: EventAudienceTarget,
): Promise<boolean> {
  const [actor] = await db
    .select({ id: member.id, role: member.role, status: member.status })
    .from(member)
    .where(eq(member.id, memberId))
    .limit(1);
  if (!actor) return false;
  return canAccessEvent(db, { ...actor, seriesIds: [] }, e);
}

/**
 * SQL `WHERE` predicate matching `canAccessEvent` for `listEvents` (joins `series` and `term`).
 * Filtering in SQL before `LIMIT` guarantees hidden restricted dates never displace visible events.
 */
export function accessibleEventCondition(db: Db | Tx, actor: CurrentMember): SQL {
  if (actor.role === "admin") return sql`true`;

  const seriesCondition = and(
    isNotNull(event.seriesId),
    or(
      eq(series.accessMode, "open"),
      and(
        eq(series.accessMode, "restricted"),
        or(
          exists(
            db
              .select({ one: sql`1` })
              .from(seriesCaptain)
              .where(
                and(
                  eq(seriesCaptain.seriesId, event.seriesId),
                  eq(seriesCaptain.memberId, actor.id),
                ),
              ),
          ),
          exists(
            db
              .select({ one: sql`1` })
              .from(seriesInvitedMember)
              .where(
                and(
                  eq(seriesInvitedMember.seriesId, event.seriesId),
                  eq(seriesInvitedMember.memberId, actor.id),
                ),
              ),
          ),
          exists(
            db
              .select({ one: sql`1` })
              .from(pass)
              .where(
                and(
                  eq(pass.seriesId, event.seriesId),
                  eq(pass.memberId, actor.id),
                  eq(pass.status, "active"),
                ),
              ),
          ),
          exists(
            db
              .select({ one: sql`1` })
              .from(rsvp)
              .where(
                and(
                  eq(rsvp.eventId, event.id),
                  eq(rsvp.memberId, actor.id),
                  inArray(rsvp.status, [...ACTIVE_BOOKING_STATUSES]),
                ),
              ),
          ),
        ),
      ),
    ),
  );

  const oneoffCondition = and(
    isNull(event.seriesId),
    or(
      eq(event.audienceKind, "all"),
      eq(event.createdBy, actor.id),
      and(
        eq(event.audienceKind, "series"),
        isNotNull(event.audienceSeriesId),
        exists(
          db
            .select({ one: sql`1` })
            .from(pass)
            .where(
              and(
                eq(pass.seriesId, event.audienceSeriesId),
                eq(pass.memberId, actor.id),
                eq(pass.status, "active"),
              ),
            ),
        ),
      ),
      and(
        eq(event.audienceKind, "members"),
        exists(
          db
            .select({ one: sql`1` })
            .from(eventEligibleMember)
            .where(
              and(
                eq(eventEligibleMember.eventId, event.id),
                eq(eventEligibleMember.memberId, actor.id),
              ),
            ),
        ),
      ),
    ),
  );

  return or(seriesCondition, oneoffCondition) as SQL;
}

/** Batched filter for event lists (avoids N+1 queries). */
export async function filterAccessibleEvents<T extends EventAudienceTarget>(
  db: Db | Tx,
  actor: CurrentMember | null,
  events: readonly T[],
): Promise<T[]> {
  if (!actor || actor.status !== "active" || events.length === 0) return [];
  if (actor.role === "admin") return [...events];

  const parentSeriesIds = unique(
    events.filter((e) => e.seriesId != null).map((e) => e.seriesId as string),
  );
  const seriesRows =
    parentSeriesIds.length > 0
      ? await db
          .select({ id: series.id, accessMode: series.accessMode })
          .from(series)
          .where(inArray(series.id, parentSeriesIds))
      : [];
  const modeBySeriesId = new Map(seriesRows.map((s) => [s.id, s.accessMode]));
  const restrictedSeriesIds = unique(
    parentSeriesIds.filter((id) => modeBySeriesId.get(id) === "restricted"),
  );
  const restrictedSeriesSet = new Set(restrictedSeriesIds);

  const restrictedEventIds = unique(
    events
      .filter((e) => e.seriesId != null && restrictedSeriesSet.has(e.seriesId))
      .map((e) => e.id),
  );
  const oneoffSeriesIds = unique(
    events
      .filter(
        (e) =>
          e.seriesId == null &&
          e.audienceKind === "series" &&
          e.audienceSeriesId !== null &&
          e.createdBy !== actor.id,
      )
      .map((e) => e.audienceSeriesId as string),
  );
  const oneoffMemberEventIds = unique(
    events
      .filter((e) => e.seriesId == null && e.audienceKind === "members" && e.createdBy !== actor.id)
      .map((e) => e.id),
  );

  const allPassSeriesIds = unique([...restrictedSeriesIds, ...oneoffSeriesIds]);

  const [captains, seriesInvites, myPasses, activeRsvps, oneoffInvites] = await Promise.all([
    restrictedSeriesIds.length > 0
      ? db
          .select({ seriesId: seriesCaptain.seriesId })
          .from(seriesCaptain)
          .where(
            and(
              inArray(seriesCaptain.seriesId, restrictedSeriesIds),
              eq(seriesCaptain.memberId, actor.id),
            ),
          )
      : Promise.resolve([]),
    restrictedSeriesIds.length > 0
      ? db
          .select({ seriesId: seriesInvitedMember.seriesId })
          .from(seriesInvitedMember)
          .where(
            and(
              inArray(seriesInvitedMember.seriesId, restrictedSeriesIds),
              eq(seriesInvitedMember.memberId, actor.id),
            ),
          )
      : Promise.resolve([]),
    allPassSeriesIds.length > 0
      ? db
          .select({ seriesId: pass.seriesId })
          .from(pass)
          .where(
            and(
              inArray(pass.seriesId, allPassSeriesIds),
              eq(pass.memberId, actor.id),
              eq(pass.status, "active"),
            ),
          )
      : Promise.resolve([]),
    restrictedEventIds.length > 0
      ? db
          .select({ eventId: rsvp.eventId })
          .from(rsvp)
          .where(
            and(
              inArray(rsvp.eventId, restrictedEventIds),
              eq(rsvp.memberId, actor.id),
              inArray(rsvp.status, [...ACTIVE_BOOKING_STATUSES]),
            ),
          )
      : Promise.resolve([]),
    oneoffMemberEventIds.length > 0
      ? db
          .select({ eventId: eventEligibleMember.eventId })
          .from(eventEligibleMember)
          .where(
            and(
              inArray(eventEligibleMember.eventId, oneoffMemberEventIds),
              eq(eventEligibleMember.memberId, actor.id),
            ),
          )
      : Promise.resolve([]),
  ]);

  const captainSet = new Set(captains.map((c) => c.seriesId));
  const seriesInviteSet = new Set(seriesInvites.map((i) => i.seriesId));
  const passSet = new Set(myPasses.map((p) => p.seriesId));
  const activeRsvpSet = new Set(activeRsvps.map((r) => r.eventId));
  const oneoffInviteSet = new Set(oneoffInvites.map((i) => i.eventId));

  return events.filter((e) => {
    if (e.seriesId != null) {
      const mode = modeBySeriesId.get(e.seriesId);
      if (mode === "open") return true;
      if (mode === "restricted") {
        return (
          captainSet.has(e.seriesId) ||
          seriesInviteSet.has(e.seriesId) ||
          passSet.has(e.seriesId) ||
          activeRsvpSet.has(e.id)
        );
      }
      return false;
    }
    if (e.audienceKind === "all" || e.createdBy === actor.id) return true;
    if (e.audienceKind === "series") {
      return e.audienceSeriesId !== null && passSet.has(e.audienceSeriesId);
    }
    if (e.audienceKind === "members") {
      return oneoffInviteSet.has(e.id);
    }
    return false;
  });
}
