import { and, asc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { clubSettings, event, guest, member, rsvp, series } from "../../../db/schema";
import { promote } from "../../domain/allocation";
import type { Clock } from "../core/clock";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import { requireActor, requireGuard } from "../core/permissions";
import type { PrepaidPort } from "../core/ports";
import { canAccessEvent, canMemberAccessEvent } from "../events/audience";
import { isEventInDraftTerm } from "../events/model";
import { rsvpTier } from "../events/oneoff-rules";
import { createLedgerService } from "../ledger/service";
import { lockMatchingDeactivation } from "../members/deactivation";
import { createNotifyPort } from "../notifications/notify";
import type { AppEnv } from "../types";
import { readOptionalJson } from "../core/body";
import { closeDueEvents } from "./close";
import { recordBookingAction, type BookingActionKey } from "./contracts";
import { rsvpDeps } from "./deps";
import {
  FREE_CANCEL_WINDOW_MS,
  isInMaterialChangeWindow,
  reverseMemberEventCharges,
} from "./eventchange";
import {
  type EventRow,
  type GuestRow,
  type RsvpRow,
  type RsvpStatus,
  type RsvpView,
  parseGuests,
  toRsvpView,
} from "./model";
import {
  buildBookingActionKey,
  canBookSeat,
  lockBookingEvent,
  checkBookingContract,
  computeSeatFeeSek,
  countEligibleQueue,
  hydrateBookingActionResponse,
  reconcilePaidOffers,
  replayBookingAction,
  replyBookingResult,
  toStoredBookingSnapshot,
  withBookingActionRecovery,
  type StaleActionError,
} from "./offers";
import { recordLateCancellationCharge } from "./late-cancellation";
import { inspectSeatCharges } from "./organizer-preview";
import { resolveEventContactNames } from "./event-contacts";
import { resolveEventBookingPolicy } from "./policy";
import {
  afterSeatsFilled,
  chargeConfirmedCandidate,
  eventSeatFeeSek,
  isUnsettledTotalEvent,
} from "./refill";
import { loadRoster } from "./roster";

const LATE_PATH = "/events/:id/rsvp/late";
const CANCEL_PATH = "/events/:id/rsvp/late-cancel";
const STATUS_PATH = "/events/:id/rsvp/postclose";
const DEFAULT_CUTOFF_MIN = 180;

const isActive = (status: RsvpStatus) =>
  status !== "cancelled" && status !== "late_cancelled" && status !== "declined";

const actorId = (c: Context<AppEnv>) => requireActor(c).id;

const RSVP_STATUS_SET = new Set<string>([
  "requested",
  "confirmed",
  "waitlisted",
  "offered",
  "cancelled",
  "late_cancelled",
  "declined",
]);

type LateAction = "join" | "waitlist_join" | "guest_edit";
type CancelAction = "leave" | "late_cancel";

const isSafeNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function parseLateBody(body: unknown): {
  guests: string[];
  action?: LateAction;
  expectedFeeSek?: number;
  expectedStatus?: RsvpStatus | null;
} | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  const allowed = new Set(["guests", "action", "expectedFeeSek", "expectedStatus"]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  const guests = parseGuests(obj.guests === undefined ? {} : { guests: obj.guests });
  if (!guests) return null;
  const out: {
    guests: string[];
    action?: LateAction;
    expectedFeeSek?: number;
    expectedStatus?: RsvpStatus | null;
  } = { guests };
  if (obj.action !== undefined) {
    if (obj.action !== "join" && obj.action !== "waitlist_join" && obj.action !== "guest_edit") {
      return null;
    }
    out.action = obj.action;
  }
  if (obj.expectedFeeSek !== undefined) {
    if (!isSafeNonNegInt(obj.expectedFeeSek)) return null;
    out.expectedFeeSek = obj.expectedFeeSek;
  }
  if (obj.expectedStatus !== undefined) {
    if (
      obj.expectedStatus !== null &&
      (typeof obj.expectedStatus !== "string" || !RSVP_STATUS_SET.has(obj.expectedStatus))
    ) {
      return null;
    }
    out.expectedStatus = obj.expectedStatus as RsvpStatus | null;
  }
  return out;
}

function parseCancelBody(body: unknown): {
  guestId?: string;
  action?: CancelAction;
  expectedStatus?: RsvpStatus;
  expectedFreeCancel?: boolean;
  expectedReversalSek?: number;
} | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  const allowed = new Set([
    "guestId",
    "action",
    "expectedStatus",
    "expectedFreeCancel",
    "expectedReversalSek",
  ]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  const out: {
    guestId?: string;
    action?: CancelAction;
    expectedStatus?: RsvpStatus;
    expectedFreeCancel?: boolean;
    expectedReversalSek?: number;
  } = {};
  if (obj.guestId !== undefined) {
    if (typeof obj.guestId !== "string" || obj.guestId.trim() === "") return null;
    out.guestId = obj.guestId.trim();
  }
  if (obj.action !== undefined) {
    if (obj.action !== "leave" && obj.action !== "late_cancel") return null;
    out.action = obj.action;
  }
  if (obj.expectedStatus !== undefined) {
    if (typeof obj.expectedStatus !== "string" || !RSVP_STATUS_SET.has(obj.expectedStatus)) {
      return null;
    }
    out.expectedStatus = obj.expectedStatus as RsvpStatus;
  }
  if (obj.expectedFreeCancel !== undefined) {
    if (typeof obj.expectedFreeCancel !== "boolean") return null;
    out.expectedFreeCancel = obj.expectedFreeCancel;
  }
  if (obj.expectedReversalSek !== undefined) {
    if (!isSafeNonNegInt(obj.expectedReversalSek)) return null;
    out.expectedReversalSek = obj.expectedReversalSek;
  }
  return out;
}

const toView = toRsvpView;

async function guestsOf(db: Db | Tx, rsvpId: string): Promise<GuestRow[]> {
  return db
    .select()
    .from(guest)
    .where(eq(guest.rsvpId, rsvpId))
    .orderBy(asc(guest.requestedAt), asc(guest.id));
}

async function findRsvp(db: Db | Tx, eventId: string, memberId: string) {
  const [row] = await db
    .select()
    .from(rsvp)
    .where(and(eq(rsvp.eventId, eventId), eq(rsvp.memberId, memberId)));
  return row;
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

async function getCutoffMinutes(db: Db | Tx, e: Pick<EventRow, "seriesId">): Promise<number> {
  if (e.seriesId) {
    const [ser] = await db
      .select({ cutoff: series.autoPromoteCutoffMin })
      .from(series)
      .where(eq(series.id, e.seriesId));
    if (ser?.cutoff !== null && ser?.cutoff !== undefined) return ser.cutoff;
  }
  const [settings] = await db
    .select({ cutoff: clubSettings.autoPromoteCutoffMin })
    .from(clubSettings)
    .where(eq(clubSettings.id, 1));
  return settings?.cutoff ?? DEFAULT_CUTOFF_MIN;
}

export async function runPromotionAndRefill(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  actorRsvpId?: string,
  newlyConfirmed = 0,
): Promise<void> {
  if (resolveEventBookingPolicy(e) === "v2") {
    await reconcilePaidOffers(tx, clock, e);
    return;
  }
  const now = clock.now();
  const cutoffMinutes = await getCutoffMinutes(tx, e);
  const { roster, memberById, guestById } = await loadRoster(tx, e);

  const result = promote({
    mode: e.allocationMode,
    roster,
    now: now.getTime(),
    startsAt: e.startsAt.getTime(),
    cutoffMinutes,
  });

  const notify = createNotifyPort({ db: tx, clock });

  if (result.phase === "auto") {
    for (const p of result.promoted) {
      if (p.kind === "member") {
        const row = memberById.get(p.id);
        if (!row) continue;
        const [updated] = await tx
          .update(rsvp)
          .set({ status: "confirmed", confirmedAt: now })
          .where(eq(rsvp.id, row.id))
          .returning();
        if (!updated) continue;

        await chargeConfirmedCandidate(
          tx,
          clock,
          e,
          row.memberId,
          row.tier,
          null,
          `${row.id}:${String(now.getTime())}`,
          { skipIfAlreadyCharged: true },
        );

        if (row.id !== actorRsvpId) {
          const count = (await guestsOf(tx, row.id)).filter((g) => isActive(g.status)).length;
          await emitRsvpChanged(tx, clock, updated, row.status, count, "promoted");
          await notify.notify({
            memberId: row.memberId,
            category: "rsvp_status",
            title: "You're in",
            body: `A spot opened up for ${e.title} and you've been confirmed.`,
            link: `/events/${e.shareSlug}`,
            idempotencyKey: `promote-notify:${e.id}:${row.id}:${String(now.getTime())}`,
          });
        }
      } else {
        const g = guestById.get(p.id);
        if (!g || g.rsvpId === null) continue;
        const host = memberById.get(g.rsvpId);
        if (!host) continue;
        await tx.update(guest).set({ status: "confirmed" }).where(eq(guest.id, g.id));
        await chargeConfirmedCandidate(
          tx,
          clock,
          e,
          g.hostMemberId,
          host.tier,
          g.id,
          `guest:${g.id}:${String(now.getTime())}`,
          { skipIfAlreadyCharged: true },
        );
        if (host.id !== actorRsvpId) {
          await notify.notify({
            memberId: g.hostMemberId,
            category: "rsvp_status",
            title: "Guest confirmed",
            body: `Your guest ${g.name} for ${e.title} has been confirmed from the waitlist.`,
            link: `/events/${e.shareSlug}`,
            idempotencyKey: `promote-notify:${e.id}:guest:${g.id}:${String(now.getTime())}`,
          });
        }
      }
    }

    await afterSeatsFilled(tx, clock, e, newlyConfirmed + result.promoted.length);
    return;
  }

  // Phase "offer": mark eligible waitlisted candidates as "offered" and notify them.
  for (const candidate of result.offeredTo) {
    if (candidate.kind === "member") {
      const row = memberById.get(candidate.id);
      if (!row || row.status === "offered") continue;
      await tx.update(rsvp).set({ status: "offered" }).where(eq(rsvp.id, row.id));
      await notify.notify({
        memberId: row.memberId,
        category: "rsvp_status",
        title: "Spot available",
        body: `A spot opened up for ${e.title}. Tap to claim it.`,
        link: `/events/${e.shareSlug}`,
        idempotencyKey: `offer-notify:${e.id}:${row.id}:${String(now.getTime())}`,
      });
    } else {
      const g = guestById.get(candidate.id);
      if (!g || g.rsvpId === null || g.status === "offered") continue;
      const host = memberById.get(g.rsvpId);
      if (!host) continue;
      await tx.update(guest).set({ status: "offered" }).where(eq(guest.id, g.id));
      await notify.notify({
        memberId: g.hostMemberId,
        category: "rsvp_status",
        title: "Spot available for guest",
        body: `A spot opened up for your guest ${g.name} at ${e.title}. Tap to claim it.`,
        link: `/events/${e.shareSlug}`,
        idempotencyKey: `offer-notify:${e.id}:guest:${g.id}:${String(now.getTime())}`,
      });
    }
  }

  // Offer phase fills no seats itself, but a late immediate-confirm that routed here
  // (canImmediateConfirm, postclose.ts:~490) did — its refill must still run
  // (F-I1-003: the canceller's charge was never reversed).
  await afterSeatsFilled(tx, clock, e, newlyConfirmed);
}

type PostCloseError =
  | "not_found"
  | "not_eligible"
  | "invalid_body"
  | "rsvp_not_closed"
  | "rsvp_cutoff_frozen"
  | "event_ended"
  | "event_not_settled"
  | "guest_limit"
  | "no_active_rsvp"
  | "idempotency_key_payload_mismatch";

type PostCloseResult =
  | { ok: true; rsvp: RsvpView; chargedSek?: number }
  | { ok: true; replayed: true; statusCode: number; body: Record<string, unknown> }
  | { ok: false; error: PostCloseError; max?: number }
  | StaleActionError;

export async function putLateRsvp(
  db: Db,
  clock: Clock,
  prepaid: PrepaidPort,
  input: {
    eventId: string;
    memberId: string;
    guests: string[];
    action?: LateAction;
    expectedFeeSek?: number;
    expectedStatus?: RsvpStatus | null;
    bookingAction?: BookingActionKey;
  },
): Promise<PostCloseResult> {
  const [peek] = await db.select().from(event).where(eq(event.id, input.eventId));
  if (!peek || (await isEventInDraftTerm(db, peek))) return { ok: false, error: "not_found" };
  if (!(await canMemberAccessEvent(db, input.memberId, peek))) {
    return { ok: false, error: "not_eligible" };
  }

  await closeDueEvents(db, clock, { targetEventId: input.eventId });

  return db.transaction(async (tx) => {
    const e = await lockBookingEvent(tx, input.eventId);
    if (!e) return { ok: false, error: "not_found" } as const;
    const isV2 = resolveEventBookingPolicy(e) === "v2";
    if (isV2) {
      const replayed = await replayBookingAction(tx, input.bookingAction);
      if (replayed) return replayed;
    }
    if (!(await canBookSeat(tx, e, input.memberId))) {
      return { ok: false, error: "not_eligible" } as const;
    }
    if (
      isV2 &&
      (!input.action || (input.action === "join" && input.expectedFeeSek === undefined))
    ) {
      return { ok: false, error: "invalid_body" } as const;
    }
    const now = clock.now();
    if (e.status === "cancelled" || e.status === "completed" || e.startsAt <= now) {
      return { ok: false, error: "event_ended" } as const;
    }
    if (e.status !== "closed") {
      return { ok: false, error: "rsvp_not_closed" } as const;
    }
    if (isUnsettledTotalEvent(e)) {
      return { ok: false, error: "event_not_settled" } as const;
    }
    if (input.guests.length > e.maxGuestsPerMember) {
      return { ok: false, error: "guest_limit", max: e.maxGuestsPerMember } as const;
    }

    const existing = await findRsvp(tx, e.id, input.memberId);
    const reopening = !existing || !isActive(existing.status);
    const currentStatus: RsvpStatus | null = existing?.status ?? null;

    if (isV2 && input.action === "guest_edit" && reopening) {
      return {
        ok: false,
        error: "stale_action",
        reason: "booking_cancelled",
        actualStatus: currentStatus,
      } as const;
    }
    if (input.expectedStatus !== undefined && currentStatus !== input.expectedStatus) {
      return {
        ok: false,
        error: "stale_action",
        reason: "status_changed",
        actualStatus: currentStatus,
      } as const;
    }

    const cutoffMin = await getCutoffMinutes(tx, e);
    if (!isV2 && reopening && now.getTime() >= e.startsAt.getTime() - cutoffMin * 60_000) {
      return { ok: false, error: "rsvp_cutoff_frozen" } as const;
    }

    const isPrepaid =
      e.kind === "series"
        ? await prepaid.isPrepaid({ memberId: input.memberId, eventId: e.id, tx })
        : false;
    const tier = rsvpTier(e, isPrepaid);

    const { roster: initialRoster } = await loadRoster(tx, e);
    const previousStatus = existing?.status ?? null;
    const before = existing ? toView(existing, await guestsOf(tx, existing.id)) : null;

    const freeSpots = Math.max(0, e.capacity - initialRoster.confirmed.length);
    const eligibleQueueCount = countEligibleQueue(initialRoster);
    let canImmediateConfirm: boolean;

    if (isV2) {
      if (input.action === "waitlist_join") {
        if (!reopening) {
          return {
            ok: false,
            error: "stale_action",
            reason: "status_changed",
            actualStatus: existing.status,
          } as const;
        }
        canImmediateConfirm = false;
      } else if (input.action === "guest_edit") {
        // Removing a seat requires a guest-specific leave or cancellation.
        if (before && input.guests.length < before.guests.length) {
          return { ok: false, error: "stale_action", reason: "status_changed" } as const;
        }
        canImmediateConfirm = false;
      } else if (input.action === "join") {
        if (existing?.status === "confirmed") {
          return {
            ok: false,
            error: "stale_action",
            reason: "already_confirmed",
            actualStatus: existing.status,
          } as const;
        }
        if (eligibleQueueCount > 0) {
          return { ok: false, error: "stale_action", reason: "queue_exists" } as const;
        }
        if (freeSpots <= 0) {
          return { ok: false, error: "stale_action", reason: "no_seat" } as const;
        }
        const liveFee = await computeSeatFeeSek(tx, e, input.memberId, null, prepaid);
        if (liveFee.feeSek !== input.expectedFeeSek) {
          return {
            ok: false,
            error: "stale_action",
            reason: "price_changed",
            actualFeeSek: liveFee.feeSek,
          } as const;
        }
        canImmediateConfirm = true;
      } else {
        return { ok: false, error: "invalid_body" } as const;
      }
    } else {
      // Outside cutoff: if joining into an open spot when the waitlist is empty, confirm immediately.
      canImmediateConfirm = reopening && initialRoster.waitlist.length === 0 && freeSpots > 0;
    }

    let row: RsvpRow;
    if (!existing) {
      const [created] = await tx
        .insert(rsvp)
        .values({
          id: `rsv_${crypto.randomUUID()}`,
          eventId: e.id,
          memberId: input.memberId,
          status: canImmediateConfirm ? "confirmed" : "waitlisted",
          tier,
          requestedAt: now,
          confirmedAt: canImmediateConfirm ? now : null,
          offerId: null,
        })
        .returning();
      if (!created) throw new Error("putLateRsvp: insert returned no row");
      row = created;
    } else if (reopening) {
      const [updated] = await tx
        .update(rsvp)
        .set({
          status: canImmediateConfirm ? "confirmed" : "waitlisted",
          tier,
          requestedAt: now,
          confirmedAt: canImmediateConfirm ? now : null,
          cancelledAt: null,
          offerId: null,
          refilled: false,
        })
        .where(eq(rsvp.id, existing.id))
        .returning();
      if (!updated) throw new Error("putLateRsvp: update returned no row");
      row = updated;
    } else {
      row = existing;
    }

    let chargedSek = 0;
    if (canImmediateConfirm) {
      const chargeRes = await chargeConfirmedCandidate(
        tx,
        clock,
        e,
        row.memberId,
        row.tier,
        null,
        isV2 && input.bookingAction
          ? `${row.id}:join:${input.bookingAction.idempotencyKey}`
          : `${row.id}:${String(now.getTime())}`,
        { skipIfAlreadyCharged: true, prepaid },
      );
      chargedSek = chargeRes.reused || !chargeRes.entryId ? 0 : eventSeatFeeSek(e);
    }

    // Guests: keep active ones in order (name edits are free), cancel/late_cancel extras, add new as tier 3 waitlisted.
    const active = reopening ? [] : (await guestsOf(tx, row.id)).filter((g) => isActive(g.status));
    const freeWindow = isInMaterialChangeWindow(e, now);
    for (const [i, g] of active.entries()) {
      const name = input.guests[i];
      if (name === undefined) {
        if (g.status === "confirmed" && freeWindow) {
          await reverseMemberEventCharges(tx, clock, {
            eventId: e.id,
            memberId: input.memberId,
            guestId: g.id,
            keyPrefix: "free-cancel",
          });
        }
        await cancelGuestRow(tx, g, now, freeWindow, clock, isV2);
      } else if (name !== g.name) {
        await tx.update(guest).set({ name }).where(eq(guest.id, g.id));
      }
    }

    const added = input.guests.slice(active.length);
    if (added.length > 0) {
      await tx.insert(guest).values(
        added.map((name, i) => ({
          id: `gst_${String(active.length + i).padStart(2, "0")}_${crypto.randomUUID()}`,
          rsvpId: row.id,
          eventId: e.id,
          hostMemberId: input.memberId,
          name,
          status: "waitlisted" as const,
          tier: 3,
          requestedAt: now,
        })),
      );
    }

    await runPromotionAndRefill(tx, clock, e, row.id, canImmediateConfirm ? 1 : 0);
    row = (await findRsvp(tx, e.id, input.memberId)) ?? row;

    const after = toView(row, await guestsOf(tx, row.id));
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await emitRsvpChanged(tx, clock, row, previousStatus, after.guests.length, "rsvp");
    }
    if (isV2 && input.bookingAction) {
      await recordBookingAction(tx, clock, {
        ...input.bookingAction,
        statusCode: 200,
        responseJson: toStoredBookingSnapshot(after, chargedSek),
      });
    }
    return isV2
      ? ({ ok: true, rsvp: after, chargedSek } as const)
      : ({ ok: true, rsvp: after } as const);
  });
}

async function cancelGuestRow(
  tx: Tx,
  g: GuestRow,
  now: Date,
  freeWindow: boolean,
  clock: Clock,
  isV2: boolean,
): Promise<boolean> {
  const wasConfirmed = g.status === "confirmed";
  const isLate = wasConfirmed && !freeWindow;
  if (isLate && isV2) await recordLateCancellationCharge(tx, clock, g, now);
  await tx
    .update(guest)
    .set({
      status: isLate ? "late_cancelled" : "cancelled",
      cancelledAt: now,
      ...(isLate ? { firstLateCancelledAt: g.firstLateCancelledAt ?? now } : {}),
      offerId: null,
      activeChargeEntryId: null,
    })
    .where(eq(guest.id, g.id));
  return wasConfirmed;
}

export async function lateCancelRsvp(
  db: Db | Tx,
  clock: Clock,
  input: {
    eventId: string;
    memberId: string;
    guestId?: string;
    action?: CancelAction;
    expectedStatus?: RsvpStatus;
    expectedFreeCancel?: boolean;
    expectedReversalSek?: number;
    bookingAction?: BookingActionKey;
    enforceAccess?: boolean;
    deactivatedAt?: Date;
  },
): Promise<PostCloseResult> {
  if (input.enforceAccess !== false) {
    const [peek] = await db.select().from(event).where(eq(event.id, input.eventId));
    if (!peek || (await isEventInDraftTerm(db, peek))) return { ok: false, error: "not_found" };
    if (!(await canMemberAccessEvent(db, input.memberId, peek))) {
      return { ok: false, error: "not_eligible" };
    }
  }

  await closeDueEvents(db, clock, { targetEventId: input.eventId, onlyTarget: true });

  return db.transaction(async (tx) => {
    const e = await lockBookingEvent(tx, input.eventId);
    if (!e) return { ok: false, error: "not_found" } as const;
    if (
      input.deactivatedAt &&
      !(await lockMatchingDeactivation(tx, input.memberId, input.deactivatedAt))
    ) {
      return { ok: false, error: "no_active_rsvp" } as const;
    }
    const isV2 = resolveEventBookingPolicy(e) === "v2";
    if (isV2) {
      const replayed = await replayBookingAction(tx, input.bookingAction);
      if (replayed) return replayed;
    }
    if (input.enforceAccess !== false && !(await canBookSeat(tx, e, input.memberId))) {
      return { ok: false, error: "not_eligible" } as const;
    }
    if (isV2 && input.bookingAction && !input.action) {
      // Membership exit calls directly without an HTTP action.
      return { ok: false, error: "invalid_body" } as const;
    }
    const now = clock.now();
    if (e.status === "cancelled" || e.status === "completed" || e.startsAt <= now) {
      return { ok: false, error: "event_ended" } as const;
    }
    if (e.status !== "closed") {
      return { ok: false, error: "rsvp_not_closed" } as const;
    }

    const row = await findRsvp(tx, e.id, input.memberId);
    if (!row || !isActive(row.status)) {
      return { ok: false, error: "no_active_rsvp" } as const;
    }

    const currentGuests = await guestsOf(tx, row.id);
    const freeWindow = isInMaterialChangeWindow(e, now);

    if (input.expectedReversalSek !== undefined) {
      // Waiver writes take the same member lock. Check the displayed amount before any mutation.
      await tx
        .select({ id: member.id })
        .from(member)
        .where(eq(member.id, input.memberId))
        .for("no key update");
      const confirmedGuestIds = currentGuests
        .filter((g) => g.status === "confirmed" && (!input.guestId || input.guestId === g.id))
        .map((g) => g.id);
      const amount = freeWindow
        ? (
            await inspectSeatCharges(tx, clock, e, input.memberId, {
              includeMember: !input.guestId && row.status === "confirmed",
              guestIds: confirmedGuestIds,
            })
          ).reversedSek
        : null;
      if (amount !== input.expectedReversalSek) {
        return { ok: false, error: "stale_action", reason: "reversal_changed" } as const;
      }
    }

    if (input.guestId) {
      const target = currentGuests.find((g) => g.id === input.guestId && isActive(g.status));
      if (!target) return { ok: false, error: "not_found" } as const;
      if (input.action === "leave" && target.status === "confirmed") {
        return {
          ok: false,
          error: "stale_action",
          reason: "already_confirmed",
          actualStatus: target.status,
        } as const;
      }
      if (
        (isV2 && input.action === "late_cancel" && target.status !== "confirmed") ||
        (input.expectedStatus !== undefined && target.status !== input.expectedStatus) ||
        (isV2 && input.expectedFreeCancel === true && !freeWindow)
      ) {
        return {
          ok: false,
          error: "stale_action",
          reason: "status_changed",
          actualStatus: target.status,
        } as const;
      }
      if (target.status === "confirmed" && freeWindow) {
        await reverseMemberEventCharges(tx, clock, {
          eventId: e.id,
          memberId: input.memberId,
          guestId: target.id,
          keyPrefix: "free-cancel",
        });
      }
      const wasConfirmed = await cancelGuestRow(tx, target, now, freeWindow, clock, isV2);

      if (wasConfirmed) {
        await runPromotionAndRefill(tx, clock, e, row.id);
      }
      const updatedGuests = await guestsOf(tx, row.id);
      const after = toView(row, updatedGuests);
      await emitRsvpChanged(tx, clock, row, row.status, after.guests.length, "rsvp");
      if (isV2 && input.bookingAction) {
        await recordBookingAction(tx, clock, {
          ...input.bookingAction,
          statusCode: 200,
          responseJson: toStoredBookingSnapshot(after),
        });
      }
      return { ok: true, rsvp: after } as const;
    }

    if (input.action === "leave" && row.status === "confirmed") {
      return {
        ok: false,
        error: "stale_action",
        reason: "already_confirmed",
        actualStatus: row.status,
      } as const;
    }
    if (
      (isV2 && input.action === "late_cancel" && row.status !== "confirmed") ||
      (input.expectedStatus !== undefined && row.status !== input.expectedStatus) ||
      (isV2 && input.expectedFreeCancel === true && !freeWindow)
    ) {
      return {
        ok: false,
        error: "stale_action",
        reason: "status_changed",
        actualStatus: row.status,
      } as const;
    }

    // Host cancel cascades to all active guests.
    const hostWasConfirmed = row.status === "confirmed";
    const confirmedGuestIds = currentGuests
      .filter((g) => isActive(g.status) && g.status === "confirmed")
      .map((g) => g.id);

    if (freeWindow) {
      await reverseMemberEventCharges(tx, clock, {
        eventId: e.id,
        memberId: input.memberId,
        seatScope: { includeMember: hostWasConfirmed, guestIds: confirmedGuestIds },
        keyPrefix: "free-cancel",
      });
    }

    const isLate = hostWasConfirmed && !freeWindow;
    if (isLate && isV2) await recordLateCancellationCharge(tx, clock, row, now);
    const [cancelled] = await tx
      .update(rsvp)
      .set({
        status: isLate ? "late_cancelled" : "cancelled",
        cancelledAt: now,
        ...(isLate ? { firstLateCancelledAt: row.firstLateCancelledAt ?? now } : {}),
        offerId: null,
        activeChargeEntryId: null,
        activeChargeReused: false,
        // #197: stamp the capacity in effect at cancel time. A later capacity raise
        // refunds this member only if final capacity EXCEEDS this stamp — the seat
        // was genuinely re-sold (an extra court), not restored from a reduction.
        ...(isLate ? { cancelledAtCapacity: e.capacity } : {}),
      })
      .where(eq(rsvp.id, row.id))
      .returning();
    if (!cancelled) throw new Error("lateCancelRsvp: update returned no row");

    let freedSpot = hostWasConfirmed;
    for (const g of currentGuests) {
      if (!isActive(g.status)) continue;
      if (await cancelGuestRow(tx, g, now, freeWindow, clock, isV2)) freedSpot = true;
    }

    if (freedSpot) {
      await runPromotionAndRefill(tx, clock, e, cancelled.id);
    }

    await emitRsvpChanged(tx, clock, cancelled, row.status, 0, "cancel");
    const after = toView(cancelled, []);
    if (isV2 && input.bookingAction) {
      await recordBookingAction(tx, clock, {
        ...input.bookingAction,
        statusCode: 200,
        responseJson: toStoredBookingSnapshot(after),
      });
    }
    return { ok: true, rsvp: after } as const;
  });
}

const reply = replyBookingResult;

export default new Hono<AppEnv>()
  .use(STATUS_PATH, contextMiddleware())
  .use(LATE_PATH, contextMiddleware())
  .use(CANCEL_PATH, contextMiddleware())
  .get(STATUS_PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    let [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (!e || (await isEventInDraftTerm(c.var.db, e))) return c.json({ error: "not_found" }, 404);
    if (!(await canAccessEvent(c.var.db, requireActor(c), e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    if ((await closeDueEvents(c.var.db, c.var.clock, { targetEventId: eventId })) > 0) {
      const [refreshed] = await c.var.db.select().from(event).where(eq(event.id, eventId));
      if (refreshed) e = refreshed;
    }

    const now = c.var.clock.now();
    const memberId = actorId(c);
    const hasStarted = e.startsAt <= now;
    const bookingPolicy = resolveEventBookingPolicy(e);

    const freeCancel = !hasStarted && e.status === "closed" && isInMaterialChangeWindow(e, now);
    const status = await c.var.db.transaction(
      async (tx) => {
        const row = await findRsvp(tx, eventId, memberId);
        const rowGuests = row ? await guestsOf(tx, row.id) : [];
        const activeGuests =
          row && isActive(row.status) ? rowGuests.filter((g) => isActive(g.status)) : [];
        const { roster } = await loadRoster(tx, e);
        const freeSpots = Math.max(0, e.capacity - roster.confirmed.length);
        const waitlistCount = roster.waitlist.length;
        const eligibleQueueCount = countEligibleQueue(roster);
        const memberFee = await computeSeatFeeSek(
          tx,
          e,
          memberId,
          null,
          rsvpDeps().prepaid(tx),
          row ? { legacyTier: row.tier } : undefined,
        );
        const offerExpired =
          hasStarted &&
          (row?.status === "offered" || activeGuests.some((g) => g.status === "offered"));
        const offerId = hasStarted || row?.status !== "offered" ? null : (row.offerId ?? null);
        const seatFeeSek = isUnsettledTotalEvent(e) ? null : eventSeatFeeSek(e);
        let freeCancelReversal: { bookingSek: number; guestSek: Record<string, number> } | null =
          null;
        if (freeCancel && row && isActive(row.status)) {
          const confirmedGuests = activeGuests.filter((g) => g.status === "confirmed");
          const itemized = new Map<
            string,
            Awaited<ReturnType<ReturnType<typeof createLedgerService>["itemize"]>>
          >();
          const quote = (includeMember: boolean, guestIds: string[]) =>
            inspectSeatCharges(tx, c.var.clock, e, memberId, { includeMember, guestIds }, itemized);
          const booking = await quote(
            row.status === "confirmed",
            confirmedGuests.map((g) => g.id),
          );
          const guestSek: Record<string, number> = {};
          for (const g of confirmedGuests) {
            guestSek[g.id] = (await quote(false, [g.id])).reversedSek;
          }
          freeCancelReversal = { bookingSek: booking.reversedSek, guestSek };
        }
        return {
          rsvp: row ? toView(row, rowGuests, { hideExpiredOffers: hasStarted }) : null,
          freeSpots,
          waitlistCount,
          eligibleQueueCount,
          unitFeeSek: memberFee.feeSek,
          guestUnitFeeSek: seatFeeSek,
          seatFeeSek,
          coveredByPass: memberFee.coveredByPass,
          hasRetainedCharge: memberFee.hasRetainedCharge,
          inFreeCancelWindow: freeCancel,
          freeCancelReversal,
          freeCancelUntil: e.materialChangeAt
            ? new Date(
                Math.min(
                  e.materialChangeAt.getTime() + FREE_CANCEL_WINDOW_MS,
                  e.startsAt.getTime(),
                ),
              ).toISOString()
            : null,
          offerExpired,
          offerId,
          serverNow: now.toISOString(),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );

    const [cutoffMin, contactNames] = await Promise.all([
      getCutoffMinutes(c.var.db, e),
      resolveEventContactNames(c.var.db, e),
    ]);
    const isPastCutoff = now.getTime() >= e.startsAt.getTime() - cutoffMin * 60_000;
    const canDirectJoin =
      e.status === "closed" &&
      !hasStarted &&
      !isUnsettledTotalEvent(e) &&
      status.freeSpots > 0 &&
      status.eligibleQueueCount === 0 &&
      (bookingPolicy === "v2" || !isPastCutoff);

    return c.json({
      ...status,
      bookingPolicy,
      isPastCutoff,
      canDirectJoin,
      contactNames,
    });
  })
  .put(
    LATE_PATH,
    requireGuard("member"),
    withBookingActionRecovery(`PUT /api/v1${LATE_PATH}`, {
      parse: parseLateBody,
      actionOf: (parsed) => parsed.action ?? "join",
      hashPayload: (raw) => raw,
      hydrate: hydrateBookingActionResponse,
      cacheClientErrors: true,
    }),
    async (c) => {
      const rawBody = await readOptionalJson(c);
      const parsed = parseLateBody(rawBody);
      if (!parsed) return c.json({ error: "invalid_body" }, 400);
      const eventId = c.req.param("id");
      const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
      if (e && (await isEventInDraftTerm(c.var.db, e))) {
        return c.json({ error: "not_found" }, 404);
      }
      if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
        return c.json({ error: "not_eligible" }, 403);
      }
      const contractErr = checkBookingContract(c, e);
      if (contractErr) return contractErr;
      const bookingAction = await buildBookingActionKey(
        c,
        eventId,
        parsed.action ?? "join",
        rawBody,
      );
      const result = await putLateRsvp(c.var.db, c.var.clock, rsvpDeps().prepaid(c.var.db), {
        eventId,
        memberId: actorId(c),
        guests: parsed.guests,
        ...(parsed.action !== undefined ? { action: parsed.action } : {}),
        ...(parsed.expectedFeeSek !== undefined ? { expectedFeeSek: parsed.expectedFeeSek } : {}),
        ...(parsed.expectedStatus !== undefined ? { expectedStatus: parsed.expectedStatus } : {}),
        ...(bookingAction ? { bookingAction } : {}),
      });
      return reply(c, result);
    },
  )
  .post(
    CANCEL_PATH,
    requireGuard("member"),
    withBookingActionRecovery(`POST /api/v1${CANCEL_PATH}`, {
      parse: parseCancelBody,
      actionOf: (parsed) => parsed.action ?? "late_cancel",
      hashPayload: (raw) => raw,
      hydrate: hydrateBookingActionResponse,
      cacheClientErrors: true,
    }),
    async (c) => {
      const rawBody = await readOptionalJson(c);
      const parsed = parseCancelBody(rawBody);
      if (!parsed) return c.json({ error: "invalid_body" }, 400);
      const eventId = c.req.param("id");
      const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
      if (e && (await isEventInDraftTerm(c.var.db, e))) {
        return c.json({ error: "not_found" }, 404);
      }
      if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
        return c.json({ error: "not_eligible" }, 403);
      }
      const contractErr = checkBookingContract(c, e);
      if (contractErr) return contractErr;
      const bookingAction = await buildBookingActionKey(
        c,
        eventId,
        parsed.action ?? "late_cancel",
        rawBody,
      );
      const result = await lateCancelRsvp(c.var.db, c.var.clock, {
        eventId,
        memberId: actorId(c),
        enforceAccess: true,
        ...(parsed.guestId ? { guestId: parsed.guestId } : {}),
        ...(parsed.action !== undefined ? { action: parsed.action } : {}),
        ...(parsed.expectedStatus !== undefined ? { expectedStatus: parsed.expectedStatus } : {}),
        ...(parsed.expectedFreeCancel !== undefined
          ? { expectedFreeCancel: parsed.expectedFreeCancel }
          : {}),
        ...(parsed.expectedReversalSek !== undefined
          ? { expectedReversalSek: parsed.expectedReversalSek }
          : {}),
        ...(bookingAction ? { bookingAction } : {}),
      });
      return reply(c, result);
    },
  );
