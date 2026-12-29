import { and, asc, eq, inArray, isNull, notExists, or } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { alias } from "drizzle-orm/pg-core";

import {
  event,
  guest,
  ledgerEntry,
  member,
  rsvp,
  series,
  seriesCaptain,
  type AdhocFeeMode,
} from "../../../db/schema";
import { waiverCoverSek } from "../../domain/ledger";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import { idempotent } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import type { CurrentMember, PublishOgPort } from "../core/ports";
import { canMemberAccessEvent } from "../events/audience";
import { eventsDeps } from "../events/deps";
import { isEventInDraftTerm } from "../events/model";
import { canManageEventInTx, eventOgKey, ogSnapshot } from "../events/rules";
import { createLedgerService } from "../ledger/service";
import { createNotifyPort } from "../notifications/notify";
import type { AppEnv } from "../types";
import { closeEventLocked } from "./close";
import { resolveEventBookingPolicy } from "./policy";
import { eventSeatFeeSek } from "./refill";

const CANCEL_PATH = "/events/:id/cancel";
const DETAILS_PATH = "/events/:id/details";

export const FREE_CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STATUSES = ["requested", "confirmed", "waitlisted", "offered"] as const;

const stockholmDeadlineFmt = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "Europe/Stockholm",
});

function formatStockholmDeadline(d: Date): string {
  return stockholmDeadlineFmt.format(d);
}

async function resolveEventContactNames(
  tx: Tx,
  e: Pick<typeof event.$inferSelect, "seriesId" | "createdBy">,
): Promise<string> {
  if (e.seriesId !== null) {
    const captains = await tx
      .select({ displayName: member.displayName })
      .from(seriesCaptain)
      .innerJoin(member, eq(member.id, seriesCaptain.memberId))
      .where(and(eq(seriesCaptain.seriesId, e.seriesId), eq(member.status, "active")))
      .orderBy(asc(member.displayName), asc(member.id));
    if (captains.length > 0) return captains.map((c) => c.displayName).join(", ");
  }
  const [creator] = await tx
    .select({ displayName: member.displayName, status: member.status })
    .from(member)
    .where(eq(member.id, e.createdBy))
    .limit(1);
  if (creator && creator.status === "active") return creator.displayName;
  const [anyAdmin] = await tx
    .select({ displayName: member.displayName })
    .from(member)
    .where(and(eq(member.role, "admin"), eq(member.status, "active")))
    .orderBy(asc(member.displayName), asc(member.id))
    .limit(1);
  return anyAdmin?.displayName ?? "a club admin";
}

export function isInMaterialChangeWindow(e: { materialChangeAt: Date | null }, now: Date): boolean {
  return (
    e.materialChangeAt !== null &&
    now.getTime() < e.materialChangeAt.getTime() + FREE_CANCEL_WINDOW_MS
  );
}

async function reverseIfNotPartiallyWaived(
  tx: Tx,
  clock: Clock,
  ledger: ReturnType<typeof createLedgerService>,
  itemizedCache: Map<string, Awaited<ReturnType<typeof ledger.itemize>>>,
  row: { id: string; memberId: string; amountSek: number },
  eventId: string,
  keyPrefix: string,
  actorId?: string,
): Promise<"reversed" | "review_needed"> {
  let itemized = itemizedCache.get(row.memberId);
  if (!itemized) {
    itemized = await ledger.itemize(row.memberId);
    itemizedCache.set(row.memberId, itemized);
  }
  const cover = waiverCoverSek(
    itemized.items.map((i) => i.entry),
    row.id,
  );
  if (cover > 0) {
    await audit(
      tx,
      clock,
      {
        actorId: actorId ?? null,
        action: "ledger.reversal_review_needed",
        entity: "ledger_entry",
        entityId: row.id,
        after: {
          entryId: row.id,
          memberId: row.memberId,
          eventId,
          amountSek: row.amountSek,
          waiverCoverSek: cover,
          reason: "partially_waived_charge",
        },
      },
      crypto.randomUUID(),
    );
    return "review_needed";
  }
  await ledger.reverse({
    entryId: row.id,
    idempotencyKey: `${keyPrefix}:${row.id}`,
  });
  return "reversed";
}

/**
 * Reverses unreversed charges for a member (or scoped seats on `v2`) on an event.
 * On `v2`, reverses only targeted seats' `activeChargeEntryId` (skipping reused member
 * charges) and clears attribution; never runs a broad member-wide charge query.
 * Partially waived charges are skipped and audited as `ledger.reversal_review_needed`.
 */
export async function reverseMemberEventCharges(
  tx: Tx,
  clock: Clock,
  input: {
    eventId: string;
    memberId: string;
    guestId?: string;
    seatScope?: { includeMember?: boolean; guestIds?: readonly string[] };
    actorId?: string;
    keyPrefix: string;
  },
): Promise<number> {
  const [e] = await tx.select().from(event).where(eq(event.id, input.eventId));
  if (!e) return 0;

  const reversal = alias(ledgerEntry, "reversal");
  let unreversed: Array<{ id: string; memberId: string; amountSek: number }>;

  if (resolveEventBookingPolicy(e) === "v2") {
    const includeMember = input.seatScope?.includeMember === true;
    const guestIds =
      input.seatScope?.guestIds !== undefined
        ? [...new Set(input.seatScope.guestIds)]
        : input.guestId !== undefined
          ? [input.guestId]
          : [];
    const targetEntryIds: string[] = [];

    if (includeMember) {
      const [row] = await tx
        .select({
          id: rsvp.id,
          activeChargeEntryId: rsvp.activeChargeEntryId,
          activeChargeReused: rsvp.activeChargeReused,
        })
        .from(rsvp)
        .where(and(eq(rsvp.eventId, input.eventId), eq(rsvp.memberId, input.memberId)));
      if (row) {
        if (row.activeChargeEntryId && !row.activeChargeReused) {
          targetEntryIds.push(row.activeChargeEntryId);
        }
        await tx
          .update(rsvp)
          .set({ activeChargeEntryId: null, activeChargeReused: false })
          .where(eq(rsvp.id, row.id));
      }
    }

    if (guestIds.length > 0) {
      const guestRows = await tx
        .select({ id: guest.id, activeChargeEntryId: guest.activeChargeEntryId })
        .from(guest)
        .where(
          and(
            eq(guest.eventId, input.eventId),
            eq(guest.hostMemberId, input.memberId),
            inArray(guest.id, guestIds),
          ),
        );
      for (const g of guestRows) {
        if (g.activeChargeEntryId) targetEntryIds.push(g.activeChargeEntryId);
      }
      if (guestRows.length > 0) {
        await tx
          .update(guest)
          .set({ activeChargeEntryId: null })
          .where(
            inArray(
              guest.id,
              guestRows.map((g) => g.id),
            ),
          );
      }
    }

    if (targetEntryIds.length === 0) return 0;
    unreversed = await tx
      .select({
        id: ledgerEntry.id,
        memberId: ledgerEntry.memberId,
        amountSek: ledgerEntry.amountSek,
      })
      .from(ledgerEntry)
      .where(
        and(
          inArray(ledgerEntry.id, targetEntryIds),
          eq(ledgerEntry.eventId, input.eventId),
          eq(ledgerEntry.memberId, input.memberId),
          eq(ledgerEntry.kind, "charge"),
          notExists(
            tx
              .select({ id: reversal.id })
              .from(reversal)
              .where(eq(reversal.reversesEntryId, ledgerEntry.id)),
          ),
        ),
      )
      .orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id));
  } else {
    let scopeFilter;
    if (input.seatScope !== undefined || input.guestId !== undefined) {
      const includeMember = input.seatScope?.includeMember === true;
      const guestIds =
        input.seatScope?.guestIds !== undefined
          ? [...new Set(input.seatScope.guestIds)]
          : input.guestId !== undefined
            ? [input.guestId]
            : [];
      if (!includeMember && guestIds.length === 0) return 0;
      const scopeClauses = [
        ...(includeMember ? [isNull(ledgerEntry.guestId)] : []),
        ...(guestIds.length > 0 ? [inArray(ledgerEntry.guestId, guestIds)] : []),
      ];
      scopeFilter = scopeClauses.length === 1 ? scopeClauses[0] : or(...scopeClauses);
    }
    unreversed = await tx
      .select({
        id: ledgerEntry.id,
        memberId: ledgerEntry.memberId,
        amountSek: ledgerEntry.amountSek,
      })
      .from(ledgerEntry)
      .where(
        and(
          eq(ledgerEntry.eventId, input.eventId),
          eq(ledgerEntry.memberId, input.memberId),
          eq(ledgerEntry.kind, "charge"),
          scopeFilter,
          notExists(
            tx
              .select({ id: reversal.id })
              .from(reversal)
              .where(eq(reversal.reversesEntryId, ledgerEntry.id)),
          ),
        ),
      )
      .orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id));
  }

  if (unreversed.length === 0) return 0;

  const ledger = createLedgerService({ db: tx, clock });
  const itemizedCache = new Map<string, Awaited<ReturnType<typeof ledger.itemize>>>();
  let reversed = 0;
  for (const row of unreversed) {
    const outcome = await reverseIfNotPartiallyWaived(
      tx,
      clock,
      ledger,
      itemizedCache,
      row,
      input.eventId,
      input.keyPrefix,
      input.actorId,
    );
    if (outcome === "reversed") {
      reversed += 1;
    }
  }
  return reversed;
}

/**
 * Shared commitment-safe edit guard for both `/events/:id/details` and
 * `/series/:id/occurrences/:eventId` (S14.1).
 */
export async function validateCommitmentSafeEdit(
  tx: Tx,
  e: typeof event.$inferSelect,
  next: {
    adhocFee?: number;
    adhocFeeMode?: AdhocFeeMode;
    rsvpCloseAt?: Date;
  },
  now: Date,
): Promise<{ ok: true } | { ok: false; error: "event_closed" | "commitment_protected" }> {
  const touchesTerms =
    next.adhocFee !== undefined ||
    next.adhocFeeMode !== undefined ||
    next.rsvpCloseAt !== undefined;
  if (!touchesTerms) return { ok: true };

  if (
    e.status !== "scheduled" ||
    e.closedProcessedAt !== null ||
    e.settledShareSek !== null ||
    e.rsvpCloseAt <= now
  ) {
    return { ok: false, error: "event_closed" };
  }

  const feeChanged = next.adhocFee !== undefined && next.adhocFee !== e.adhocFee;
  const modeChanged = next.adhocFeeMode !== undefined && next.adhocFeeMode !== e.adhocFeeMode;
  const closeEarlier =
    next.rsvpCloseAt !== undefined && next.rsvpCloseAt.getTime() < e.rsvpCloseAt.getTime();
  if (!feeChanged && !modeChanged && !closeEarlier) return { ok: true };

  if (e.kind !== "member_oneoff") {
    const [active] = await tx
      .select({ id: rsvp.id })
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), inArray(rsvp.status, [...ACTIVE_STATUSES])))
      .limit(1);
    if (active) {
      const nextFee = next.adhocFee ?? e.adhocFee;
      if (modeChanged) return { ok: false, error: "commitment_protected" };
      if (e.adhocFee > 0 !== nextFee > 0) return { ok: false, error: "commitment_protected" };
      if (nextFee > e.adhocFee) return { ok: false, error: "commitment_protected" };
      if (closeEarlier) return { ok: false, error: "commitment_protected" };
    }
  }

  return { ok: true };
}

export type EventChangeResult =
  | { readonly ok: true; readonly event: typeof event.$inferSelect }
  | {
      readonly ok: false;
      readonly error:
        | "not_found"
        | "forbidden"
        | "invalid_body"
        | "event_cancelled"
        | "event_ended"
        | "event_read_only"
        | "event_closed"
        | "commitment_protected";
    };

type EventChangeTxResult =
  | { readonly ok: true; readonly event: typeof event.$inferSelect; readonly isDraft: boolean }
  | Extract<EventChangeResult, { readonly ok: false }>;

async function refreshOg(
  publishOg: PublishOgPort,
  row: typeof event.$inferSelect,
  onOgError?: (error: unknown) => void,
): Promise<void> {
  try {
    await publishOg.publishOg({ key: eventOgKey(row.shareSlug), html: ogSnapshot(row) });
  } catch (error) {
    onOgError?.(error);
  }
}

export async function cancelEvent(
  db: Db,
  clock: Clock,
  input: {
    eventId: string;
    actor: CurrentMember;
    publishOg: PublishOgPort;
    onOgError?: (error: unknown) => void;
  },
): Promise<EventChangeResult> {
  const now = clock.now();
  const [peek] = await db
    .select({ seriesId: event.seriesId })
    .from(event)
    .where(eq(event.id, input.eventId));
  if (!peek) return { ok: false, error: "not_found" };

  const result = await db.transaction(async (tx): Promise<EventChangeTxResult> => {
    if (peek.seriesId !== null) {
      await tx
        .select({ id: series.id })
        .from(series)
        .where(eq(series.id, peek.seriesId))
        .for("update");
    }
    const [e] = await tx.select().from(event).where(eq(event.id, input.eventId)).for("update");
    if (!e || e.seriesId !== peek.seriesId) return { ok: false, error: "not_found" };
    if (!(await canManageEventInTx(tx, input.actor, e))) return { ok: false, error: "forbidden" };
    if (e.status === "cancelled") return { ok: false, error: "event_cancelled" };
    if (e.status === "completed" || e.endsAt <= now) return { ok: false, error: "event_ended" };

    const [updated] = await tx
      .update(event)
      .set({ status: "cancelled" })
      .where(eq(event.id, e.id))
      .returning();
    if (!updated) throw new Error("cancelEvent: update returned no row");

    const activeRsvps = await tx
      .select({ id: rsvp.id, memberId: rsvp.memberId })
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), inArray(rsvp.status, [...ACTIVE_STATUSES])));

    const activeGuests = await tx
      .select({ id: guest.id, hostMemberId: guest.hostMemberId })
      .from(guest)
      .where(and(eq(guest.eventId, e.id), inArray(guest.status, [...ACTIVE_STATUSES])));

    const rsvpIds = activeRsvps.map((r) => r.id);
    if (rsvpIds.length > 0) {
      await tx
        .update(rsvp)
        .set({ status: "cancelled", cancelledAt: now })
        .where(inArray(rsvp.id, rsvpIds));
    }

    if (activeGuests.length > 0) {
      await tx
        .update(guest)
        .set({ status: "cancelled" })
        .where(and(eq(guest.eventId, e.id), inArray(guest.status, [...ACTIVE_STATUSES])));
    }

    const reversal = alias(ledgerEntry, "reversal");
    const unreversed = await tx
      .select({
        id: ledgerEntry.id,
        memberId: ledgerEntry.memberId,
        amountSek: ledgerEntry.amountSek,
      })
      .from(ledgerEntry)
      .where(
        and(
          eq(ledgerEntry.eventId, e.id),
          eq(ledgerEntry.kind, "charge"),
          notExists(
            tx
              .select({ id: reversal.id })
              .from(reversal)
              .where(eq(reversal.reversesEntryId, ledgerEntry.id)),
          ),
        ),
      )
      .orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id));

    const ledger = createLedgerService({ db: tx, clock });
    const itemizedCache = new Map<string, Awaited<ReturnType<typeof ledger.itemize>>>();
    let reversedCount = 0;
    let reviewNeededCount = 0;
    const reversedMembers = new Set<string>();
    const reviewMembers = new Set<string>();
    for (const row of unreversed) {
      const outcome = await reverseIfNotPartiallyWaived(
        tx,
        clock,
        ledger,
        itemizedCache,
        row,
        e.id,
        "event-cancel",
        input.actor.id,
      );
      if (outcome === "reversed") {
        reversedCount += 1;
        reversedMembers.add(row.memberId);
      } else {
        reviewNeededCount += 1;
        reviewMembers.add(row.memberId);
      }
    }

    const notifyMemberIds = new Set<string>([
      ...activeRsvps.map((r) => r.memberId),
      ...activeGuests.map((g) => g.hostMemberId),
      ...unreversed.map((u) => u.memberId),
    ]);
    const notify = createNotifyPort({ db: tx, clock });
    for (const memberId of notifyMemberIds) {
      const hadReversal = reversedMembers.has(memberId);
      const hadReview = reviewMembers.has(memberId);
      const canOpen = await canMemberAccessEvent(tx, memberId, updated);
      const body =
        hadReversal && hadReview
          ? `${updated.title} has been cancelled. Eligible charges have been reversed and a partially waived charge is queued for admin review.`
          : hadReview
            ? `${updated.title} has been cancelled. Your partially waived charge is queued for admin review.`
            : hadReversal
              ? `${updated.title} has been cancelled. Any charges have been reversed.`
              : `${updated.title} has been cancelled.`;
      await notify.notify({
        memberId,
        category: "event_changes",
        title: "Event cancelled",
        body,
        link: canOpen ? `/events/${updated.shareSlug}` : `/history?eventId=${updated.id}`,
        idempotencyKey: `event-cancel-notify:${updated.id}:${memberId}`,
      });
    }

    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: "event.cancel",
        entity: "event",
        entityId: updated.id,
        before: { status: e.status },
        after: { status: "cancelled", reversedCount, reviewNeededCount },
      },
      crypto.randomUUID(),
    );

    await publishEvent(tx, clock, {
      id: `evo_cancel_${updated.id}`,
      type: "event_cancelled",
      payload: { eventId: updated.id },
    });

    const isDraft = await isEventInDraftTerm(tx, updated);
    return { ok: true, event: updated, isDraft };
  });

  if (result.ok) {
    if (!result.isDraft) {
      await refreshOg(input.publishOg, result.event, input.onOgError);
    }
    return { ok: true, event: result.event };
  }
  return result;
}

export interface EventDetailsPatch {
  title?: string;
  location?: string | null;
  startsAt?: Date;
  endsAt?: Date;
  rsvpCloseAt?: Date;
  adhocFee?: number;
  adhocFeeMode?: AdhocFeeMode;
}

const ALLOWED_PATCH_KEYS = new Set([
  "title",
  "location",
  "startsAt",
  "endsAt",
  "rsvpCloseAt",
  "adhocFee",
  "adhocFeeMode",
]);

function parseIsoDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseDetailsPatch(body: unknown): EventDetailsPatch | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const entries = Object.entries(body as Record<string, unknown>);
  if (entries.length === 0) return null;

  const patch: EventDetailsPatch = {};
  for (const [key, value] of entries) {
    if (!ALLOWED_PATCH_KEYS.has(key)) return null;
    if (key === "title") {
      if (typeof value !== "string" || value.trim() === "" || value.trim().length > 120) {
        return null;
      }
      patch.title = value.trim();
    } else if (key === "location") {
      if (value !== null && typeof value !== "string") return null;
      const trimmed = value === null ? "" : value.trim();
      if (trimmed.length > 200) return null;
      patch.location = trimmed === "" ? null : trimmed;
    } else if (key === "startsAt") {
      const d = parseIsoDate(value);
      if (!d) return null;
      patch.startsAt = d;
    } else if (key === "endsAt") {
      const d = parseIsoDate(value);
      if (!d) return null;
      patch.endsAt = d;
    } else if (key === "rsvpCloseAt") {
      const d = parseIsoDate(value);
      if (!d) return null;
      patch.rsvpCloseAt = d;
    } else if (key === "adhocFee") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
      patch.adhocFee = value;
    } else if (key === "adhocFeeMode") {
      if (value !== "per_person" && value !== "total") return null;
      patch.adhocFeeMode = value;
    }
  }
  return patch;
}

export async function updateEventDetails(
  db: Db,
  clock: Clock,
  input: {
    eventId: string;
    actor: CurrentMember;
    patch: EventDetailsPatch;
    publishOg: PublishOgPort;
    onOgError?: (error: unknown) => void;
  },
): Promise<EventChangeResult> {
  const now = clock.now();
  const [peek] = await db
    .select({ seriesId: event.seriesId })
    .from(event)
    .where(eq(event.id, input.eventId));
  if (!peek) return { ok: false, error: "not_found" };

  const result = await db.transaction(async (tx): Promise<EventChangeTxResult> => {
    if (peek.seriesId !== null) {
      await tx
        .select({ id: series.id })
        .from(series)
        .where(eq(series.id, peek.seriesId))
        .for("update");
    }
    let [e] = await tx.select().from(event).where(eq(event.id, input.eventId)).for("update");
    if (!e || e.seriesId !== peek.seriesId) return { ok: false, error: "not_found" };
    if (!(await canManageEventInTx(tx, input.actor, e))) return { ok: false, error: "forbidden" };
    if (e.status === "cancelled") return { ok: false, error: "event_cancelled" };
    if (e.status === "completed" || e.endsAt <= now) return { ok: false, error: "event_read_only" };

    const isDraft = await isEventInDraftTerm(tx, e);
    if (e.status === "scheduled" && e.closedProcessedAt === null && e.rsvpCloseAt <= now) {
      if (!isDraft) {
        const closed = await closeEventLocked(tx, clock, e);
        if (closed) e = closed;
      }
    }

    const { patch } = input;
    if (
      patch.adhocFee !== undefined ||
      patch.adhocFeeMode !== undefined ||
      patch.rsvpCloseAt !== undefined
    ) {
      if (e.status !== "scheduled" || e.closedProcessedAt !== null || e.settledShareSek !== null) {
        return { ok: false, error: "event_closed" };
      }
      const feeChanged = patch.adhocFee !== undefined && patch.adhocFee !== e.adhocFee;
      const modeChanged = patch.adhocFeeMode !== undefined && patch.adhocFeeMode !== e.adhocFeeMode;
      if (
        e.kind !== "member_oneoff" &&
        input.actor.role !== "admin" &&
        (feeChanged || modeChanged)
      ) {
        return { ok: false, error: "forbidden" };
      }
      if (e.kind === "series" && patch.adhocFeeMode === "total") {
        return { ok: false, error: "invalid_body" };
      }
      const nextFee = patch.adhocFee ?? e.adhocFee;
      const nextFeeMode = patch.adhocFeeMode ?? e.adhocFeeMode;
      if (nextFeeMode === "total" && nextFee < 1) {
        return { ok: false, error: "invalid_body" };
      }
    }

    const nextStartsAt = patch.startsAt ?? e.startsAt;
    const nextEndsAt = patch.endsAt ?? e.endsAt;
    const nextRsvpCloseAt = patch.rsvpCloseAt ?? e.rsvpCloseAt;
    if (nextEndsAt <= nextStartsAt) return { ok: false, error: "invalid_body" };
    if (e.status === "scheduled" && nextRsvpCloseAt > nextStartsAt) {
      return { ok: false, error: "invalid_body" };
    }

    const safe = await validateCommitmentSafeEdit(
      tx,
      e,
      {
        ...(patch.adhocFee !== undefined ? { adhocFee: patch.adhocFee } : {}),
        ...(patch.adhocFeeMode !== undefined ? { adhocFeeMode: patch.adhocFeeMode } : {}),
        ...(patch.rsvpCloseAt !== undefined ? { rsvpCloseAt: patch.rsvpCloseAt } : {}),
      },
      now,
    );
    if (!safe.ok) return { ok: false, error: safe.error };

    const timeChanged =
      (patch.startsAt !== undefined && patch.startsAt.getTime() !== e.startsAt.getTime()) ||
      (patch.endsAt !== undefined && patch.endsAt.getTime() !== e.endsAt.getTime());
    const locationChanged = patch.location !== undefined && patch.location !== e.location;
    const isMaterialAfterClose = e.status === "closed" && (timeChanged || locationChanged);

    const [updated] = await tx
      .update(event)
      .set({
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.location !== undefined ? { location: patch.location } : {}),
        ...(patch.startsAt !== undefined ? { startsAt: patch.startsAt } : {}),
        ...(patch.endsAt !== undefined ? { endsAt: patch.endsAt } : {}),
        ...(patch.rsvpCloseAt !== undefined ? { rsvpCloseAt: patch.rsvpCloseAt } : {}),
        ...(patch.adhocFee !== undefined ? { adhocFee: patch.adhocFee } : {}),
        ...(patch.adhocFeeMode !== undefined ? { adhocFeeMode: patch.adhocFeeMode } : {}),
        ...(isMaterialAfterClose ? { materialChangeAt: now } : {}),
      })
      .where(eq(event.id, e.id))
      .returning();
    if (!updated) throw new Error("updateEventDetails: update returned no row");

    if (isMaterialAfterClose) {
      const activeRsvps = await tx
        .select({ memberId: rsvp.memberId })
        .from(rsvp)
        .where(and(eq(rsvp.eventId, e.id), inArray(rsvp.status, [...ACTIVE_STATUSES])));
      const activeIndepGuests = await tx
        .select({ hostMemberId: guest.hostMemberId, name: guest.name })
        .from(guest)
        .where(
          and(
            eq(guest.eventId, e.id),
            isNull(guest.rsvpId),
            inArray(guest.status, [...ACTIVE_STATUSES]),
          ),
        )
        .orderBy(asc(guest.requestedAt), asc(guest.id));

      const freeUntil = new Date(
        Math.min(now.getTime() + FREE_CANCEL_WINDOW_MS, updated.startsAt.getTime()),
      );
      const deadlineStr = formatStockholmDeadline(freeUntil);
      const contactNames = await resolveEventContactNames(tx, updated);
      const feeSek = eventSeatFeeSek(updated);
      const feePart = feeSek > 0 ? ` (${String(feeSek)} kr)` : "";

      const indepGuestNamesByPayer = new Map<string, string[]>();
      for (const g of activeIndepGuests) {
        const list = indepGuestNamesByPayer.get(g.hostMemberId) ?? [];
        list.push(g.name);
        indepGuestNamesByPayer.set(g.hostMemberId, list);
      }

      const activeRsvpMemberIds = new Set(activeRsvps.map((r) => r.memberId));
      const notify = createNotifyPort({ db: tx, clock });
      for (const memberId of activeRsvpMemberIds) {
        const canOpen = await canMemberAccessEvent(tx, memberId, updated);
        const guestNamesList = indepGuestNamesByPayer.get(memberId);
        const body =
          guestNamesList && guestNamesList.length > 0
            ? `${updated.title} details changed (date, time, or location). You can cancel${feePart} for free before ${deadlineStr}. Your guest ${guestNamesList.join(", ")} (${String(feeSek)} kr) can also be cancelled for free before ${deadlineStr}. Contact ${contactNames} to cancel your guest or if you need help.`
            : `${updated.title} details changed (date, time, or location). You can cancel${feePart} for free before ${deadlineStr}. Contact ${contactNames} if you need help.`;
        await notify.notify({
          memberId,
          category: "event_changes",
          title: "Event updated",
          body,
          link: canOpen ? `/events/${updated.shareSlug}` : `/history?eventId=${updated.id}`,
          idempotencyKey: `event-change-notify:${updated.id}:${String(now.getTime())}:${memberId}`,
        });
      }

      for (const [payerId, names] of indepGuestNamesByPayer) {
        if (activeRsvpMemberIds.has(payerId)) continue;
        const canOpen = await canMemberAccessEvent(tx, payerId, updated);
        const guestNames = names.join(", ");
        await notify.notify({
          memberId: payerId,
          category: "event_changes",
          title: "Event updated",
          body: `${updated.title} details changed (date, time, or location). Your guest ${guestNames} (${String(feeSek)} kr) can be cancelled for free before ${deadlineStr}. Contact ${contactNames} to cancel.`,
          link: canOpen ? `/events/${updated.shareSlug}` : `/history?eventId=${updated.id}`,
          idempotencyKey: `event-change-notify:${updated.id}:${String(now.getTime())}:${payerId}`,
        });
      }

      await publishEvent(tx, clock, {
        id: `evo_change_${updated.id}_${String(now.getTime())}`,
        type: "event_material_change",
        payload: { eventId: updated.id, materialChangeAt: now.toISOString() },
      });
    }

    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: isMaterialAfterClose ? "event.material_change" : "event.update",
        entity: "event",
        entityId: updated.id,
        before: {
          title: e.title,
          location: e.location,
          startsAt: e.startsAt.toISOString(),
          endsAt: e.endsAt.toISOString(),
          rsvpCloseAt: e.rsvpCloseAt.toISOString(),
          adhocFee: e.adhocFee,
          adhocFeeMode: e.adhocFeeMode,
        },
        after: {
          title: updated.title,
          location: updated.location,
          startsAt: updated.startsAt.toISOString(),
          endsAt: updated.endsAt.toISOString(),
          rsvpCloseAt: updated.rsvpCloseAt.toISOString(),
          adhocFee: updated.adhocFee,
          adhocFeeMode: updated.adhocFeeMode,
          materialChangeAt: updated.materialChangeAt?.toISOString() ?? null,
        },
      },
      crypto.randomUUID(),
    );

    return { ok: true, event: updated, isDraft };
  });

  if (result.ok) {
    if (!result.isDraft) {
      await refreshOg(input.publishOg, result.event, input.onOgError);
    }
    return { ok: true, event: result.event };
  }
  return result;
}

const actorOf = requireActor;

function reply(c: Context<AppEnv>, result: EventChangeResult) {
  if (result.ok) {
    return c.json({
      event: {
        id: result.event.id,
        slug: result.event.shareSlug,
        title: result.event.title,
        location: result.event.location,
        startsAt: result.event.startsAt,
        endsAt: result.event.endsAt,
        rsvpCloseAt: result.event.rsvpCloseAt,
        adhocFee: result.event.adhocFee,
        adhocFeeMode: result.event.adhocFeeMode,
        settledShareSek: result.event.settledShareSek,
        status: result.event.status,
        materialChangeAt: result.event.materialChangeAt,
      },
    });
  }
  if (result.error === "not_found") return c.json({ error: "not_found" }, 404);
  if (result.error === "forbidden") return c.json({ error: "forbidden" }, 403);
  if (result.error === "invalid_body") return c.json({ error: "invalid_body" }, 400);
  return c.json({ error: result.error }, 409);
}

export default new Hono<AppEnv>()
  .use(CANCEL_PATH, contextMiddleware())
  .use(DETAILS_PATH, contextMiddleware())
  .post(
    CANCEL_PATH,
    requireGuard("member"),
    idempotent(`POST /api/v1${CANCEL_PATH}`),
    async (c) => {
      const result = await cancelEvent(c.var.db, c.var.clock, {
        eventId: c.req.param("id"),
        actor: actorOf(c),
        publishOg: eventsDeps().publishOg(c.env),
        onOgError: (error) => {
          c.var.logger.warn("og_publish_failed", { error: String(error) });
        },
      });
      return reply(c, result);
    },
  )
  .patch(
    DETAILS_PATH,
    requireGuard("member"),
    idempotent(`PATCH /api/v1${DETAILS_PATH}`),
    async (c) => {
      const patch = parseDetailsPatch(await c.req.json().catch(() => null));
      if (!patch) return c.json({ error: "invalid_body" }, 400);
      const result = await updateEventDetails(c.var.db, c.var.clock, {
        eventId: c.req.param("id"),
        actor: actorOf(c),
        patch,
        publishOg: eventsDeps().publishOg(c.env),
        onOgError: (error) => {
          c.var.logger.warn("og_publish_failed", { error: String(error) });
        },
      });
      return reply(c, result);
    },
  );
