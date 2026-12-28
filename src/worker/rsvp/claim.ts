import { and, asc, eq, inArray } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { event, guest, rsvp } from "../../../db/schema";
import { claimOffer } from "../../domain/allocation";
import type { Clock } from "../core/clock";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import { requireActor, requireGuard } from "../core/permissions";
import type { PrepaidPort } from "../core/ports";
import { canAccessEvent, canMemberAccessEvent } from "../events/audience";
import { isEventInDraftTerm } from "../events/model";
import { createNotifyPort } from "../notifications/notify";
import type { AppEnv } from "../types";
import { closeDueEvents } from "./close";
import { recordBookingAction, type BookingActionKey } from "./contracts";
import { rsvpDeps } from "./deps";
import { toRsvpView, type EventRow, type GuestRow, type RsvpStatus, type RsvpView } from "./model";
import {
  buildBookingActionKey,
  canBookSeat,
  lockBookingEvent,
  checkBookingContract,
  computeSeatFeeSek,
  hydrateBookingActionResponse,
  reconcilePaidOffers,
  replayBookingAction,
  replyBookingResult,
  toStoredBookingSnapshot,
  withBookingActionRecovery,
  type StaleActionError,
} from "./offers";
import { resolveEventBookingPolicy } from "./policy";
import {
  afterSeatsFilled,
  chargeConfirmedCandidate,
  eventSeatFeeSek,
  isUnsettledTotalEvent,
} from "./refill";
import { loadRoster } from "./roster";

const CLAIM_PATH = "/events/:id/claim";
const isActive = (status: RsvpStatus) =>
  status !== "cancelled" && status !== "late_cancelled" && status !== "declined";

const actorId = (c: Context<AppEnv>) => requireActor(c).id;

function parseClaimBody(body: unknown): {
  guestId?: string;
  offerId?: string;
  expectedFeeSek?: number;
} | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  const allowed = new Set(["guestId", "offerId", "expectedFeeSek"]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  const out: { guestId?: string; offerId?: string; expectedFeeSek?: number } = {};
  if (obj.guestId !== undefined) {
    if (typeof obj.guestId !== "string" || obj.guestId.trim() === "") return null;
    out.guestId = obj.guestId.trim();
  }
  if (obj.offerId !== undefined) {
    if (typeof obj.offerId !== "string" || obj.offerId.trim() === "") return null;
    out.offerId = obj.offerId.trim();
  }
  if (obj.expectedFeeSek !== undefined) {
    if (
      typeof obj.expectedFeeSek !== "number" ||
      !Number.isSafeInteger(obj.expectedFeeSek) ||
      obj.expectedFeeSek < 0
    ) {
      return null;
    }
    out.expectedFeeSek = obj.expectedFeeSek;
  }
  return out;
}

const toView = toRsvpView;

async function guestsOf(tx: Tx, rsvpId: string): Promise<GuestRow[]> {
  return tx
    .select()
    .from(guest)
    .where(eq(guest.rsvpId, rsvpId))
    .orderBy(asc(guest.requestedAt), asc(guest.id));
}

async function clearRemainingOffersIfFull(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  rsvpIds: readonly string[],
): Promise<void> {
  // Capture who is about to lose their offer BEFORE the update, so they can be
  // told (F-I1-006): a losing claim race previously demoted them to waitlisted
  // with no signal at all — they found out on their next app open.
  const losingMembers = await tx
    .select({ id: rsvp.id, memberId: rsvp.memberId })
    .from(rsvp)
    .where(and(eq(rsvp.eventId, e.id), eq(rsvp.status, "offered")));
  const losingGuests =
    rsvpIds.length > 0
      ? await tx
          .select({ id: guest.id, name: guest.name, memberId: rsvp.memberId })
          .from(guest)
          .innerJoin(rsvp, eq(guest.rsvpId, rsvp.id))
          .where(and(inArray(guest.rsvpId, [...rsvpIds]), eq(guest.status, "offered")))
      : [];

  await tx
    .update(rsvp)
    .set({ status: "waitlisted" })
    .where(and(eq(rsvp.eventId, e.id), eq(rsvp.status, "offered")));

  if (rsvpIds.length > 0) {
    await tx
      .update(guest)
      .set({ status: "waitlisted" })
      .where(and(inArray(guest.rsvpId, [...rsvpIds]), eq(guest.status, "offered")));
  }

  const notify = createNotifyPort({ db: tx, clock });
  const atMs = String(clock.now().getTime());
  for (const m of losingMembers) {
    await notify.notify({
      memberId: m.memberId,
      category: "rsvp_status",
      title: "Spot no longer available",
      body: `The open spot for ${e.title} was claimed by someone else; you are back on the waitlist.`,
      link: `/events/${e.shareSlug}`,
      idempotencyKey: `offer-withdrawn:${e.id}:${m.id}:${atMs}`,
    });
  }
  for (const g of losingGuests) {
    await notify.notify({
      memberId: g.memberId,
      category: "rsvp_status",
      title: "Guest spot no longer available",
      body: `The open spot for your guest ${g.name} at ${e.title} was claimed by someone else; they are back on the waitlist.`,
      link: `/events/${e.shareSlug}`,
      idempotencyKey: `offer-withdrawn:${e.id}:guest:${g.id}:${atMs}`,
    });
  }
}

export type ClaimError =
  | "not_found"
  | "not_eligible"
  | "invalid_body"
  | "event_ended"
  | "rsvp_not_closed"
  | "event_not_settled"
  | "not_offered"
  | "no_seat"
  | "host_not_confirmed"
  | "idempotency_key_payload_mismatch";

export type ClaimSpotResult =
  | { ok: true; rsvp: RsvpView; chargedSek?: number }
  | { ok: true; replayed: true; statusCode: number; body: Record<string, unknown> }
  | { ok: false; error: ClaimError }
  | StaleActionError;

/**
 * Claims an offered spot for a waitlisted member or guest (PLAN A6).
 * Serialized on the event row (`FOR UPDATE`) so concurrent claims have exactly one winner.
 */
export async function claimSpot(
  db: Db,
  clock: Clock,
  input: {
    eventId: string;
    memberId: string;
    guestId?: string;
    offerId?: string;
    expectedFeeSek?: number;
    bookingAction?: BookingActionKey;
    prepaid?: PrepaidPort;
  },
): Promise<ClaimSpotResult> {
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
    if (isV2 && (input.offerId === undefined || input.expectedFeeSek === undefined)) {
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

    const [row] = await tx
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, input.memberId)));
    if (!row) {
      return isV2
        ? ({ ok: false, error: "stale_action", reason: "offer_invalid" } as const)
        : ({ ok: false, error: "not_offered" } as const);
    }

    const { roster, rsvpIds } = await loadRoster(tx, e);

    if (input.guestId) {
      const currentGuests = await guestsOf(tx, row.id);
      const target = currentGuests.find((g) => g.id === input.guestId && isActive(g.status));
      if (!target) return { ok: false, error: "not_found" } as const;
      if (isV2) {
        if (
          target.status !== "offered" ||
          !target.offerId ||
          (input.offerId !== undefined && input.offerId !== target.offerId)
        ) {
          return { ok: false, error: "stale_action", reason: "offer_invalid" } as const;
        }
      } else if (target.status !== "offered") {
        return { ok: false, error: "not_offered" } as const;
      }

      const decision = claimOffer({ roster, candidateId: target.id });
      if (decision.status === "rejected") {
        return { ok: false, error: decision.reason } as const;
      }

      if (isV2 && input.expectedFeeSek !== undefined) {
        const liveFee = await computeSeatFeeSek(tx, e, row.memberId, target.id, input.prepaid);
        if (liveFee.feeSek !== input.expectedFeeSek) {
          return {
            ok: false,
            error: "stale_action",
            reason: "price_changed",
            actualFeeSek: liveFee.feeSek,
          } as const;
        }
      }

      await tx
        .update(guest)
        .set({ status: "confirmed", offerId: null })
        .where(eq(guest.id, target.id));
      const chargeRes = await chargeConfirmedCandidate(
        tx,
        clock,
        e,
        row.memberId,
        row.tier,
        target.id,
        isV2 && target.offerId
          ? `guest:${target.id}:${target.offerId}`
          : `guest:${target.id}:${String(now.getTime())}`,
        input.prepaid ? { prepaid: input.prepaid } : {},
      );
      const chargedSek = chargeRes.reused || !chargeRes.entryId ? 0 : eventSeatFeeSek(e);

      if (isV2) {
        await reconcilePaidOffers(tx, clock, e);
      } else {
        const newConfirmedCount = decision.roster.confirmed.length;
        await afterSeatsFilled(tx, clock, e, 1);
        if (newConfirmedCount >= e.capacity) {
          await clearRemainingOffersIfFull(tx, clock, e, rsvpIds);
        }
      }

      const updatedGuests = await guestsOf(tx, row.id);
      const view = toView(row, updatedGuests);
      await publishEvent(tx, clock, {
        id: `evo_${crypto.randomUUID()}`,
        type: "rsvp_changed",
        payload: {
          eventId: e.id,
          memberId: row.memberId,
          rsvpId: row.id,
          status: row.status,
          previousStatus: row.status,
          tier: row.tier,
          guests: view.guests.length,
          reason: "promoted",
        },
      });
      if (isV2 && input.bookingAction) {
        await recordBookingAction(tx, clock, {
          ...input.bookingAction,
          statusCode: 200,
          responseJson: toStoredBookingSnapshot(view, chargedSek),
        });
      }
      return isV2
        ? ({ ok: true, rsvp: view, chargedSek } as const)
        : ({ ok: true, rsvp: view } as const);
    }

    if (isV2) {
      if (
        row.status !== "offered" ||
        !row.offerId ||
        (input.offerId !== undefined && input.offerId !== row.offerId)
      ) {
        return { ok: false, error: "stale_action", reason: "offer_invalid" } as const;
      }
    } else if (row.status !== "offered") {
      return { ok: false, error: "not_offered" } as const;
    }

    const decision = claimOffer({ roster, candidateId: row.id });
    if (decision.status === "rejected") {
      return { ok: false, error: decision.reason } as const;
    }

    if (isV2 && input.expectedFeeSek !== undefined) {
      const liveFee = await computeSeatFeeSek(tx, e, row.memberId, null, input.prepaid);
      if (liveFee.feeSek !== input.expectedFeeSek) {
        return {
          ok: false,
          error: "stale_action",
          reason: "price_changed",
          actualFeeSek: liveFee.feeSek,
        } as const;
      }
    }

    const [updated] = await tx
      .update(rsvp)
      .set({ status: "confirmed", confirmedAt: now, offerId: null })
      .where(eq(rsvp.id, row.id))
      .returning();
    if (!updated) throw new Error("claimSpot: update returned no row");

    const chargeRes = await chargeConfirmedCandidate(
      tx,
      clock,
      e,
      row.memberId,
      row.tier,
      null,
      isV2 && row.offerId ? `${row.id}:${row.offerId}` : `${row.id}:${String(now.getTime())}`,
      input.prepaid ? { prepaid: input.prepaid } : {},
    );
    const chargedSek = chargeRes.reused || !chargeRes.entryId ? 0 : eventSeatFeeSek(e);

    if (isV2) {
      await reconcilePaidOffers(tx, clock, e);
    } else {
      const newConfirmedCount = decision.roster.confirmed.length;
      await afterSeatsFilled(tx, clock, e, 1);
      if (newConfirmedCount >= e.capacity) {
        await clearRemainingOffersIfFull(tx, clock, e, rsvpIds);
      }
    }

    const view = toView(updated, await guestsOf(tx, updated.id));
    await publishEvent(tx, clock, {
      id: `evo_${crypto.randomUUID()}`,
      type: "rsvp_changed",
      payload: {
        eventId: e.id,
        memberId: updated.memberId,
        rsvpId: updated.id,
        status: updated.status,
        previousStatus: "offered",
        tier: updated.tier,
        guests: view.guests.length,
        reason: "promoted",
      },
    });
    if (isV2 && input.bookingAction) {
      await recordBookingAction(tx, clock, {
        ...input.bookingAction,
        statusCode: 200,
        responseJson: toStoredBookingSnapshot(view, chargedSek),
      });
    }

    return isV2
      ? ({ ok: true, rsvp: view, chargedSek } as const)
      : ({ ok: true, rsvp: view } as const);
  });
}

export default new Hono<AppEnv>().use(CLAIM_PATH, contextMiddleware()).post(
  CLAIM_PATH,
  requireGuard("member"),
  withBookingActionRecovery(`POST /api/v1${CLAIM_PATH}`, {
    parse: parseClaimBody,
    actionOf: () => "claim",
    hashPayload: (raw) => raw,
    hydrate: hydrateBookingActionResponse,
    cacheClientErrors: true,
  }),
  async (c) => {
    const rawBody: unknown = await c.req.json().catch(() => ({}));
    const parsed = parseClaimBody(rawBody);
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
    const bookingAction = await buildBookingActionKey(c, eventId, "claim", rawBody);

    const result = await claimSpot(c.var.db, c.var.clock, {
      eventId,
      memberId: actorId(c),
      prepaid: rsvpDeps().prepaid(c.var.db),
      ...(parsed.guestId ? { guestId: parsed.guestId } : {}),
      ...(parsed.offerId !== undefined ? { offerId: parsed.offerId } : {}),
      ...(parsed.expectedFeeSek !== undefined ? { expectedFeeSek: parsed.expectedFeeSek } : {}),
      ...(bookingAction ? { bookingAction } : {}),
    });

    return replyBookingResult(c, result);
  },
);
