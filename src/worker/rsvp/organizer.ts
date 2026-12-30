import { and, asc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { event, guest, member, rsvp, series } from "../../../db/schema";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import { SKIP_IDEMPOTENCY_STORE_HEADER } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import type { CurrentMember, PrepaidPort } from "../core/ports";
import { canAccessEvent, canMemberAccessEvent } from "../events/audience";
import { isEventInDraftTerm } from "../events/model";
import { canManageEventInTx } from "../events/rules";
import { createLedgerService } from "../ledger/service";
import { createNotifyPort } from "../notifications/notify";
import type { AppEnv } from "../types";
import { closeDueEvents } from "./close";
import {
  BOOKING_CONTRACT_HEADER,
  BOOKING_CONTRACT_VERSION,
  findBookingAction,
  recordBookingAction,
  type BookingActionKey,
} from "./contracts";
import { rsvpDeps } from "./deps";
import { isInMaterialChangeWindow, reverseMemberEventCharges } from "./eventchange";
import { inspectLateCancellationCharge, recordLateCancellationCharge } from "./late-cancellation";
import {
  cancelLocked,
  fillInstant,
  toRsvpView,
  type EventRow,
  type GuestRow,
  type RsvpRow,
  type RsvpStatus,
  type RsvpView,
} from "./model";
import {
  buildBookingActionKey,
  checkBookingContract,
  lockBookingEvent,
  reconcilePaidOffers,
} from "./offers";
import {
  CAPTAIN_ADD_WINDOW_MS,
  computeAddPreview,
  computeGuestAddPreview,
  computeRemovePreview,
  countConfirmedSpots,
  expectedAddMatches,
  expectedGuestAddMatches,
  expectedRemoveMatches,
  hydrateAddActionResponse,
  hydrateGuestAddActionResponse,
  hydrateRemoveActionResponse,
  isActiveStatus,
  parseAddExpected,
  parseGuestAddExpected,
  parseRemoveExpected,
  toStoredAddSnapshot,
  toStoredRemoveSnapshot,
  withBookingActionRecovery,
  type AddGuestExpected,
  type AddGuestPreview,
  type AddMemberExpected,
  type AddMemberPreview,
  type RemoveMemberExpected,
  type RemoveMemberPreview,
  type RemoveReason,
  type StoredGuestAddSnapshot,
} from "./organizer-preview";
import { resolveEventContactNames } from "./event-contacts";
import { resolveEventBookingPolicy } from "./policy";
import { runPromotionAndRefill } from "./postclose";
import {
  afterSeatsFilled,
  chargeConfirmedCandidate,
  eventSeatFeeSek,
  isUnsettledTotalEvent,
} from "./refill";

const ADD_PATH = "/events/:id/roster/add";
const ADD_PREVIEW_PATH = "/events/:id/roster/add/preview";
const ADD_GUEST_PATH = "/events/:id/roster/add-guest";
const ADD_GUEST_PREVIEW_PATH = "/events/:id/roster/add-guest/preview";
const REMOVE_PATH = "/events/:id/roster/remove";
const REMOVE_PREVIEW_PATH = "/events/:id/roster/remove/preview";

const MAX_NOTE_LEN = 500;
const MAX_GUEST_NAME_LEN = 80;
const actorOf = (c: Context<AppEnv>): CurrentMember => requireActor(c);
const isRemoveReason = (v: unknown): v is RemoveReason =>
  v === "simple" ||
  v === "player_cancelled" ||
  v === "reduce_headcount" ||
  v === "admin_correction";

function parseAddBody(
  body: unknown,
  allowExpected: boolean,
): {
  memberId: string;
  overrideQueue?: boolean;
  singleEventAccess?: boolean;
  bumpCapacity?: boolean;
  expected?: AddMemberExpected;
} | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  const allowed = allowExpected
    ? new Set(["memberId", "overrideQueue", "singleEventAccess", "bumpCapacity", "expected"])
    : new Set(["memberId", "overrideQueue", "singleEventAccess", "bumpCapacity"]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (typeof obj.memberId !== "string" || obj.memberId.trim() === "") return null;
  if (obj.overrideQueue !== undefined && typeof obj.overrideQueue !== "boolean") return null;
  if (obj.singleEventAccess !== undefined && typeof obj.singleEventAccess !== "boolean") {
    return null;
  }
  if (obj.bumpCapacity !== undefined && typeof obj.bumpCapacity !== "boolean") return null;
  const out: {
    memberId: string;
    overrideQueue?: boolean;
    singleEventAccess?: boolean;
    bumpCapacity?: boolean;
    expected?: AddMemberExpected;
  } = {
    memberId: obj.memberId.trim(),
  };
  if (obj.overrideQueue !== undefined) out.overrideQueue = obj.overrideQueue;
  if (obj.singleEventAccess !== undefined) out.singleEventAccess = obj.singleEventAccess;
  if (obj.bumpCapacity !== undefined) out.bumpCapacity = obj.bumpCapacity;
  if (allowExpected && obj.expected !== undefined) {
    const exp = parseAddExpected(obj.expected);
    if (!exp) return null;
    out.expected = exp;
  }
  return out;
}

function parseGuestAddBody(
  body: unknown,
  allowExpected: boolean,
): {
  hostMemberId: string;
  guestName: string;
  bumpCapacity?: boolean;
  overrideQueue?: boolean;
  expected?: AddGuestExpected;
} | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  const allowed = allowExpected
    ? new Set(["hostMemberId", "guestName", "bumpCapacity", "overrideQueue", "expected"])
    : new Set(["hostMemberId", "guestName", "bumpCapacity"]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (typeof obj.hostMemberId !== "string" || obj.hostMemberId.trim() === "") return null;
  if (typeof obj.guestName !== "string") return null;
  const trimmedName = obj.guestName.trim();
  if (trimmedName.length < 1 || trimmedName.length > MAX_GUEST_NAME_LEN) return null;
  if (obj.bumpCapacity !== undefined && typeof obj.bumpCapacity !== "boolean") return null;
  if (allowExpected && obj.overrideQueue !== undefined && typeof obj.overrideQueue !== "boolean") {
    return null;
  }
  const out: {
    hostMemberId: string;
    guestName: string;
    bumpCapacity?: boolean;
    overrideQueue?: boolean;
    expected?: AddGuestExpected;
  } = {
    hostMemberId: obj.hostMemberId.trim(),
    guestName: trimmedName,
  };
  if (obj.bumpCapacity !== undefined) out.bumpCapacity = obj.bumpCapacity;
  if (allowExpected) {
    if (obj.overrideQueue !== undefined) {
      if (typeof obj.overrideQueue !== "boolean") return null;
      out.overrideQueue = obj.overrideQueue;
    }
    const exp = parseGuestAddExpected(obj.expected);
    if (!exp) return null;
    out.expected = exp;
  }
  return out;
}

function parseRemoveBody(
  body: unknown,
  allowExpected: boolean,
): {
  memberId: string;
  guestId?: string;
  reason?: RemoveReason;
  note?: string;
  restoreCapacity?: boolean;
  expected?: RemoveMemberExpected;
} | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  const allowed = allowExpected
    ? new Set(["memberId", "guestId", "reason", "note", "restoreCapacity", "expected"])
    : new Set(["memberId", "guestId", "reason", "note", "restoreCapacity"]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (typeof obj.memberId !== "string" || obj.memberId.trim() === "") return null;
  const out: {
    memberId: string;
    guestId?: string;
    reason?: RemoveReason;
    note?: string;
    restoreCapacity?: boolean;
    expected?: RemoveMemberExpected;
  } = { memberId: obj.memberId.trim() };
  if (obj.guestId !== undefined) {
    if (typeof obj.guestId !== "string" || obj.guestId.trim() === "") return null;
    out.guestId = obj.guestId.trim();
  }
  if (obj.reason !== undefined) {
    if (!isRemoveReason(obj.reason)) return null;
    out.reason = obj.reason;
  }
  if (obj.note !== undefined) {
    if (typeof obj.note !== "string" || obj.note.length > MAX_NOTE_LEN) return null;
    out.note = obj.note;
  }
  if (obj.restoreCapacity !== undefined) {
    if (typeof obj.restoreCapacity !== "boolean") return null;
    out.restoreCapacity = obj.restoreCapacity;
  }
  if (allowExpected && obj.expected !== undefined) {
    const exp = parseRemoveExpected(obj.expected);
    if (!exp) return null;
    out.expected = exp;
  }
  return out;
}

async function guestsOf(tx: Tx, rsvpId: string): Promise<GuestRow[]> {
  return tx
    .select()
    .from(guest)
    .where(eq(guest.rsvpId, rsvpId))
    .orderBy(asc(guest.requestedAt), asc(guest.id));
}

async function emitRsvpChanged(
  tx: Tx,
  clock: Clock,
  row: RsvpRow,
  previousStatus: RsvpStatus | null,
  guests: number,
  reason: "rsvp" | "cancel" | "promoted",
): Promise<void> {
  await publishEvent(tx, clock, {
    id: `evo_${crypto.randomUUID()}`,
    type: "rsvp_changed",
    payload: {
      eventId: row.eventId,
      memberId: row.memberId,
      rsvpId: row.id,
      status: row.status,
      previousStatus,
      tier: row.tier,
      guests,
      reason,
    },
  });
}

export type OrganizerRosterError =
  | "not_found"
  | "forbidden"
  | "admin_required"
  | "invalid_body"
  | "note_required"
  | "event_read_only"
  | "rsvp_not_closed"
  | "event_not_settled"
  | "member_not_found"
  | "member_inactive"
  | "not_eligible"
  | "event_full"
  | "no_active_rsvp"
  | "guest_not_found"
  | "waiter_must_claim"
  | "cannot_reduce_to_zero"
  | "refresh_required"
  | "idempotency_key_payload_mismatch";

export type OrganizerRosterResult =
  | {
      ok: true;
      rsvp?: RsvpView | null;
      guest?: { id: string; name?: string; hostMemberId?: string; status: RsvpStatus };
      isV2?: boolean;
      skipIdempotencyStore?: boolean;
      capacityBefore?: number;
      capacityAfter?: number;
      reversedSek?: number;
      retainedSek?: number;
      withdrawnOfferCount?: number;
      chargedSek?: number;
    }
  | {
      ok: true;
      replayed: true;
      statusCode: number;
      body: Record<string, unknown>;
      skipIdempotencyStore?: boolean;
    }
  | {
      ok: false;
      error: OrganizerRosterError;
      preview?: AddMemberPreview | AddGuestPreview;
      skipIdempotencyStore?: boolean;
    }
  | {
      ok: false;
      error: "override_required";
      preview: AddMemberPreview | AddGuestPreview;
      skipIdempotencyStore?: boolean;
    }
  | {
      ok: false;
      error: "stale_action";
      reason: "consequence_changed";
      preview: AddMemberPreview | AddGuestPreview | RemoveMemberPreview | null;
      skipIdempotencyStore?: boolean;
    };

async function lockEventForOrganizer(
  tx: Tx,
  eventId: string,
  actor: CurrentMember,
): Promise<{ ok: true; event: EventRow } | { ok: false; error: OrganizerRosterError }> {
  const e = await lockBookingEvent(tx, eventId);
  if (!e) return { ok: false, error: "not_found" };
  if (!(await canManageEventInTx(tx, actor, e))) return { ok: false, error: "forbidden" };
  return { ok: true, event: e };
}

function assertCanAdd(
  e: EventRow,
  actor: CurrentMember,
  now: Date,
): { ok: true } | { ok: false; error: "event_read_only" } {
  if (e.status === "cancelled") return { ok: false, error: "event_read_only" };
  if (actor.role !== "admin" && now.getTime() >= e.endsAt.getTime() + CAPTAIN_ADD_WINDOW_MS) {
    return { ok: false, error: "event_read_only" };
  }
  return { ok: true };
}

function assertCanRemove(
  e: EventRow,
  actor: CurrentMember,
  reason: RemoveReason | undefined,
  now: Date,
  options: { isPreview?: boolean } = {},
): { ok: true } | { ok: false; error: "event_read_only" | "admin_required" } {
  if (e.status === "cancelled") return { ok: false, error: "event_read_only" };
  if (reason === "admin_correction") {
    if (actor.role === "admin") return { ok: true };
    if (options.isPreview && e.status !== "completed" && e.endsAt > now) {
      return { ok: true };
    }
    return { ok: false, error: "admin_required" };
  }
  if (e.status === "completed" || e.endsAt <= now) {
    return { ok: false, error: "event_read_only" };
  }
  return { ok: true };
}

async function applyClosedRemovalCapacity(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  reason: RemoveReason,
  capacityAfter: number,
): Promise<{ updatedEvent: EventRow; withdrawnOfferCount: number }> {
  if (
    reason === "reduce_headcount" ||
    (reason === "admin_correction" && capacityAfter < e.capacity)
  ) {
    const [evRow] = await tx
      .update(event)
      .set({ capacity: capacityAfter })
      .where(eq(event.id, e.id))
      .returning();
    if (!evRow) throw new Error("organizerRemoveMember: capacity update returned no row");
    if (reason === "reduce_headcount") {
      const reconciled = await reconcilePaidOffers(tx, clock, evRow, {
        reason: "capacity_reduced",
      });
      return { updatedEvent: evRow, withdrawnOfferCount: reconciled.withdrawnCount };
    }
    const remainingConfirmed = await countConfirmedSpots(tx, e.id);
    const reconciled = await reconcilePaidOffers(tx, clock, evRow, {
      reason: remainingConfirmed < evRow.capacity ? "vacancy" : "full",
    });
    return { updatedEvent: evRow, withdrawnOfferCount: reconciled.withdrawnCount };
  }
  const reconciled = await reconcilePaidOffers(tx, clock, e, { reason: "vacancy" });
  return { updatedEvent: e, withdrawnOfferCount: reconciled.withdrawnCount };
}

async function resolveTargetAddEligibility(
  tx: Tx,
  e: EventRow,
  target: { id: string; role: CurrentMember["role"]; status: CurrentMember["status"] },
  allowSingleEventAccess: boolean | undefined,
): Promise<{ ok: true; singleEventAccess: boolean } | { ok: false; error: "not_eligible" }> {
  if (
    await canAccessEvent(
      tx,
      { id: target.id, role: target.role, status: target.status, seriesIds: [] },
      e,
    )
  ) {
    return { ok: true, singleEventAccess: false };
  }
  if (allowSingleEventAccess === true && e.kind === "series" && e.seriesId !== null) {
    const [sRow] = await tx
      .select({ accessMode: series.accessMode })
      .from(series)
      .where(eq(series.id, e.seriesId))
      .limit(1);
    if (sRow?.accessMode === "restricted") {
      return { ok: true, singleEventAccess: true };
    }
  }
  return { ok: false, error: "not_eligible" };
}

export async function previewOrganizerAddMember(
  db: Db,
  clock: Clock,
  prepaid: PrepaidPort,
  input: {
    eventId: string;
    actor: CurrentMember;
    memberId: string;
    singleEventAccess?: boolean;
  },
): Promise<{ ok: true; preview: AddMemberPreview } | { ok: false; error: OrganizerRosterError }> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });
  return db.transaction(async (tx) => {
    const locked = await lockEventForOrganizer(tx, input.eventId, input.actor);
    if (!locked.ok) return locked;
    const now = clock.now();
    const editable = assertCanAdd(locked.event, input.actor, now);
    if (!editable.ok) return editable;
    const e = locked.event;
    const isPostClose = e.status === "closed" || e.status === "completed";
    if (isPostClose && isUnsettledTotalEvent(e)) {
      return { ok: false, error: "event_not_settled" } as const;
    }
    const [target] = await tx.select().from(member).where(eq(member.id, input.memberId));
    if (!target) return { ok: false, error: "member_not_found" } as const;
    if (target.status !== "active") return { ok: false, error: "member_inactive" } as const;
    const eligibility = await resolveTargetAddEligibility(tx, e, target, input.singleEventAccess);
    if (!eligibility.ok) return eligibility;
    const [existing] = await tx
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, target.id)));
    return {
      ok: true,
      preview: await computeAddPreview(tx, clock, prepaid, e, target, existing, now, {
        singleEventAccess: eligibility.singleEventAccess,
      }),
    } as const;
  });
}

export async function previewOrganizerRemoveMember(
  db: Db,
  clock: Clock,
  input: {
    eventId: string;
    actor: CurrentMember;
    memberId: string;
    guestId?: string;
    reason?: RemoveReason;
    restoreCapacity?: boolean;
    enforceIndependentGuestContract?: boolean;
    bookingContractHeader?: string | null;
  },
): Promise<
  { ok: true; preview: RemoveMemberPreview } | { ok: false; error: OrganizerRosterError }
> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });
  return db.transaction(async (tx) => {
    const locked = await lockEventForOrganizer(tx, input.eventId, input.actor);
    if (!locked.ok) return locked;
    const now = clock.now();
    const editable = assertCanRemove(locked.event, input.actor, input.reason, now, {
      isPreview: true,
    });
    if (!editable.ok) return editable;
    const e = locked.event;
    const [row] = await tx
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, input.memberId)));
    const canCorrectHistory =
      input.reason === "admin_correction" &&
      input.actor.role === "admin" &&
      resolveEventBookingPolicy(e) === "v2" &&
      (e.status === "closed" || e.status === "completed");
    const isCorrectionTarget = (status: RsvpStatus) =>
      canCorrectHistory && status === "late_cancelled";
    const activeRow =
      row && (isActiveStatus(row.status) || isCorrectionTarget(row.status)) ? row : null;

    let targetGuest: GuestRow | null = null;
    if (input.guestId !== undefined) {
      const [guestRow] = await tx
        .select()
        .from(guest)
        .where(
          and(
            eq(guest.id, input.guestId),
            eq(guest.eventId, e.id),
            eq(guest.hostMemberId, input.memberId),
          ),
        );
      targetGuest =
        guestRow && (isActiveStatus(guestRow.status) || isCorrectionTarget(guestRow.status))
          ? guestRow
          : null;
      if (!targetGuest) return { ok: false, error: "guest_not_found" } as const;
      if (
        targetGuest.rsvpId === null &&
        input.enforceIndependentGuestContract &&
        input.bookingContractHeader?.trim() !== BOOKING_CONTRACT_VERSION
      ) {
        return { ok: false, error: "refresh_required" } as const;
      }
      if (targetGuest.rsvpId !== null && !activeRow && !isCorrectionTarget(targetGuest.status)) {
        return { ok: false, error: "no_active_rsvp" } as const;
      }
    } else if (!activeRow) {
      return { ok: false, error: "no_active_rsvp" } as const;
    }

    const currentGuests = activeRow ? await guestsOf(tx, activeRow.id) : [];
    return {
      ok: true,
      preview: await computeRemovePreview(
        tx,
        clock,
        e,
        input.actor,
        activeRow,
        currentGuests,
        targetGuest,
        input.reason,
        now,
        {
          ...(input.restoreCapacity !== undefined
            ? { restoreCapacity: input.restoreCapacity }
            : {}),
        },
      ),
    } as const;
  });
}

async function replayAddAction(tx: Tx, key: BookingActionKey | undefined) {
  if (!key) return null;
  const found = await findBookingAction(tx, key);
  if (found === "miss") return null;
  if (found.kind === "mismatch") {
    return { ok: false, error: "idempotency_key_payload_mismatch" } as const;
  }
  return {
    ok: true,
    replayed: true,
    statusCode: found.statusCode,
    body: await hydrateAddActionResponse(tx, found.responseJson),
    skipIdempotencyStore: true,
  } as const;
}

async function replayGuestAddAction(tx: Tx, key: BookingActionKey | undefined) {
  if (!key) return null;
  const found = await findBookingAction(tx, key);
  if (found === "miss") return null;
  if (found.kind === "mismatch") {
    return {
      ok: false,
      error: "idempotency_key_payload_mismatch",
      skipIdempotencyStore: true,
    } as const;
  }
  return {
    ok: true,
    replayed: true,
    statusCode: found.statusCode,
    body: await hydrateGuestAddActionResponse(tx, found.responseJson),
    skipIdempotencyStore: true,
  } as const;
}

/**
 * Organizer adds or confirms a member on an event (requires an open spot unless `bumpCapacity: true`
 * on a full `closed`/`completed` event).
 * On post-close `v2` events: blocks existing waiters before start (`waiter_must_claim`), requires
 * `overrideQueue` ahead of an active queue, validates `expected`, and records a PII-free `booking_action`.
 */
export async function organizerAddMember(
  db: Db,
  clock: Clock,
  prepaid: PrepaidPort,
  input: {
    eventId: string;
    actor: CurrentMember;
    memberId: string;
    overrideQueue?: boolean;
    singleEventAccess?: boolean;
    bumpCapacity?: boolean;
    expected?: AddMemberExpected;
    bookingAction?: BookingActionKey;
  },
): Promise<OrganizerRosterResult> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });

  return db.transaction(async (tx) => {
    // Lock target member FOR SHARE before event lock so concurrent erasure/deactivation serializes cleanly
    // (consistent with members/routes.ts: member -> series -> event).
    const [target] = await tx
      .select()
      .from(member)
      .where(eq(member.id, input.memberId))
      .for("share");

    const locked = await lockEventForOrganizer(tx, input.eventId, input.actor);
    if (!locked.ok) return locked;
    const e = locked.event;
    const isV2 = resolveEventBookingPolicy(e) === "v2";
    const wantsBump = input.bumpCapacity === true;
    // Check durable replay before read-only check so lost responses recover after endsAt + 7d.
    if (isV2 || wantsBump || input.bookingAction) {
      const replayed = await replayAddAction(tx, input.bookingAction);
      if (replayed) return replayed;
    }
    const now = clock.now();
    const editable = assertCanAdd(e, input.actor, now);
    if (!editable.ok) return editable;
    const isPostClose = e.status === "closed" || e.status === "completed";
    if (isPostClose && isUnsettledTotalEvent(e)) {
      return { ok: false, error: "event_not_settled" } as const;
    }

    if (!target) return { ok: false, error: "member_not_found" } as const;
    if (target.status !== "active") return { ok: false, error: "member_inactive" } as const;

    const eligibility = await resolveTargetAddEligibility(tx, e, target, input.singleEventAccess);
    if (!eligibility.ok) return eligibility;
    const singleEventAccess = eligibility.singleEventAccess;

    const [existing] = await tx
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, target.id)));

    let chargedSek = 0;
    let displacedOfferCount = 0;
    let requiresCapacityBump = false;
    let finalCapacity = e.capacity;
    let closedTerm = false;
    const overrideQueue = input.overrideQueue === true;
    const beforeStart = e.startsAt > now;
    let addAuditReason = beforeStart ? "add" : "post_start_record";

    if (isV2 && isPostClose) {
      const preview = await computeAddPreview(tx, clock, prepaid, e, target, existing, now, {
        singleEventAccess,
      });
      closedTerm = preview.closedTerm;
      if (preview.requiresWaiterClaim) {
        return { ok: false, error: "waiter_must_claim" } as const;
      }
      if (!input.expected) {
        return { ok: false, error: "invalid_body" } as const;
      }
      if (preview.alreadyConfirmed && existing) {
        if (
          input.expected.currentConfirmed !== undefined &&
          input.expected.currentConfirmed !== preview.currentConfirmed
        ) {
          return {
            ok: false,
            error: "stale_action",
            reason: "consequence_changed",
            preview,
          } as const;
        }
        return {
          ok: true,
          isV2: true,
          skipIdempotencyStore: true,
          rsvp: toRsvpView(existing, await guestsOf(tx, existing.id)),
          chargedSek: 0,
          capacityBefore: e.capacity,
          capacityAfter: e.capacity,
        } as const;
      }
      if (preview.isFull && !wantsBump) {
        if (
          input.expected.currentConfirmed !== undefined &&
          input.expected.currentConfirmed !== preview.currentConfirmed
        ) {
          return {
            ok: false,
            error: "stale_action",
            reason: "consequence_changed",
            preview,
          } as const;
        }
        return { ok: false, error: "event_full", preview } as const;
      }
      if (preview.requiresOverride && !overrideQueue) {
        return { ok: false, error: "override_required", preview } as const;
      }
      if (!expectedAddMatches(input.expected, preview.expected)) {
        return {
          ok: false,
          error: "stale_action",
          reason: "consequence_changed",
          preview,
        } as const;
      }
      requiresCapacityBump = preview.requiresCapacityBump;
      finalCapacity = preview.finalCapacity;
      displacedOfferCount = preview.displacedOfferCount;
      addAuditReason = preview.requiresOverride
        ? "override_add"
        : beforeStart
          ? "add"
          : "post_start_record";
    } else {
      if (existing?.status === "confirmed") {
        const view = toRsvpView(existing, await guestsOf(tx, existing.id));
        if (input.bookingAction) {
          await recordBookingAction(tx, clock, {
            ...input.bookingAction,
            statusCode: 200,
            responseJson: toStoredAddSnapshot(view, 0),
          });
        }
        return {
          ok: true,
          ...(isV2 ? { isV2: true } : {}),
          ...(isV2 || input.bookingAction ? { skipIdempotencyStore: true } : {}),
          rsvp: view,
        } as const;
      }
      if (isPostClose) {
        const preview = await computeAddPreview(tx, clock, prepaid, e, target, existing, now, {
          singleEventAccess,
        });
        closedTerm = preview.closedTerm;
        if (preview.isFull && !wantsBump) {
          if (
            input.expected?.currentConfirmed !== undefined &&
            input.expected.currentConfirmed !== preview.currentConfirmed
          ) {
            return {
              ok: false,
              error: "stale_action",
              reason: "consequence_changed",
              preview,
            } as const;
          }
          return { ok: false, error: "event_full" } as const;
        }
        if (wantsBump) {
          if (!input.expected) {
            return { ok: false, error: "invalid_body" } as const;
          }
          if (!expectedAddMatches(input.expected, preview.expected)) {
            return {
              ok: false,
              error: "stale_action",
              reason: "consequence_changed",
              preview,
            } as const;
          }
          requiresCapacityBump = preview.requiresCapacityBump;
          finalCapacity = preview.finalCapacity;
        }
      } else if ((await countConfirmedSpots(tx, e.id)) >= e.capacity) {
        return { ok: false, error: "event_full" } as const;
      }
    }

    const capacityBefore = e.capacity;
    let updatedEvent = e;
    if (requiresCapacityBump) {
      const [evRow] = await tx
        .update(event)
        .set({ capacity: finalCapacity })
        .where(eq(event.id, e.id))
        .returning();
      if (!evRow) throw new Error("organizerAddMember: capacity update returned no row");
      updatedEvent = evRow;
    }

    const isPrepaid =
      updatedEvent.kind === "series" &&
      updatedEvent.seriesId !== null &&
      (await prepaid.isPrepaid({ memberId: target.id, eventId: updatedEvent.id, tx }));
    const tier = isPrepaid ? 1 : 2;
    const confirmNow = isPostClose || updatedEvent.allocationMode === "instant" || isPrepaid;
    const nextStatus: RsvpStatus = confirmNow ? "confirmed" : "requested";
    const confirmedAt = confirmNow ? now : null;

    let saved: RsvpRow;
    if (existing) {
      const [updated] = await tx
        .update(rsvp)
        .set({
          status: nextStatus,
          tier,
          requestedAt: isActiveStatus(existing.status) ? existing.requestedAt : now,
          confirmedAt,
          offerId: null,
          cancelledAt: null,
          cancelledAtCapacity: null,
          refilled: false,
        })
        .where(eq(rsvp.id, existing.id))
        .returning();
      if (!updated) throw new Error("organizerAddMember: update returned no row");
      saved = updated;
    } else {
      const [inserted] = await tx
        .insert(rsvp)
        .values({
          id: `rsvp_${crypto.randomUUID()}`,
          eventId: updatedEvent.id,
          memberId: target.id,
          status: nextStatus,
          tier,
          requestedAt: now,
          confirmedAt,
        })
        .returning();
      if (!inserted) throw new Error("organizerAddMember: insert returned no row");
      saved = inserted;
    }

    if (isPostClose && nextStatus === "confirmed") {
      const chargeRes = await chargeConfirmedCandidate(
        tx,
        clock,
        updatedEvent,
        target.id,
        tier,
        null,
        (isV2 || wantsBump) && input.bookingAction
          ? `org-add:${updatedEvent.id}:${target.id}:${input.bookingAction.idempotencyKey}`
          : `org-add:${updatedEvent.id}:${target.id}:${String(now.getTime())}`,
        { skipIfAlreadyCharged: true, prepaid },
      );
      chargedSek = chargeRes.reused || !chargeRes.entryId ? 0 : eventSeatFeeSek(updatedEvent);
      if (isV2 && updatedEvent.status === "closed") {
        const reconciled = await reconcilePaidOffers(tx, clock, updatedEvent, { reason: "full" });
        displacedOfferCount = reconciled.withdrawnCount;
      } else if (!isV2 && updatedEvent.status === "closed") {
        await afterSeatsFilled(
          tx,
          clock,
          updatedEvent,
          1,
          requiresCapacityBump ? { fromCapacityRaise: true } : undefined,
        );
      }
    }

    const currentGuests = await guestsOf(tx, saved.id);
    const activeGuests = currentGuests.filter((g) => isActiveStatus(g.status)).length;
    await emitRsvpChanged(tx, clock, saved, existing?.status ?? null, activeGuests, "rsvp");

    const shouldStoreBookingAction = isV2 || wantsBump;
    const addAuditAfter = shouldStoreBookingAction
      ? {
          memberId: target.id,
          beneficiaryMemberId: target.id,
          selfBenefiting: input.actor.id === target.id,
          reason: addAuditReason,
          status: nextStatus,
          capacityBefore,
          capacityAfter: updatedEvent.capacity,
          chargedSek,
          displacedOfferCount,
          overrideQueue,
          closedTerm,
          ...(requiresCapacityBump ? { bumpCapacity: true } : {}),
          ...(singleEventAccess ? { singleEventAccess: true } : {}),
        }
      : {
          memberId: target.id,
          status: nextStatus,
          ...(closedTerm ? { closedTerm: true } : {}),
          ...(singleEventAccess ? { singleEventAccess: true } : {}),
        };

    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: "event.roster_add",
        entity: "event",
        entityId: updatedEvent.id,
        after: addAuditAfter,
      },
      `aud_${crypto.randomUUID()}`,
    );

    if (target.id !== input.actor.id) {
      const notify = createNotifyPort({ db: tx, clock });
      await notify.notify({
        memberId: target.id,
        category: "rsvp_status",
        title: "You've been added",
        body: `An organizer added you to ${updatedEvent.title}.`,
        link: `/events/${updatedEvent.shareSlug}`,
        idempotencyKey: `org-add:${updatedEvent.id}:${target.id}:${String(now.getTime())}`,
      });
    }

    const view = toRsvpView(saved, currentGuests);
    if (input.bookingAction) {
      await recordBookingAction(tx, clock, {
        ...input.bookingAction,
        statusCode: 200,
        responseJson: toStoredAddSnapshot(
          view,
          chargedSek,
          requiresCapacityBump ? capacityBefore : undefined,
          requiresCapacityBump ? updatedEvent.capacity : undefined,
        ),
      });
    }

    return {
      ok: true,
      ...(isV2 ? { isV2: true, chargedSek } : {}),
      ...(input.bookingAction || shouldStoreBookingAction ? { skipIdempotencyStore: true } : {}),
      ...(requiresCapacityBump ? { capacityBefore, capacityAfter: updatedEvent.capacity } : {}),
      rsvp: view,
    } as const;
  });
}

export async function previewOrganizerAddGuest(
  db: Db,
  clock: Clock,
  input: {
    eventId: string;
    actor: CurrentMember;
    hostMemberId: string;
    guestName: string;
  },
): Promise<{ ok: true; preview: AddGuestPreview } | { ok: false; error: OrganizerRosterError }> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });
  return db.transaction(async (tx) => {
    const locked = await lockEventForOrganizer(tx, input.eventId, input.actor);
    if (!locked.ok) return locked;
    const e = locked.event;
    const now = clock.now();
    const editable = assertCanAdd(e, input.actor, now);
    if (!editable.ok) return editable;
    const isPostClose = e.status === "closed" || e.status === "completed";
    if (!isPostClose) return { ok: false, error: "rsvp_not_closed" } as const;
    if (isUnsettledTotalEvent(e)) return { ok: false, error: "event_not_settled" } as const;

    const [payer] = await tx.select().from(member).where(eq(member.id, input.hostMemberId));
    if (!payer) return { ok: false, error: "member_not_found" } as const;
    if (payer.status !== "active") return { ok: false, error: "member_inactive" } as const;

    return {
      ok: true,
      preview: await computeGuestAddPreview(tx, clock, e, payer, input.guestName, now),
    } as const;
  });
}

export async function organizerAddGuest(
  db: Db,
  clock: Clock,
  input: {
    eventId: string;
    actor: CurrentMember;
    hostMemberId: string;
    guestName: string;
    bumpCapacity?: boolean;
    overrideQueue?: boolean;
    expected: AddGuestExpected;
    bookingAction?: BookingActionKey;
  },
): Promise<OrganizerRosterResult> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });

  return db.transaction(async (tx) => {
    // Lock payer member FOR SHARE before event lock so concurrent erasure/deactivation serializes cleanly
    // (consistent with members/routes.ts: member -> series -> event).
    const [payer] = await tx
      .select()
      .from(member)
      .where(eq(member.id, input.hostMemberId))
      .for("share");

    const locked = await lockEventForOrganizer(tx, input.eventId, input.actor);
    if (!locked.ok) return { ...locked, skipIdempotencyStore: true };
    const e = locked.event;

    // Durable replay check FIRST (recover even past endsAt + 7d or after admin_correction).
    const replayed = await replayGuestAddAction(tx, input.bookingAction);
    if (replayed) return replayed;

    const now = clock.now();
    const editable = assertCanAdd(e, input.actor, now);
    if (!editable.ok) return { ...editable, skipIdempotencyStore: true };
    const isPostClose = e.status === "closed" || e.status === "completed";
    if (!isPostClose) {
      return { ok: false, error: "rsvp_not_closed", skipIdempotencyStore: true } as const;
    }
    if (isUnsettledTotalEvent(e)) {
      return { ok: false, error: "event_not_settled", skipIdempotencyStore: true } as const;
    }

    if (!payer) {
      return { ok: false, error: "member_not_found", skipIdempotencyStore: true } as const;
    }
    if (payer.status !== "active") {
      return { ok: false, error: "member_inactive", skipIdempotencyStore: true } as const;
    }

    const preview = await computeGuestAddPreview(tx, clock, e, payer, input.guestName, now);
    if (preview.isFull && !input.bumpCapacity) {
      return {
        ok: false,
        error: "event_full",
        preview,
        skipIdempotencyStore: true,
      } as const;
    }
    if (preview.requiresOverride && !input.overrideQueue) {
      return {
        ok: false,
        error: "override_required",
        preview,
        skipIdempotencyStore: true,
      } as const;
    }
    if (!expectedGuestAddMatches(input.expected, preview.expected)) {
      return {
        ok: false,
        error: "stale_action",
        reason: "consequence_changed",
        preview,
        skipIdempotencyStore: true,
      } as const;
    }

    const capacityBefore = e.capacity;
    let updatedEvent = e;
    if (preview.requiresCapacityBump) {
      const [evRow] = await tx
        .update(event)
        .set({ capacity: preview.finalCapacity })
        .where(eq(event.id, e.id))
        .returning();
      if (!evRow) throw new Error("organizerAddGuest: capacity update returned no row");
      updatedEvent = evRow;
    }

    const [guestRow] = await tx
      .insert(guest)
      .values({
        id: `gst_${crypto.randomUUID()}`,
        rsvpId: null,
        eventId: updatedEvent.id,
        hostMemberId: payer.id,
        name: input.guestName,
        status: "confirmed",
        tier: 3,
        requestedAt: now,
        attendance: "unknown",
      })
      .returning();
    if (!guestRow) throw new Error("organizerAddGuest: insert returned no row");

    const chargeRes = await chargeConfirmedCandidate(
      tx,
      clock,
      updatedEvent,
      payer.id,
      3,
      guestRow.id,
      `org-add-guest:${updatedEvent.id}:${guestRow.id}`,
      { skipIfAlreadyCharged: true },
    );
    const chargedSek = chargeRes.reused || !chargeRes.entryId ? 0 : eventSeatFeeSek(updatedEvent);

    let displacedOfferCount = preview.displacedOfferCount;
    const isV2 = resolveEventBookingPolicy(updatedEvent) === "v2";
    if (isV2 && updatedEvent.status === "closed" && !preview.requiresCapacityBump) {
      const reconciled = await reconcilePaidOffers(tx, clock, updatedEvent, { reason: "full" });
      displacedOfferCount = reconciled.withdrawnCount;
    } else if (!isV2 && updatedEvent.status === "closed" && !preview.requiresCapacityBump) {
      await afterSeatsFilled(tx, clock, updatedEvent, 1);
    }

    const [actorRow] = await tx
      .select({ displayName: member.displayName })
      .from(member)
      .where(eq(member.id, input.actor.id))
      .limit(1);
    const actorName = actorRow?.displayName ?? "An organizer";
    const contactNames = (
      await resolveEventContactNames(tx, updatedEvent, { adminFallback: true })
    ).join(", ");
    const payerCanOpen = await canAccessEvent(
      tx,
      { id: payer.id, role: payer.role, status: payer.status, seriesIds: [] },
      updatedEvent,
    );
    const notify = createNotifyPort({ db: tx, clock });
    await notify.notify({
      memberId: payer.id,
      category: "rsvp_status",
      title: "Guest added to event",
      body: `${actorName} added guest ${input.guestName} to ${updatedEvent.title} under your name (${String(chargedSek)} kr). Contact ${contactNames} if this needs correction.`,
      link: payerCanOpen
        ? `/events/${updatedEvent.shareSlug}`
        : `/history?eventId=${updatedEvent.id}`,
      idempotencyKey: `org-add-guest-notify:${updatedEvent.id}:${guestRow.id}`,
    });

    // PII-free audit (zero guestName).
    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: "event.roster_add_guest",
        entity: "event",
        entityId: updatedEvent.id,
        after: {
          guestId: guestRow.id,
          hostMemberId: payer.id,
          beneficiaryMemberId: payer.id,
          selfBenefiting: input.actor.id === payer.id,
          chargedSek,
          capacityBefore,
          capacityAfter: updatedEvent.capacity,
          bumpCapacity: preview.requiresCapacityBump,
          closedTerm: preview.closedTerm,
          displacedOfferCount,
        },
      },
      `aud_${crypto.randomUUID()}`,
    );

    const guestPayload = {
      id: guestRow.id,
      hostMemberId: payer.id,
      status: "confirmed",
    } satisfies StoredGuestAddSnapshot["guest"];

    if (input.bookingAction) {
      await recordBookingAction(tx, clock, {
        ...input.bookingAction,
        statusCode: 200,
        responseJson: {
          guest: guestPayload,
          chargedSek,
          capacityBefore,
          capacityAfter: updatedEvent.capacity,
        } satisfies StoredGuestAddSnapshot,
      });
    }

    return {
      ok: true,
      skipIdempotencyStore: true,
      guest: guestPayload,
      chargedSek,
      capacityBefore,
      capacityAfter: updatedEvent.capacity,
    } as const;
  });
}

async function replayRemoveAction(tx: Tx, key: BookingActionKey | undefined) {
  if (!key) return null;
  const found = await findBookingAction(tx, key);
  if (found === "miss") return null;
  if (found.kind === "mismatch") {
    return { ok: false, error: "idempotency_key_payload_mismatch" } as const;
  }
  return {
    ok: true,
    replayed: true,
    statusCode: found.statusCode,
    body: await hydrateRemoveActionResponse(tx, found.responseJson),
  } as const;
}

/**
 * Organizer removes/cancels an active member's RSVP (and active guests), or a single active guest.
 * On `v2` closed events, confirmed seats require `player_cancelled` | `reduce_headcount` |
 * `admin_correction` plus matching `expected` consequences.
 */
export async function organizerRemoveMember(
  db: Db,
  clock: Clock,
  input: {
    eventId: string;
    actor: CurrentMember;
    memberId: string;
    guestId?: string;
    reason?: RemoveReason;
    note?: string;
    restoreCapacity?: boolean;
    expected?: RemoveMemberExpected;
    bookingAction?: BookingActionKey;
    enforceIndependentGuestContract?: boolean;
    bookingContractHeader?: string | null;
  },
): Promise<OrganizerRosterResult> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });

  return db.transaction(async (tx) => {
    const locked = await lockEventForOrganizer(tx, input.eventId, input.actor);
    if (!locked.ok) return locked;
    const e = locked.event;
    const isV2 = resolveEventBookingPolicy(e) === "v2";

    // Check durable replay before read-only check so lost responses recover after endsAt.
    if (isV2 || input.bookingAction) {
      const replayed = await replayRemoveAction(tx, input.bookingAction);
      if (replayed) return replayed;
    }
    const now = clock.now();
    const editable = assertCanRemove(e, input.actor, input.reason, now);
    if (!editable.ok) return editable;

    const [row] = await tx
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, input.memberId)));
    const canCorrectHistory =
      input.reason === "admin_correction" &&
      input.actor.role === "admin" &&
      resolveEventBookingPolicy(e) === "v2" &&
      (e.status === "closed" || e.status === "completed");
    const isCorrectionTarget = (status: RsvpStatus) =>
      canCorrectHistory && status === "late_cancelled";
    const activeRow =
      row && (isActiveStatus(row.status) || isCorrectionTarget(row.status)) ? row : null;

    let targetGuest: GuestRow | null = null;
    if (input.guestId !== undefined) {
      const [anyGuest] = await tx
        .select()
        .from(guest)
        .where(
          and(
            eq(guest.id, input.guestId),
            eq(guest.eventId, e.id),
            eq(guest.hostMemberId, input.memberId),
          ),
        );
      if (
        anyGuest &&
        !isActiveStatus(anyGuest.status) &&
        !isCorrectionTarget(anyGuest.status) &&
        isV2 &&
        input.expected
      ) {
        return {
          ok: false,
          error: "stale_action",
          reason: "consequence_changed",
          preview: null,
        } as const;
      }
      targetGuest =
        anyGuest && (isActiveStatus(anyGuest.status) || isCorrectionTarget(anyGuest.status))
          ? anyGuest
          : null;
      if (!targetGuest) return { ok: false, error: "guest_not_found" } as const;
      if (
        targetGuest.rsvpId === null &&
        input.enforceIndependentGuestContract &&
        input.bookingContractHeader?.trim() !== BOOKING_CONTRACT_VERSION
      ) {
        return { ok: false, error: "refresh_required" } as const;
      }
      if (targetGuest.rsvpId !== null && !activeRow && !isCorrectionTarget(targetGuest.status)) {
        if (isV2 && row && input.expected) {
          return {
            ok: false,
            error: "stale_action",
            reason: "consequence_changed",
            preview: null,
          } as const;
        }
        return { ok: false, error: "no_active_rsvp" } as const;
      }
    } else if (!activeRow) {
      if (isV2 && row && input.expected) {
        return {
          ok: false,
          error: "stale_action",
          reason: "consequence_changed",
          preview: null,
        } as const;
      }
      return { ok: false, error: "no_active_rsvp" } as const;
    }

    const currentGuests = activeRow ? await guestsOf(tx, activeRow.id) : [];

    if (isV2) {
      const isPostClose = e.status === "closed" || e.status === "completed";
      const targetStatus = targetGuest ? targetGuest.status : (activeRow?.status ?? "cancelled");
      const historicalCorrection = isCorrectionTarget(targetStatus);
      const requiresChoice = isPostClose && (targetStatus === "confirmed" || historicalCorrection);
      if (requiresChoice) {
        if (input.reason === undefined || input.reason === "simple") {
          const preview = await computeRemovePreview(
            tx,
            clock,
            e,
            input.actor,
            activeRow,
            currentGuests,
            targetGuest,
            "player_cancelled",
          );
          return {
            ok: false,
            error: "stale_action",
            reason: "consequence_changed",
            preview,
          } as const;
        }
        if (input.reason === "admin_correction") {
          if (input.actor.role !== "admin") return { ok: false, error: "admin_required" } as const;
          if (!input.note || input.note.trim() === "") {
            return { ok: false, error: "note_required" } as const;
          }
        }
        if (!input.expected) return { ok: false, error: "invalid_body" } as const;
        // Keep the accepted financial consequences current through the seat change.
        await tx
          .select({ id: member.id })
          .from(member)
          .where(eq(member.id, input.memberId))
          .for("no key update");
      }

      const preview = await computeRemovePreview(
        tx,
        clock,
        e,
        input.actor,
        activeRow,
        currentGuests,
        targetGuest,
        input.reason,
        now,
        {
          ...(input.restoreCapacity !== undefined
            ? { restoreCapacity: input.restoreCapacity }
            : {}),
        },
      );
      if (requiresChoice && input.reason === "reduce_headcount" && preview.cannotReduceToZero) {
        return { ok: false, error: "cannot_reduce_to_zero" } as const;
      }
      if (input.expected && !expectedRemoveMatches(input.expected, preview.expected)) {
        return {
          ok: false,
          error: "stale_action",
          reason: "consequence_changed",
          preview,
        } as const;
      }

      const reason = preview.reason;
      const trimmedNote = input.note?.trim() || undefined;
      if (historicalCorrection) {
        const seat = targetGuest ?? activeRow;
        if (!seat) throw new Error("Missing historical correction seat");
        const charge = await inspectLateCancellationCharge(tx, clock, seat);
        if (charge.entryId && charge.reversedSek > 0) {
          await createLedgerService({ db: tx, clock }).reverse({
            entryId: charge.entryId,
            idempotencyKey: `org-history-correct:${charge.entryId}`,
          });
        }
        const clearFirstLate =
          seat.cancelledAt !== null &&
          seat.firstLateCancelledAt?.getTime() === seat.cancelledAt.getTime();
        const correction = {
          status: "cancelled" as const,
          ...(clearFirstLate ? { firstLateCancelledAt: null } : {}),
        };
        let after: RsvpView | null = activeRow ? toRsvpView(activeRow, currentGuests) : null;
        if (targetGuest) {
          await tx.update(guest).set(correction).where(eq(guest.id, targetGuest.id));
          const [host] = await tx
            .select()
            .from(rsvp)
            .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, input.memberId)));
          if (host) after = toRsvpView(host, await guestsOf(tx, host.id));
        } else {
          const [corrected] = await tx
            .update(rsvp)
            .set(correction)
            .where(eq(rsvp.id, seat.id))
            .returning();
          if (!corrected) throw new Error("Missing corrected RSVP");
          after = toRsvpView(corrected, currentGuests);
        }
        await audit(
          tx,
          clock,
          {
            actorId: input.actor.id,
            action: "event.roster_correction",
            entity: "event",
            entityId: e.id,
            before: { status: "late_cancelled", cancelledAt: seat.cancelledAt },
            after: {
              beneficiaryMemberId: input.memberId,
              seatId: seat.id,
              status: "cancelled",
              note: trimmedNote,
              reversedSek: charge.reversedSek,
              reviewNeededCount: charge.reviewNeededCount,
            },
          },
          crypto.randomUUID(),
        );
        if (charge.reviewNeededCount > 0) {
          await audit(
            tx,
            clock,
            {
              actorId: input.actor.id,
              action: "ledger.reversal_review_needed",
              entity: charge.entryId ? "ledger_entry" : "event",
              entityId: charge.entryId ?? e.id,
              after: {
                beneficiaryMemberId: input.memberId,
                seatId: seat.id,
                eventId: e.id,
                reason: charge.entryId ? "partially_waived_charge" : "original_charge_unverified",
              },
            },
            crypto.randomUUID(),
          );
        }
        const meta = {
          capacityBefore: e.capacity,
          capacityAfter: e.capacity,
          reversedSek: charge.reversedSek,
          retainedSek: charge.retainedSek,
          withdrawnOfferCount: 0,
        };
        const guestResult = targetGuest
          ? { id: targetGuest.id, status: "cancelled" as const }
          : undefined;
        if (input.bookingAction) {
          await recordBookingAction(tx, clock, {
            ...input.bookingAction,
            statusCode: 200,
            responseJson: toStoredRemoveSnapshot(after, {
              ...(guestResult ? { guest: { ...guestResult, offerId: null } } : {}),
              ...meta,
            }),
          });
        }
        return {
          ok: true,
          isV2: true,
          rsvp: after,
          ...(guestResult ? { guest: guestResult } : {}),
          ...meta,
        } as const;
      }

      const freeWindow = isInMaterialChangeWindow(e, now);
      const isLateCancel =
        reason === "player_cancelled" && !freeWindow && targetStatus === "confirmed";
      const reverseKeyPrefix = reason === "admin_correction" ? "org-correct" : "org-remove";
      let updatedEvent = e;
      let withdrawnOfferCount = 0;

      if (targetGuest) {
        if (!preview.isSimpleRemoval && !isLateCancel) {
          await reverseMemberEventCharges(tx, clock, {
            eventId: e.id,
            memberId: input.memberId,
            guestId: targetGuest.id,
            actorId: input.actor.id,
            keyPrefix: reverseKeyPrefix,
          });
        }
        if (isLateCancel) await recordLateCancellationCharge(tx, clock, targetGuest, now);
        const finalGuestStatus: RsvpStatus = isLateCancel ? "late_cancelled" : "cancelled";
        await tx
          .update(guest)
          .set({
            status: finalGuestStatus,
            cancelledAt: now,
            ...(isLateCancel
              ? { firstLateCancelledAt: targetGuest.firstLateCancelledAt ?? now }
              : {}),
            offerId: null,
            activeChargeEntryId: null,
          })
          .where(eq(guest.id, targetGuest.id));

        if (
          e.status === "scheduled" &&
          e.allocationMode === "instant" &&
          targetGuest.status === "confirmed"
        ) {
          await fillInstant(tx, clock, e, activeRow?.id);
        } else if (isPostClose && targetGuest.status === "confirmed") {
          const applied = await applyClosedRemovalCapacity(
            tx,
            clock,
            updatedEvent,
            reason,
            preview.capacityAfter,
          );
          updatedEvent = applied.updatedEvent;
          withdrawnOfferCount = applied.withdrawnOfferCount;
        }

        let after: RsvpView | null = null;
        if (activeRow) {
          if (targetGuest.rsvpId !== null) {
            const updatedGuests = await guestsOf(tx, activeRow.id);
            after = toRsvpView(activeRow, updatedGuests);
            await emitRsvpChanged(
              tx,
              clock,
              activeRow,
              activeRow.status,
              after.guests.length,
              "rsvp",
            );
          } else {
            after = toRsvpView(activeRow, currentGuests);
          }
        }

        await audit(
          tx,
          clock,
          {
            actorId: input.actor.id,
            action:
              reason === "admin_correction"
                ? "event.roster_correction"
                : "event.roster_remove_guest",
            entity: "event",
            entityId: e.id,
            before: {
              memberId: input.memberId,
              guestId: targetGuest.id,
              status: targetGuest.status,
              capacity: preview.capacityBefore,
            },
            after: {
              memberId: input.memberId,
              guestId: targetGuest.id,
              beneficiaryMemberId: input.memberId,
              selfBenefiting: input.actor.id === input.memberId,
              reason,
              ...(trimmedNote ? { note: trimmedNote } : {}),
              status: finalGuestStatus,
              affectedSeatIds: preview.expected.affectedSeatIds,
              capacityBefore: preview.capacityBefore,
              capacityAfter: updatedEvent.capacity,
              ...(reason === "admin_correction" && updatedEvent.capacity < preview.capacityBefore
                ? { restoredCapacity: true }
                : {}),
              reversedSek: preview.reversedSek,
              retainedSek: preview.retainedSek,
              withdrawnOfferCount,
              reviewNeededCount: preview.reviewNeededCount,
            },
          },
          `aud_${crypto.randomUUID()}`,
        );

        if (input.memberId !== input.actor.id) {
          const payerCanOpen = await canMemberAccessEvent(tx, input.memberId, e);
          const notify = createNotifyPort({ db: tx, clock });
          await notify.notify({
            memberId: input.memberId,
            category: "rsvp_status",
            title: "Guest removed from event",
            body: `An organizer removed your guest ${targetGuest.name} from ${e.title}.`,
            link: payerCanOpen ? `/events/${e.shareSlug}` : `/history?eventId=${e.id}`,
            idempotencyKey: `org-remove-guest:${e.id}:${targetGuest.id}:${String(now.getTime())}`,
          });
        }

        const isIndep = targetGuest.rsvpId === null;
        const guestResult = isIndep ? { id: targetGuest.id, status: finalGuestStatus } : undefined;
        const snapshotGuest = isIndep
          ? { id: targetGuest.id, status: finalGuestStatus, offerId: null }
          : undefined;
        const meta = {
          capacityBefore: preview.capacityBefore,
          capacityAfter: updatedEvent.capacity,
          reversedSek: preview.reversedSek,
          retainedSek: preview.retainedSek,
          withdrawnOfferCount,
        };
        if (input.bookingAction) {
          await recordBookingAction(tx, clock, {
            ...input.bookingAction,
            statusCode: 200,
            responseJson: toStoredRemoveSnapshot(after, {
              ...(snapshotGuest ? { guest: snapshotGuest } : {}),
              ...meta,
            }),
          });
        }
        return {
          ok: true,
          isV2: true,
          rsvp: after,
          ...(guestResult ? { guest: guestResult } : {}),
          ...meta,
        } as const;
      }

      if (!activeRow) return { ok: false, error: "no_active_rsvp" } as const;
      const confirmedRow = activeRow;
      // Member removal (cascades to linked active guests).
      const confirmedGuestIds = currentGuests
        .filter((g) => isActiveStatus(g.status) && g.status === "confirmed")
        .map((g) => g.id);
      if (e.status === "scheduled") {
        await cancelLocked(tx, clock, e, confirmedRow, "cancel");
      } else {
        if (!preview.isSimpleRemoval && !isLateCancel) {
          await reverseMemberEventCharges(tx, clock, {
            eventId: e.id,
            memberId: input.memberId,
            seatScope: {
              includeMember: confirmedRow.status === "confirmed",
              guestIds: confirmedGuestIds,
            },
            actorId: input.actor.id,
            keyPrefix: reverseKeyPrefix,
          });
        }

        if (isLateCancel) await recordLateCancellationCharge(tx, clock, confirmedRow, now);
        await tx
          .update(rsvp)
          .set({
            status: isLateCancel ? "late_cancelled" : "cancelled",
            cancelledAt: now,
            ...(isLateCancel
              ? {
                  firstLateCancelledAt: confirmedRow.firstLateCancelledAt ?? now,
                  cancelledAtCapacity: e.capacity,
                }
              : {}),
            offerId: null,
            activeChargeEntryId: null,
            activeChargeReused: false,
          })
          .where(eq(rsvp.id, confirmedRow.id));

        for (const g of currentGuests) {
          if (!isActiveStatus(g.status)) continue;
          const guestLate = isLateCancel && g.status === "confirmed";
          if (guestLate) await recordLateCancellationCharge(tx, clock, g, now);
          await tx
            .update(guest)
            .set({
              status: guestLate ? "late_cancelled" : "cancelled",
              cancelledAt: now,
              ...(guestLate ? { firstLateCancelledAt: g.firstLateCancelledAt ?? now } : {}),
              offerId: null,
              activeChargeEntryId: null,
            })
            .where(eq(guest.id, g.id));
        }

        if (confirmedRow.status === "confirmed" || confirmedGuestIds.length > 0) {
          const applied = await applyClosedRemovalCapacity(
            tx,
            clock,
            updatedEvent,
            reason,
            preview.capacityAfter,
          );
          updatedEvent = applied.updatedEvent;
          withdrawnOfferCount = applied.withdrawnOfferCount;
        }
      }

      const [finalRow] = await tx.select().from(rsvp).where(eq(rsvp.id, confirmedRow.id));
      const cancelled = finalRow ?? confirmedRow;
      if (e.status !== "scheduled") {
        await emitRsvpChanged(tx, clock, cancelled, confirmedRow.status, 0, "cancel");
      }

      await audit(
        tx,
        clock,
        {
          actorId: input.actor.id,
          action: reason === "admin_correction" ? "event.roster_correction" : "event.roster_remove",
          entity: "event",
          entityId: e.id,
          before: {
            memberId: input.memberId,
            status: confirmedRow.status,
            capacity: preview.capacityBefore,
          },
          after: {
            memberId: input.memberId,
            beneficiaryMemberId: input.memberId,
            selfBenefiting: input.actor.id === input.memberId,
            reason,
            ...(trimmedNote ? { note: trimmedNote } : {}),
            status: cancelled.status,
            affectedSeatIds: preview.expected.affectedSeatIds,
            capacityBefore: preview.capacityBefore,
            capacityAfter: updatedEvent.capacity,
            reversedSek: preview.reversedSek,
            retainedSek: preview.retainedSek,
            withdrawnOfferCount,
            reviewNeededCount: preview.reviewNeededCount,
          },
        },
        `aud_${crypto.randomUUID()}`,
      );

      if (input.memberId !== input.actor.id) {
        const notify = createNotifyPort({ db: tx, clock });
        await notify.notify({
          memberId: input.memberId,
          category: "rsvp_status",
          title: "Removed from event",
          body:
            reason === "reduce_headcount"
              ? preview.reversedSek > 0
                ? `An organizer reduced headcount for ${e.title} and reversed ${String(preview.reversedSek)} kr.`
                : `An organizer reduced headcount for ${e.title}.`
              : `An organizer removed you from ${e.title}.`,
          link: `/events/${e.shareSlug}`,
          idempotencyKey: `org-remove:${e.id}:${input.memberId}:${String(now.getTime())}`,
        });
      }

      const view = toRsvpView(cancelled, []);
      const meta = {
        capacityBefore: preview.capacityBefore,
        capacityAfter: updatedEvent.capacity,
        reversedSek: preview.reversedSek,
        retainedSek: preview.retainedSek,
        withdrawnOfferCount,
      };
      if (input.bookingAction) {
        await recordBookingAction(tx, clock, {
          ...input.bookingAction,
          statusCode: 200,
          responseJson: toStoredRemoveSnapshot(view, meta),
        });
      }
      return { ok: true, isV2: true, rsvp: view, ...meta } as const;
    }

    // Legacy path (unchanged for linked guests; supports independent guest removal).
    if (targetGuest) {
      if (e.status === "scheduled") {
        await tx
          .update(guest)
          .set({ status: "cancelled", cancelledAt: now, offerId: null, activeChargeEntryId: null })
          .where(eq(guest.id, targetGuest.id));
        if (e.allocationMode === "instant" && targetGuest.status === "confirmed") {
          await fillInstant(tx, clock, e, activeRow?.id);
        }
      } else {
        await reverseMemberEventCharges(tx, clock, {
          eventId: e.id,
          memberId: input.memberId,
          guestId: targetGuest.id,
          actorId: input.actor.id,
          keyPrefix: "org-remove",
        });
        await tx
          .update(guest)
          .set({ status: "cancelled", cancelledAt: now, offerId: null, activeChargeEntryId: null })
          .where(eq(guest.id, targetGuest.id));
        if (targetGuest.status === "confirmed" && e.status === "closed") {
          await runPromotionAndRefill(tx, clock, e, activeRow?.id);
        }
      }

      let after: RsvpView | null = null;
      if (activeRow) {
        if (targetGuest.rsvpId !== null) {
          const updatedGuests = await guestsOf(tx, activeRow.id);
          after = toRsvpView(activeRow, updatedGuests);
          await emitRsvpChanged(
            tx,
            clock,
            activeRow,
            activeRow.status,
            after.guests.length,
            "rsvp",
          );
        } else {
          after = toRsvpView(activeRow, currentGuests);
        }
      }

      await audit(
        tx,
        clock,
        {
          actorId: input.actor.id,
          action: "event.roster_remove_guest",
          entity: "event",
          entityId: e.id,
          before: { memberId: input.memberId, guestId: targetGuest.id, status: targetGuest.status },
          after: { memberId: input.memberId, guestId: targetGuest.id, status: "cancelled" },
        },
        `aud_${crypto.randomUUID()}`,
      );

      if (input.memberId !== input.actor.id) {
        const payerCanOpen = await canMemberAccessEvent(tx, input.memberId, e);
        const notify = createNotifyPort({ db: tx, clock });
        await notify.notify({
          memberId: input.memberId,
          category: "rsvp_status",
          title: "Guest removed from event",
          body: `An organizer removed your guest ${targetGuest.name} from ${e.title}.`,
          link: payerCanOpen ? `/events/${e.shareSlug}` : `/history?eventId=${e.id}`,
          idempotencyKey: `org-remove-guest:${e.id}:${targetGuest.id}:${String(now.getTime())}`,
        });
      }

      const guestResult =
        targetGuest.rsvpId === null
          ? { id: targetGuest.id, status: "cancelled" as const }
          : undefined;
      if (input.bookingAction) {
        await recordBookingAction(tx, clock, {
          ...input.bookingAction,
          statusCode: 200,
          responseJson: toStoredRemoveSnapshot(after, {
            ...(guestResult
              ? { guest: { id: guestResult.id, status: guestResult.status, offerId: null } }
              : {}),
            capacityBefore: e.capacity,
            capacityAfter: e.capacity,
            reversedSek: 0,
            retainedSek: 0,
            withdrawnOfferCount: 0,
          }),
        });
      }
      return {
        ok: true,
        ...(input.bookingAction ? { skipIdempotencyStore: true } : {}),
        rsvp: after,
        ...(guestResult ? { guest: guestResult } : {}),
      } as const;
    }

    if (!activeRow) return { ok: false, error: "no_active_rsvp" } as const;
    const legacyRow = activeRow;
    let cancelled: RsvpRow;
    if (e.status === "scheduled") {
      cancelled = await cancelLocked(tx, clock, e, legacyRow, "cancel");
    } else {
      const wasConfirmed = legacyRow.status === "confirmed";
      const confirmedGuestIds = currentGuests
        .filter((g) => isActiveStatus(g.status) && g.status === "confirmed")
        .map((g) => g.id);

      await reverseMemberEventCharges(tx, clock, {
        eventId: e.id,
        memberId: input.memberId,
        seatScope: { includeMember: wasConfirmed, guestIds: confirmedGuestIds },
        actorId: input.actor.id,
        keyPrefix: "org-remove",
      });

      const [updated] = await tx
        .update(rsvp)
        .set({
          status: "cancelled",
          cancelledAt: now,
          offerId: null,
          activeChargeEntryId: null,
          activeChargeReused: false,
        })
        .where(eq(rsvp.id, legacyRow.id))
        .returning();
      if (!updated) throw new Error("organizerRemoveMember: update returned no row");
      cancelled = updated;

      let freedSpot = wasConfirmed;
      for (const g of currentGuests) {
        if (!isActiveStatus(g.status)) continue;
        if (g.status === "confirmed") freedSpot = true;
        await tx
          .update(guest)
          .set({ status: "cancelled", cancelledAt: now, offerId: null, activeChargeEntryId: null })
          .where(eq(guest.id, g.id));
      }

      if (freedSpot && e.status === "closed") {
        await runPromotionAndRefill(tx, clock, e, cancelled.id);
      }

      await emitRsvpChanged(tx, clock, cancelled, legacyRow.status, 0, "cancel");
    }

    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: "event.roster_remove",
        entity: "event",
        entityId: e.id,
        before: { memberId: input.memberId, status: legacyRow.status },
        after: { memberId: input.memberId, status: "cancelled" },
      },
      `aud_${crypto.randomUUID()}`,
    );

    if (input.memberId !== input.actor.id) {
      const notify = createNotifyPort({ db: tx, clock });
      await notify.notify({
        memberId: input.memberId,
        category: "rsvp_status",
        title: "Removed from event",
        body: `An organizer removed you from ${e.title}.`,
        link: `/events/${e.shareSlug}`,
        idempotencyKey: `org-remove:${e.id}:${input.memberId}:${String(now.getTime())}`,
      });
    }

    const legacyView = toRsvpView(cancelled, []);
    if (input.bookingAction) {
      await recordBookingAction(tx, clock, {
        ...input.bookingAction,
        statusCode: 200,
        responseJson: toStoredRemoveSnapshot(legacyView, {
          capacityBefore: e.capacity,
          capacityAfter: e.capacity,
          reversedSek: 0,
          retainedSek: 0,
          withdrawnOfferCount: 0,
        }),
      });
    }
    return {
      ok: true,
      ...(input.bookingAction ? { skipIdempotencyStore: true } : {}),
      rsvp: legacyView,
    } as const;
  });
}

function reply(c: Context<AppEnv>, result: OrganizerRosterResult) {
  if ("skipIdempotencyStore" in result && result.skipIdempotencyStore) {
    c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
  }
  if (result.ok && "replayed" in result) {
    c.header("Idempotent-Replayed", "true");
    c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
    return c.json(result.body, result.statusCode as 200);
  }
  if (result.ok) {
    if (result.isV2) c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
    return c.json({
      ...(result.rsvp !== undefined ? { rsvp: result.rsvp } : {}),
      ...(result.guest !== undefined ? { guest: result.guest } : {}),
      ...(result.chargedSek !== undefined ? { chargedSek: result.chargedSek } : {}),
      ...(result.capacityBefore !== undefined ? { capacityBefore: result.capacityBefore } : {}),
      ...(result.capacityAfter !== undefined ? { capacityAfter: result.capacityAfter } : {}),
      ...(result.reversedSek !== undefined ? { reversedSek: result.reversedSek } : {}),
      ...(result.retainedSek !== undefined ? { retainedSek: result.retainedSek } : {}),
      ...(result.withdrawnOfferCount !== undefined
        ? { withdrawnOfferCount: result.withdrawnOfferCount }
        : {}),
    });
  }
  if (result.error === "refresh_required") {
    c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
    return c.json({ error: "refresh_required", minBookingContract: BOOKING_CONTRACT_VERSION }, 409);
  }
  if (result.error === "override_required") {
    return c.json({ error: result.error, preview: result.preview }, 409);
  }
  if (result.error === "stale_action") {
    return c.json({ error: "stale_action", reason: result.reason, preview: result.preview }, 409);
  }
  if (result.error === "event_full") {
    return c.json(
      { error: "event_full", ...(result.preview ? { preview: result.preview } : {}) },
      409,
    );
  }
  switch (result.error) {
    case "invalid_body":
    case "note_required":
      return c.json({ error: result.error }, 400);
    case "not_found":
    case "member_not_found":
    case "no_active_rsvp":
    case "guest_not_found":
      return c.json({ error: result.error }, 404);
    case "forbidden":
    case "admin_required":
    case "not_eligible":
      return c.json({ error: result.error }, 403);
    case "event_read_only":
    case "rsvp_not_closed":
    case "event_not_settled":
    case "member_inactive":
    case "waiter_must_claim":
    case "cannot_reduce_to_zero":
    case "idempotency_key_payload_mismatch":
      return c.json({ error: result.error }, 409);
  }
}

async function contractCheck(
  c: Context<AppEnv>,
  eventId: string,
  options: { requireV2Contract?: boolean } = {},
): Promise<Response | null> {
  const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
  if (!e || (await isEventInDraftTerm(c.var.db, e))) {
    return c.json({ error: "not_found" }, 404);
  }
  if (!(await canManageEventInTx(c.var.db, actorOf(c), e))) {
    return c.json({ error: "forbidden" }, 403);
  }
  if (options.requireV2Contract) {
    if (c.req.header(BOOKING_CONTRACT_HEADER)?.trim() !== BOOKING_CONTRACT_VERSION) {
      c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
      return c.json(
        { error: "refresh_required", minBookingContract: BOOKING_CONTRACT_VERSION },
        409,
      );
    }
    return null;
  }
  return checkBookingContract(c, e);
}

export default new Hono<AppEnv>()
  .use(ADD_PATH, contextMiddleware())
  .use(ADD_PREVIEW_PATH, contextMiddleware())
  .use(ADD_GUEST_PATH, contextMiddleware())
  .use(ADD_GUEST_PREVIEW_PATH, contextMiddleware())
  .use(REMOVE_PATH, contextMiddleware())
  .use(REMOVE_PREVIEW_PATH, contextMiddleware())
  .post(ADD_PREVIEW_PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    const err = await contractCheck(c, eventId);
    if (err) return err;
    const parsed = parseAddBody(await c.req.json().catch(() => null), false);
    if (!parsed) return c.json({ error: "invalid_body" }, 400);
    const result = await previewOrganizerAddMember(
      c.var.db,
      c.var.clock,
      rsvpDeps().prepaid(c.var.db),
      {
        eventId,
        actor: actorOf(c),
        memberId: parsed.memberId,
        ...(parsed.singleEventAccess !== undefined
          ? { singleEventAccess: parsed.singleEventAccess }
          : {}),
      },
    );
    if (result.ok) return c.json({ preview: result.preview });
    return reply(c, result);
  })
  .post(
    ADD_PATH,
    requireGuard("member"),
    withBookingActionRecovery("POST /api/v1/events/:id/roster/add", {
      parse: (body) => parseAddBody(body, true),
      actionOf: () => "roster_add",
      hydrate: hydrateAddActionResponse,
    }),
    async (c) => {
      const eventId = c.req.param("id");
      const err = await contractCheck(c, eventId);
      if (err) return err;
      const body: unknown = await c.req.json().catch(() => null);
      const parsed = parseAddBody(body, true);
      if (!parsed) return c.json({ error: "invalid_body" }, 400);
      const bookingAction = await buildBookingActionKey(c, eventId, "roster_add", parsed);
      const result = await organizerAddMember(c.var.db, c.var.clock, rsvpDeps().prepaid(c.var.db), {
        eventId,
        actor: actorOf(c),
        memberId: parsed.memberId,
        ...(parsed.overrideQueue !== undefined ? { overrideQueue: parsed.overrideQueue } : {}),
        ...(parsed.singleEventAccess !== undefined
          ? { singleEventAccess: parsed.singleEventAccess }
          : {}),
        ...(parsed.bumpCapacity !== undefined ? { bumpCapacity: parsed.bumpCapacity } : {}),
        ...(parsed.expected !== undefined ? { expected: parsed.expected } : {}),
        ...(bookingAction ? { bookingAction } : {}),
      });
      return reply(c, result);
    },
  )
  .post(ADD_GUEST_PREVIEW_PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    const err = await contractCheck(c, eventId, { requireV2Contract: true });
    if (err) return err;
    const parsed = parseGuestAddBody(await c.req.json().catch(() => null), false);
    if (!parsed) return c.json({ error: "invalid_body" }, 400);
    const result = await previewOrganizerAddGuest(c.var.db, c.var.clock, {
      eventId,
      actor: actorOf(c),
      hostMemberId: parsed.hostMemberId,
      guestName: parsed.guestName,
    });
    if (result.ok) return c.json({ preview: result.preview });
    return reply(c, result);
  })
  .post(
    ADD_GUEST_PATH,
    requireGuard("member"),
    withBookingActionRecovery("POST /api/v1/events/:id/roster/add-guest", {
      parse: (body) => parseGuestAddBody(body, true),
      actionOf: () => "roster_add",
      hydrate: hydrateGuestAddActionResponse,
    }),
    async (c) => {
      c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
      const eventId = c.req.param("id");
      const err = await contractCheck(c, eventId, { requireV2Contract: true });
      if (err) return err;
      const body: unknown = await c.req.json().catch(() => null);
      const parsed = parseGuestAddBody(body, true);
      if (!parsed || !parsed.expected) return c.json({ error: "invalid_body" }, 400);
      const bookingAction = await buildBookingActionKey(c, eventId, "roster_add", parsed);
      const result = await organizerAddGuest(c.var.db, c.var.clock, {
        eventId,
        actor: actorOf(c),
        hostMemberId: parsed.hostMemberId,
        guestName: parsed.guestName,
        ...(parsed.bumpCapacity !== undefined ? { bumpCapacity: parsed.bumpCapacity } : {}),
        ...(parsed.overrideQueue !== undefined ? { overrideQueue: parsed.overrideQueue } : {}),
        expected: parsed.expected,
        ...(bookingAction ? { bookingAction } : {}),
      });
      return reply(c, result);
    },
  )
  .post(REMOVE_PREVIEW_PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    const err = await contractCheck(c, eventId);
    if (err) return err;
    const parsed = parseRemoveBody(await c.req.json().catch(() => null), false);
    if (!parsed) return c.json({ error: "invalid_body" }, 400);
    const result = await previewOrganizerRemoveMember(c.var.db, c.var.clock, {
      eventId,
      actor: actorOf(c),
      memberId: parsed.memberId,
      enforceIndependentGuestContract: true,
      bookingContractHeader: c.req.header(BOOKING_CONTRACT_HEADER) ?? null,
      ...(parsed.guestId !== undefined ? { guestId: parsed.guestId } : {}),
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      ...(parsed.restoreCapacity !== undefined ? { restoreCapacity: parsed.restoreCapacity } : {}),
    });
    if (result.ok) return c.json({ preview: result.preview });
    return reply(c, result);
  })
  .post(
    REMOVE_PATH,
    requireGuard("member"),
    withBookingActionRecovery("POST /api/v1/events/:id/roster/remove", {
      parse: (body) => parseRemoveBody(body, true),
      actionOf: (parsed) => (parsed.reason === "admin_correction" ? "correction" : "roster_remove"),
      hydrate: hydrateRemoveActionResponse,
    }),
    async (c) => {
      const eventId = c.req.param("id");
      const err = await contractCheck(c, eventId);
      if (err) return err;
      const body: unknown = await c.req.json().catch(() => null);
      const parsed = parseRemoveBody(body, true);
      if (!parsed) return c.json({ error: "invalid_body" }, 400);
      const action = parsed.reason === "admin_correction" ? "correction" : "roster_remove";
      const bookingAction = await buildBookingActionKey(c, eventId, action, parsed);
      const result = await organizerRemoveMember(c.var.db, c.var.clock, {
        eventId,
        actor: actorOf(c),
        memberId: parsed.memberId,
        enforceIndependentGuestContract: true,
        bookingContractHeader: c.req.header(BOOKING_CONTRACT_HEADER) ?? null,
        ...(parsed.guestId !== undefined ? { guestId: parsed.guestId } : {}),
        ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
        ...(parsed.note !== undefined ? { note: parsed.note } : {}),
        ...(parsed.restoreCapacity !== undefined
          ? { restoreCapacity: parsed.restoreCapacity }
          : {}),
        ...(parsed.expected !== undefined ? { expected: parsed.expected } : {}),
        ...(bookingAction ? { bookingAction } : {}),
      });
      return reply(c, result);
    },
  );
