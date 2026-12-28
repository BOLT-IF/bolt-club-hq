import { and, eq, inArray } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";

import { event, guest, member, rsvp, series } from "../../../db/schema";
import type { Roster } from "../../domain/allocation";
import type { Clock } from "../core/clock";
import type { Tx } from "../core/db/client";
import { idempotent, SKIP_IDEMPOTENCY_STORE_HEADER } from "../core/idempotency";
import { requireActor } from "../core/permissions";
import type { PrepaidPort } from "../core/ports";
import { canAccessEvent } from "../events/audience";
import { createNotifyPort } from "../notifications/notify";
import type { AppEnv } from "../types";
import {
  BOOKING_CONTRACT_HEADER,
  findBookingAction,
  hashBookingPayload,
  requireBookingContractVersion,
  type BookingActionKey,
  type BookingActionKind,
} from "./contracts";
import { rsvpDeps } from "./deps";
import type { EventRow, RsvpStatus, RsvpView } from "./model";
import { resolveEventBookingPolicy } from "./policy";
import { eventSeatFeeSek, findUnreversedCharge, isUnsettledTotalEvent } from "./refill";
import { loadRoster } from "./roster";

export type OfferReconcileReason = "vacancy" | "full" | "capacity_reduced" | "expired";

export type StaleActionReason =
  | "offer_invalid"
  | "price_changed"
  | "already_confirmed"
  | "booking_cancelled"
  | "queue_exists"
  | "no_seat"
  | "status_changed";

export interface StaleActionError {
  readonly ok: false;
  readonly error: "stale_action";
  readonly reason: StaleActionReason;
  readonly actualFeeSek?: number | null;
  readonly actualStatus?: RsvpStatus | null;
}

export interface StoredBookingSnapshot {
  readonly rsvp: {
    readonly id: string;
    readonly status: RsvpStatus;
    readonly tier: number;
    readonly offerId: string | null;
    readonly firstLateCancelledAt: string | null;
    readonly guests: ReadonlyArray<{
      readonly id: string;
      readonly status: RsvpStatus;
      readonly offerId: string | null;
    }>;
  };
  readonly chargedSek?: number;
}

// Pass issuance and revocation lock the series for update. Share that lock
// before taking the event lock so coverage cannot change between quote and charge.
export async function lockBookingEvent(tx: Tx, eventId: string) {
  await tx
    .select({ id: series.id })
    .from(series)
    .innerJoin(event, eq(event.seriesId, series.id))
    .where(and(eq(event.id, eventId), eq(event.bookingPolicy, "v2")))
    .for("share", { of: series });
  const [locked] = await tx.select().from(event).where(eq(event.id, eventId)).for("update");
  return locked;
}

export async function canBookSeat(tx: Tx, e: EventRow, memberId: string) {
  const [actor] = await tx
    .select({ id: member.id, role: member.role, status: member.status })
    .from(member)
    .where(eq(member.id, memberId));
  return actor && canAccessEvent(tx, { ...actor, seriesIds: [] }, e);
}

function confirmedHostSet(roster: Roster): Set<string> {
  const hosts = new Set<string>();
  for (const c of roster.confirmed) {
    if (c.kind === "member") hosts.add(c.id);
  }
  return hosts;
}

/** Counts eligible waiting seats: waiting/offered members plus waiting/offered guests whose host is confirmed. */
export function countEligibleQueue(roster: Roster): number {
  const hosts = confirmedHostSet(roster);
  let count = 0;
  for (const c of roster.waitlist) {
    if (c.kind === "member" || hosts.has(c.hostId)) count++;
  }
  return count;
}

/**
 * Shared live fee calculation for a seat on a closed event.
 * Matches `chargeConfirmedCandidate`: returns `feeSek: null` for unsettled total-mode events,
 * `0` when covered by a live pass (member series seat on `v2`) or when reusing an unreversed
 * retained charge for that exact seat.
 */
export async function computeSeatFeeSek(
  tx: Tx,
  e: EventRow,
  memberId: string,
  guestId: string | null,
  prepaid?: PrepaidPort,
  options?: { legacyTier?: number },
): Promise<{ feeSek: number | null; coveredByPass: boolean; hasRetainedCharge: boolean }> {
  if (isUnsettledTotalEvent(e)) {
    return { feeSek: null, coveredByPass: false, hasRetainedCharge: false };
  }
  const baseFee = eventSeatFeeSek(e);
  if (baseFee <= 0) {
    return { feeSek: 0, coveredByPass: false, hasRetainedCharge: false };
  }

  const isV2 = resolveEventBookingPolicy(e) === "v2";
  if (!guestId && e.kind === "series") {
    if (isV2) {
      const port = prepaid ?? rsvpDeps().prepaid(tx);
      if (await port.isPrepaid({ memberId, eventId: e.id, tx })) {
        return { feeSek: 0, coveredByPass: true, hasRetainedCharge: false };
      }
    } else if (options?.legacyTier === 1) {
      return { feeSek: 0, coveredByPass: true, hasRetainedCharge: false };
    }
  }

  if (isV2) {
    const retained = await findUnreversedCharge(tx, e.id, memberId, guestId);
    if (retained) {
      return { feeSek: 0, coveredByPass: false, hasRetainedCharge: true };
    }
  }

  return { feeSek: baseFee, coveredByPass: false, hasRetainedCharge: false };
}

/**
 * Single shared paid-offer reconciler for closed `v2` events (S14.2 / A04-A06).
 * - Full, started, or unsettled events withdraw all `"offered"` rows and clear `offerId`.
 *   Withdrawal notices are sent only before start on settled events, deduplicated per `offerId`.
 * - Open pre-start events withdraw offers from guests whose host is no longer confirmed, and
 *   issue fresh `offerId` values (with one notification each) to every eligible `"waitlisted"`
 *   seat while leaving already-`"offered"` eligible seats untouched.
 */
export async function reconcilePaidOffers(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  options: { reason?: OfferReconcileReason } = {},
): Promise<{ offeredCount: number; withdrawnCount: number }> {
  if (e.status !== "closed" || resolveEventBookingPolicy(e) !== "v2") {
    return { offeredCount: 0, withdrawnCount: 0 };
  }

  const { roster, memberById, guestById } = await loadRoster(tx, e);
  const now = clock.now();
  const hasStarted = e.startsAt <= now || options.reason === "expired";
  const unsettled = isUnsettledTotalEvent(e);
  const freeSpots = Math.max(0, e.capacity - roster.confirmed.length);
  const notify = createNotifyPort({ db: tx, clock });
  const atMs = String(now.getTime());

  let withdrawnCount = 0;
  let offeredCount = 0;

  if (freeSpots === 0 || hasStarted || unsettled) {
    const offeredMembers = [...memberById.values()].filter((m) => m.status === "offered");
    const offeredGuests = [...guestById.values()].filter((g) => g.status === "offered");

    if (offeredMembers.length > 0) {
      await tx
        .update(rsvp)
        .set({ status: "waitlisted", offerId: null })
        .where(
          inArray(
            rsvp.id,
            offeredMembers.map((m) => m.id),
          ),
        );
    }
    if (offeredGuests.length > 0) {
      await tx
        .update(guest)
        .set({ status: "waitlisted", offerId: null })
        .where(
          inArray(
            guest.id,
            offeredGuests.map((g) => g.id),
          ),
        );
    }
    withdrawnCount = offeredMembers.length + offeredGuests.length;

    if (!hasStarted && !unsettled) {
      const isCut = options.reason === "capacity_reduced";
      for (const m of offeredMembers) {
        await notify.notify({
          memberId: m.memberId,
          category: "rsvp_status",
          title: isCut ? "Offer withdrawn" : "Spot no longer available",
          body: isCut
            ? "The organizer reduced capacity. You're still waiting."
            : `The open spot for ${e.title} was claimed by someone else; you are back on the waitlist.`,
          link: `/events/${e.shareSlug}`,
          idempotencyKey: `offer-withdrawn:${e.id}:${m.id}:${m.offerId ?? atMs}`,
        });
      }
      for (const g of offeredGuests) {
        const host = memberById.get(g.rsvpId);
        if (!host) continue;
        await notify.notify({
          memberId: host.memberId,
          category: "rsvp_status",
          title: isCut ? "Guest offer withdrawn" : "Guest spot no longer available",
          body: isCut
            ? `The organizer reduced capacity. Your guest ${g.name} is still waiting.`
            : `The open spot for your guest ${g.name} at ${e.title} was claimed by someone else; they are back on the waitlist.`,
          link: `/events/${e.shareSlug}`,
          idempotencyKey: `offer-withdrawn:${e.id}:guest:${g.id}:${g.offerId ?? atMs}`,
        });
      }
    }

    return { offeredCount: 0, withdrawnCount };
  }

  const confirmedHosts = confirmedHostSet(roster);

  for (const g of guestById.values()) {
    if (g.status !== "offered" || confirmedHosts.has(g.rsvpId)) continue;
    const host = memberById.get(g.rsvpId);
    await tx.update(guest).set({ status: "waitlisted", offerId: null }).where(eq(guest.id, g.id));
    withdrawnCount++;
    if (host) {
      await notify.notify({
        memberId: host.memberId,
        category: "rsvp_status",
        title: "Guest spot no longer available",
        body: `The open spot for your guest ${g.name} at ${e.title} was withdrawn because your own spot is no longer confirmed; they are back on the waitlist.`,
        link: `/events/${e.shareSlug}`,
        idempotencyKey: `offer-withdrawn:${e.id}:guest:${g.id}:${g.offerId ?? atMs}`,
      });
    }
  }

  for (const m of memberById.values()) {
    if (m.status !== "waitlisted") continue;
    const offerId = `off_${crypto.randomUUID()}`;
    await tx
      .update(rsvp)
      .set({ status: "offered", offerId })
      .where(and(eq(rsvp.id, m.id), eq(rsvp.status, "waitlisted")));
    await notify.notify({
      memberId: m.memberId,
      category: "rsvp_status",
      title: "Spot available",
      body: `A spot opened up for ${e.title}. Tap to claim it.`,
      link: `/events/${e.shareSlug}`,
      idempotencyKey: `offer-notify:${e.id}:${m.id}:${offerId}`,
    });
    offeredCount++;
  }

  for (const g of guestById.values()) {
    if (g.status !== "waitlisted" || !confirmedHosts.has(g.rsvpId)) continue;
    const host = memberById.get(g.rsvpId);
    if (!host) continue;
    const offerId = `off_${crypto.randomUUID()}`;
    await tx
      .update(guest)
      .set({ status: "offered", offerId })
      .where(and(eq(guest.id, g.id), eq(guest.status, "waitlisted")));
    await notify.notify({
      memberId: host.memberId,
      category: "rsvp_status",
      title: "Spot available for guest",
      body: `A spot opened up for your guest ${g.name} at ${e.title}. Tap to claim it.`,
      link: `/events/${e.shareSlug}`,
      idempotencyKey: `offer-notify:${e.id}:guest:${g.id}:${offerId}`,
    });
    offeredCount++;
  }

  return { offeredCount, withdrawnCount };
}

/** Rejects stale PWA clients on `v2` paid booking mutations while leaving `legacy` untouched. */
export function checkBookingContract(
  c: Context<AppEnv>,
  e: Pick<EventRow, "kind" | "adhocFee" | "bookingPolicy"> | undefined,
): Response | null {
  if (!e) return null;
  const check = requireBookingContractVersion(
    c.req.header(BOOKING_CONTRACT_HEADER),
    resolveEventBookingPolicy(e),
  );
  if (check.ok) return null;
  c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
  return c.json(check.body, check.status);
}

/**
 * Recovers a committed `booking_action` row when an HTTP idempotency claim was left with
 * `responseBody = null` (e.g. Worker terminated between commit and claim release under
 * `SKIP_IDEMPOTENCY_STORE_HEADER`). Leaves `409 idempotency_key_in_progress` intact when no
 * committed action exists yet.
 */
export function withBookingActionRecovery<P>(
  route: string,
  options: {
    parse: (body: unknown) => P | null;
    actionOf: (parsed: P) => BookingActionKind;
    hashPayload?: (raw: unknown, parsed: P) => unknown;
    hydrate: (tx: Tx, responseJson: unknown) => Promise<Record<string, unknown>>;
    cacheClientErrors?: boolean;
  },
): MiddlewareHandler<AppEnv> {
  const guard = idempotent(route, { cacheClientErrors: options.cacheClientErrors ?? false });
  return async (c, next) => {
    const response = await guard(c, next);
    if (!response || response.status !== 409) return response;
    const conflict = await response.clone().json<{ error?: string }>();
    if (conflict.error !== "idempotency_key_in_progress") return response;

    const eventId = c.req.param("id");
    if (!eventId) return response;
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = options.parse(raw);
    if (!parsed) return response;
    const payload = options.hashPayload ? options.hashPayload(raw, parsed) : parsed;
    const key = await buildBookingActionKey(c, eventId, options.actionOf(parsed), payload);
    if (!key) return response;
    const found = await c.var.db.transaction(async (tx) => {
      const hit = await findBookingAction(tx, key);
      if (hit === "miss" || hit.kind === "mismatch") return null;
      return {
        statusCode: hit.statusCode,
        body: await options.hydrate(tx, hit.responseJson),
      };
    });
    if (!found) return response;
    c.header("Idempotent-Replayed", "true");
    return c.json(found.body, found.statusCode as 200);
  };
}

/** Builds a durable `booking_action` lookup key from the exact raw `Idempotency-Key` header. */
export async function buildBookingActionKey(
  c: Context<AppEnv>,
  eventId: string,
  action: BookingActionKind,
  payload: unknown,
): Promise<BookingActionKey | undefined> {
  const idempotencyKey = c.req.header("Idempotency-Key");
  if (!idempotencyKey || idempotencyKey.trim().length === 0) return undefined;
  return {
    idempotencyKey,
    actorId: requireActor(c).id,
    eventId,
    action,
    requestHash: await hashBookingPayload(c.req.method, c.req.path, payload),
  };
}

/** PII-free snapshot persisted in `booking_action.response_json` (IDs, statuses, offerIds, integer kronor only). */
export function toStoredBookingSnapshot(
  view: RsvpView,
  chargedSek?: number,
): StoredBookingSnapshot {
  return {
    rsvp: {
      id: view.id,
      status: view.status,
      tier: view.tier,
      offerId: view.offerId ?? null,
      firstLateCancelledAt: view.firstLateCancelledAt ?? null,
      guests: view.guests.map((g) => ({
        id: g.id,
        status: g.status,
        offerId: g.offerId ?? null,
      })),
    },
    ...(chargedSek !== undefined ? { chargedSek } : {}),
  };
}

export type ReplayBookingActionResult =
  | null
  | { readonly ok: false; readonly error: "idempotency_key_payload_mismatch" }
  | {
      readonly ok: true;
      readonly replayed: true;
      readonly statusCode: number;
      readonly body: Record<string, unknown>;
    };

/** Looks up a durable `booking_action` record and hydrates live guest names on hit. */
export async function replayBookingAction(
  tx: Tx,
  key: BookingActionKey | undefined,
): Promise<ReplayBookingActionResult> {
  if (!key) return null;
  const found = await findBookingAction(tx, key);
  if (found === "miss") return null;
  if (found.kind === "mismatch") {
    return { ok: false, error: "idempotency_key_payload_mismatch" };
  }
  return {
    ok: true,
    replayed: true,
    statusCode: found.statusCode,
    body: await hydrateBookingActionResponse(tx, found.responseJson),
  };
}

/** Re-hydrates live guest names from `guest` when replaying a PII-free `booking_action` snapshot. */
export async function hydrateStoredRsvpView(
  tx: Tx,
  snapRsvp: StoredBookingSnapshot["rsvp"],
): Promise<RsvpView> {
  const guestIds = snapRsvp.guests.map((g) => g.id);
  const nameById = new Map<string, string>();
  if (guestIds.length > 0) {
    const rows = await tx
      .select({ id: guest.id, name: guest.name })
      .from(guest)
      .where(inArray(guest.id, guestIds));
    for (const row of rows) nameById.set(row.id, row.name);
  }
  return {
    id: snapRsvp.id,
    status: snapRsvp.status,
    tier: snapRsvp.tier,
    ...(snapRsvp.offerId ? { offerId: snapRsvp.offerId } : {}),
    ...(snapRsvp.firstLateCancelledAt
      ? { firstLateCancelledAt: snapRsvp.firstLateCancelledAt }
      : {}),
    guests: snapRsvp.guests.map((g) => ({
      id: g.id,
      name: nameById.get(g.id) ?? "Guest",
      status: g.status,
      ...(g.offerId ? { offerId: g.offerId } : {}),
    })),
  };
}

/** Re-hydrates live guest names from `guest` when replaying a PII-free `booking_action` snapshot. */
export async function hydrateBookingActionResponse(
  tx: Tx,
  responseJson: unknown,
): Promise<Record<string, unknown>> {
  const snap = responseJson as StoredBookingSnapshot;
  const view = await hydrateStoredRsvpView(tx, snap.rsvp);
  return {
    rsvp: view,
    ...(snap.chargedSek !== undefined ? { chargedSek: snap.chargedSek } : {}),
  };
}

export type BookingRouteResult =
  | { ok: true; rsvp: RsvpView; chargedSek?: number }
  | { ok: true; replayed: true; statusCode: number; body: Record<string, unknown> }
  | { ok: false; error: string; max?: number }
  | StaleActionError;

/** Shared HTTP reply mapper for `claimSpot`, `putLateRsvp`, and `lateCancelRsvp`. */
export function replyBookingResult(c: Context<AppEnv>, result: BookingRouteResult): Response {
  if (result.ok && "replayed" in result) {
    c.header("Idempotent-Replayed", "true");
    c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
    return c.json(result.body, result.statusCode as 200);
  }
  if (result.ok) {
    return c.json({
      rsvp: result.rsvp,
      ...(result.chargedSek !== undefined ? { chargedSek: result.chargedSek } : {}),
    });
  }
  if (result.error === "stale_action") {
    const stale = result as StaleActionError;
    return c.json(
      {
        error: "stale_action",
        reason: stale.reason,
        ...(stale.actualFeeSek !== undefined ? { actualFeeSek: stale.actualFeeSek } : {}),
        ...(stale.actualStatus !== undefined ? { actualStatus: stale.actualStatus } : {}),
      },
      409,
    );
  }
  if (result.error === "idempotency_key_payload_mismatch") {
    c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
    return c.json({ error: result.error }, 409);
  }
  if (result.error === "invalid_body") return c.json({ error: "invalid_body" }, 400);
  if (result.error === "guest_limit") return c.json({ error: "guest_limit", max: result.max }, 400);
  if (result.error === "not_eligible") return c.json({ error: result.error }, 403);
  if (result.error === "not_found") return c.json({ error: "not_found" }, 404);
  return c.json({ error: result.error }, 409);
}
