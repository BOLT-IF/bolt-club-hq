import { and, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { clubSettings, event, guest, rsvp } from "../../../db/schema";
import { fillFromWaitlist, promote, type Candidate, type Roster } from "../../domain/allocation";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import { SKIP_IDEMPOTENCY_STORE_HEADER } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import type { CurrentMember } from "../core/ports";
import { isEventInDraftTerm } from "../events/model";
import { canManageEventInTx, isReadOnly } from "../events/rules";
import { createNotifyPort } from "../notifications/notify";
import type { AppEnv } from "../types";
import { closeDueEvents } from "./close";
import { findBookingAction, recordBookingAction, type BookingActionKey } from "./contracts";
import { reverseMemberEventCharges } from "./eventchange";
import type { EventRow, GuestRow, RsvpRow } from "./model";
import {
  buildBookingActionKey,
  checkBookingContract,
  lockBookingEvent,
  reconcilePaidOffers,
} from "./offers";
import {
  computeCapacityPreview,
  expectedCapacityMatches,
  isActiveStatus,
  parseCapacityExpected,
  sortConfirmedForBump,
  withBookingActionRecovery,
  type CapacityExpected,
  type CapacityPreview,
} from "./organizer-preview";
import { resolveEventBookingPolicy } from "./policy";
import { afterSeatsFilled, chargeConfirmedCandidate } from "./refill";
import { loadRoster } from "./roster";

const CAPACITY_PATH = "/events/:id/capacity";
const CAPACITY_PREVIEW_PATH = "/events/:id/capacity/preview";
const DEFAULT_CUTOFF_MIN = 180;

const actorOf = requireActor;

function parseCapacityBody(
  body: unknown,
  allowExpected: boolean,
): { capacity: number; override: boolean; expected?: CapacityExpected } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  const allowed = allowExpected
    ? new Set(["capacity", "override", "expected"])
    : new Set(["capacity"]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  const { capacity, override } = obj;
  if (typeof capacity !== "number" || !Number.isSafeInteger(capacity) || capacity < 1) return null;
  if (override !== undefined && typeof override !== "boolean") return null;
  const out: { capacity: number; override: boolean; expected?: CapacityExpected } = {
    capacity,
    override: override ?? false,
  };
  if (allowExpected && obj.expected !== undefined) {
    const exp = parseCapacityExpected(obj.expected);
    if (!exp) return null;
    out.expected = exp;
  }
  return out;
}

async function getCutoffMinutes(tx: Tx): Promise<number> {
  const [settings] = await tx
    .select({ cutoff: clubSettings.autoPromoteCutoffMin })
    .from(clubSettings)
    .where(eq(clubSettings.id, 1));
  return settings?.cutoff ?? DEFAULT_CUTOFF_MIN;
}

async function applyPromoted(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  promoted: readonly Candidate[],
  memberById: Map<string, RsvpRow>,
  guestById: Map<string, GuestRow>,
  allGuests: readonly GuestRow[],
  chargeOnConfirm: boolean,
): Promise<number> {
  const now = clock.now();
  const notify = createNotifyPort({ db: tx, clock });
  let count = 0;

  for (const p of promoted) {
    if (p.kind === "member") {
      const row = memberById.get(p.id);
      if (!row) continue;
      const [updated] = await tx
        .update(rsvp)
        .set({ status: "confirmed", confirmedAt: now })
        .where(eq(rsvp.id, row.id))
        .returning();
      if (!updated) continue;

      if (chargeOnConfirm) {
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
      }

      const activeGuests = allGuests.filter(
        (g) => g.rsvpId === row.id && isActiveStatus(g.status),
      ).length;
      await publishEvent(tx, clock, {
        id: `evo_${crypto.randomUUID()}`,
        type: "rsvp_changed",
        payload: {
          eventId: e.id,
          memberId: row.memberId,
          rsvpId: row.id,
          status: updated.status,
          previousStatus: row.status,
          tier: row.tier,
          guests: activeGuests,
          reason: "promoted",
        },
      });
      await notify.notify({
        memberId: row.memberId,
        category: "rsvp_status",
        title: "You're in",
        body: `A spot opened up for ${e.title} and you've been confirmed.`,
        link: `/events/${e.shareSlug}`,
        idempotencyKey: `promote-notify:${e.id}:${row.id}:${String(now.getTime())}`,
      });
      count++;
    } else {
      const g = guestById.get(p.id);
      if (!g || g.rsvpId === null) continue;
      const host = memberById.get(g.rsvpId);
      if (!host) continue;
      await tx.update(guest).set({ status: "confirmed" }).where(eq(guest.id, g.id));
      if (chargeOnConfirm) {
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
      }
      await notify.notify({
        memberId: g.hostMemberId,
        category: "rsvp_status",
        title: "Guest confirmed",
        body: `Your guest ${g.name} for ${e.title} has been confirmed from the waitlist.`,
        link: `/events/${e.shareSlug}`,
        idempotencyKey: `promote-notify:${e.id}:guest:${g.id}:${String(now.getTime())}`,
      });
      count++;
    }
  }

  return count;
}

export type CapacityResult =
  | {
      ok: true;
      isV2?: boolean;
      capacity: number;
      waitlistedCount: number;
      promotedCount: number;
      offeredCount: number;
      reversedSek?: number;
      retainedSek?: number;
      withdrawnOfferCount?: number;
    }
  | { ok: true; replayed: true; statusCode: number; body: Record<string, unknown> }
  | {
      ok: false;
      error:
        | "not_found"
        | "forbidden"
        | "admin_required"
        | "event_read_only"
        | "invalid_body"
        | "idempotency_key_payload_mismatch";
    }
  | { ok: false; error: "capacity_below_confirmed"; confirmedCount: number; capacity: number }
  | {
      ok: false;
      error: "independent_guest_blocks_reduction";
      independentGuestCount: number;
    }
  | {
      ok: false;
      error: "stale_action";
      reason: "consequence_changed";
      preview: CapacityPreview;
    };

export async function previewEventCapacityChange(
  db: Db,
  clock: Clock,
  input: { eventId: string; actor: CurrentMember; capacity: number },
): Promise<
  | { ok: true; preview: CapacityPreview }
  | { ok: false; error: "not_found" | "forbidden" | "event_read_only" }
> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });
  return db.transaction(async (tx) => {
    const e = await lockBookingEvent(tx, input.eventId);
    if (!e) return { ok: false, error: "not_found" } as const;
    if (!(await canManageEventInTx(tx, input.actor, e))) {
      return { ok: false, error: "forbidden" } as const;
    }
    const now = clock.now();
    if (isReadOnly(e, now)) return { ok: false, error: "event_read_only" } as const;
    return {
      ok: true,
      preview: await computeCapacityPreview(tx, clock, e, input.actor, input.capacity, now),
    } as const;
  });
}

/**
 * Changes an event's capacity (PLAN §6.6).
 * - On `v2`, requires matching `expected` consequences and records a PII-free `booking_action`.
 * - Lowering below confirmed count is blocked (409) without an admin override.
 * - Raising capacity promotes from the waitlist (auto-promote + refill on legacy; offer on v2).
 */
export async function changeEventCapacity(
  db: Db,
  clock: Clock,
  input: {
    eventId: string;
    actor: CurrentMember;
    capacity: number;
    override: boolean;
    expected?: CapacityExpected;
    bookingAction?: BookingActionKey;
  },
): Promise<CapacityResult> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });

  return db.transaction(async (tx) => {
    const e = await lockBookingEvent(tx, input.eventId);
    if (!e) return { ok: false, error: "not_found" } as const;
    if (!(await canManageEventInTx(tx, input.actor, e))) {
      return { ok: false, error: "forbidden" } as const;
    }

    const isV2 = resolveEventBookingPolicy(e) === "v2";
    // Check durable replay before read-only check so lost responses recover after endsAt.
    if (isV2 && input.bookingAction) {
      const found = await findBookingAction(tx, input.bookingAction);
      if (found !== "miss") {
        if (found.kind === "mismatch") {
          return { ok: false, error: "idempotency_key_payload_mismatch" } as const;
        }
        return {
          ok: true,
          replayed: true,
          statusCode: found.statusCode,
          body: found.responseJson as Record<string, unknown>,
        } as const;
      }
    }
    const now = clock.now();
    if (isReadOnly(e, now)) return { ok: false, error: "event_read_only" } as const;

    let v2Preview: CapacityPreview | null = null;
    if (isV2) {
      if (!input.expected) return { ok: false, error: "invalid_body" } as const;
      v2Preview = await computeCapacityPreview(tx, clock, e, input.actor, input.capacity, now, {
        lockPayers: input.override && input.actor.role === "admin",
      });
      if (v2Preview.blockedByIndependentGuests) {
        return {
          ok: false,
          error: "independent_guest_blocks_reduction",
          independentGuestCount: v2Preview.independentGuestCount,
        } as const;
      }
      if (input.capacity < v2Preview.confirmedCount) {
        if (!input.override) {
          return {
            ok: false,
            error: "capacity_below_confirmed",
            confirmedCount: v2Preview.confirmedCount,
            capacity: input.capacity,
          } as const;
        }
        if (input.actor.role !== "admin") {
          return { ok: false, error: "admin_required" } as const;
        }
      }
      if (!expectedCapacityMatches(input.expected, v2Preview.expected)) {
        return {
          ok: false,
          error: "stale_action",
          reason: "consequence_changed",
          preview: v2Preview,
        } as const;
      }
    }

    if (input.capacity === e.capacity) {
      const body = {
        capacity: e.capacity,
        waitlistedCount: 0,
        promotedCount: 0,
        offeredCount: 0,
        ...(isV2 ? { reversedSek: 0, retainedSek: 0, withdrawnOfferCount: 0 } : {}),
      };
      if (isV2 && input.bookingAction) {
        await recordBookingAction(tx, clock, {
          ...input.bookingAction,
          statusCode: 200,
          responseJson: body,
        });
      }
      return { ok: true, ...(isV2 ? { isV2: true } : {}), ...body } as const;
    }

    const { roster, memberById, guestById, guests } = await loadRoster(tx, e);

    // Lowering capacity
    if (input.capacity < e.capacity) {
      const confirmedCount = roster.confirmed.length;
      const independentConfirmedCount = roster.confirmed.filter(
        (c) => c.kind === "guest" && c.hostId === null,
      ).length;
      if (input.capacity < independentConfirmedCount) {
        return {
          ok: false,
          error: "independent_guest_blocks_reduction",
          independentGuestCount: independentConfirmedCount,
        } as const;
      }
      let waitlistedCount = 0;
      const bumpedSeatIds: string[] = [];

      if (input.capacity < confirmedCount) {
        if (!input.override) {
          return {
            ok: false,
            error: "capacity_below_confirmed",
            confirmedCount,
            capacity: input.capacity,
          } as const;
        }
        if (input.actor.role !== "admin") {
          return { ok: false, error: "admin_required" } as const;
        }

        const toBump = sortConfirmedForBump(roster.confirmed);

        const excess = confirmedCount - input.capacity;
        const notify = createNotifyPort({ db: tx, clock });

        // Use the same per-payer scope as the preview, so reversing a member and their
        // guests walks the charges in the same FIFO order on both paths.
        if (v2Preview) {
          const scopes = new Map<string, { includeMember: boolean; guestIds: string[] }>();
          for (const seat of v2Preview.bumpedSeats) {
            const scope = scopes.get(seat.memberId) ?? { includeMember: false, guestIds: [] };
            if (seat.kind === "member") scope.includeMember = true;
            else scope.guestIds.push(seat.seatId);
            scopes.set(seat.memberId, scope);
          }
          for (const [memberId, seatScope] of scopes) {
            await reverseMemberEventCharges(tx, clock, {
              eventId: e.id,
              memberId,
              seatScope,
              actorId: input.actor.id,
              keyPrefix: "capacity",
            });
          }
        }

        for (let i = 0; i < excess; i++) {
          const target = toBump[i];
          if (!target) break;

          if (target.kind === "member") {
            const row = memberById.get(target.id);
            if (!row) continue;

            if (!v2Preview) {
              await reverseMemberEventCharges(tx, clock, {
                eventId: e.id,
                memberId: row.memberId,
                seatScope: { includeMember: true },
                actorId: input.actor.id,
                keyPrefix: "capacity",
              });
            }

            const [updated] = await tx
              .update(rsvp)
              .set({
                status: "waitlisted",
                confirmedAt: null,
                offerId: null,
                activeChargeEntryId: null,
                activeChargeReused: false,
              })
              .where(eq(rsvp.id, row.id))
              .returning();
            if (!updated) continue;

            const activeGuests = guests.filter(
              (g) => g.rsvpId === row.id && isActiveStatus(g.status),
            ).length;
            await publishEvent(tx, clock, {
              id: `evo_${crypto.randomUUID()}`,
              type: "rsvp_changed",
              payload: {
                eventId: e.id,
                memberId: row.memberId,
                rsvpId: row.id,
                status: "waitlisted",
                previousStatus: "confirmed",
                tier: row.tier,
                guests: activeGuests,
                reason: "rsvp",
              },
            });
            await notify.notify({
              memberId: row.memberId,
              category: "rsvp_status",
              title: "Moved to waitlist",
              body: `Capacity for ${e.title} was reduced, so you have been moved to the waitlist.`,
              link: `/events/${e.shareSlug}`,
              idempotencyKey: `capacity-waitlist:${e.id}:${row.id}:${String(now.getTime())}`,
            });
            bumpedSeatIds.push(row.id);
            waitlistedCount++;
          } else {
            const g = guestById.get(target.id);
            if (!g || g.rsvpId === null) continue;

            if (!v2Preview) {
              await reverseMemberEventCharges(tx, clock, {
                eventId: e.id,
                memberId: g.hostMemberId,
                guestId: g.id,
                actorId: input.actor.id,
                keyPrefix: "capacity",
              });
            }
            await tx
              .update(guest)
              .set({ status: "waitlisted", offerId: null, activeChargeEntryId: null })
              .where(eq(guest.id, g.id));

            await notify.notify({
              memberId: g.hostMemberId,
              category: "rsvp_status",
              title: "Guest moved to waitlist",
              body: `Capacity for ${e.title} was reduced, so your guest ${g.name} has been moved to the waitlist.`,
              link: `/events/${e.shareSlug}`,
              idempotencyKey: `capacity-waitlist:${e.id}:guest:${g.id}:${String(now.getTime())}`,
            });
            bumpedSeatIds.push(g.id);
            waitlistedCount++;
          }
        }
      }

      const [updatedEvent] = await tx
        .update(event)
        .set({ capacity: input.capacity })
        .where(eq(event.id, e.id))
        .returning();
      if (!updatedEvent) throw new Error("changeEventCapacity: update returned no row");

      let withdrawnOfferCount = 0;
      if (isV2) {
        if (updatedEvent.status === "closed") {
          const reconciled = await reconcilePaidOffers(tx, clock, updatedEvent, {
            reason: "capacity_reduced",
          });
          withdrawnOfferCount = reconciled.withdrawnCount;
        }
      } else if (confirmedCount >= input.capacity) {
        await tx
          .update(rsvp)
          .set({ status: "waitlisted" })
          .where(and(eq(rsvp.eventId, e.id), eq(rsvp.status, "offered")));
        await tx
          .update(guest)
          .set({ status: "waitlisted" })
          .where(and(eq(guest.eventId, e.id), eq(guest.status, "offered")));
      }

      await audit(
        tx,
        clock,
        {
          actorId: input.actor.id,
          action: "event.capacity",
          entity: "event",
          entityId: e.id,
          before: { capacity: e.capacity },
          after: isV2
            ? {
                capacity: input.capacity,
                capacityBefore: e.capacity,
                capacityAfter: input.capacity,
                ...(input.override ? { override: true } : {}),
                bumpedSeatIds,
                reversedSek: v2Preview?.reversedSek ?? 0,
                retainedSek: v2Preview?.retainedSek ?? 0,
                reviewNeededCount: v2Preview?.reviewNeededCount ?? 0,
                withdrawnOfferCount,
              }
            : { capacity: input.capacity, ...(input.override ? { override: true } : {}) },
        },
        `aud_${crypto.randomUUID()}`,
      );

      const resBody = {
        capacity: input.capacity,
        waitlistedCount,
        promotedCount: 0,
        offeredCount: 0,
        ...(isV2
          ? {
              reversedSek: v2Preview?.reversedSek ?? 0,
              retainedSek: v2Preview?.retainedSek ?? 0,
              withdrawnOfferCount,
            }
          : {}),
      };
      if (isV2 && input.bookingAction) {
        await recordBookingAction(tx, clock, {
          ...input.bookingAction,
          statusCode: 200,
          responseJson: resBody,
        });
      }
      return { ok: true, ...(isV2 ? { isV2: true } : {}), ...resBody } as const;
    }

    // Raising capacity
    const [updatedEvent] = await tx
      .update(event)
      .set({ capacity: input.capacity })
      .where(eq(event.id, e.id))
      .returning();
    if (!updatedEvent) throw new Error("changeEventCapacity: update returned no row");

    const updatedRoster: Roster = { ...roster, capacity: input.capacity };
    let promotedCount = 0;
    let offeredCount = 0;

    if (e.status === "closed") {
      if (isV2) {
        const reconciled = await reconcilePaidOffers(tx, clock, updatedEvent, {
          reason: "vacancy",
        });
        offeredCount = reconciled.offeredCount;
      } else {
        const cutoffMinutes = await getCutoffMinutes(tx);
        const promo = promote({
          mode: e.allocationMode,
          roster: updatedRoster,
          now: now.getTime(),
          startsAt: e.startsAt.getTime(),
          cutoffMinutes,
        });

        if (promo.phase === "auto") {
          promotedCount = await applyPromoted(
            tx,
            clock,
            updatedEvent,
            promo.promoted,
            memberById,
            guestById,
            guests,
            true,
          );
          await afterSeatsFilled(tx, clock, updatedEvent, promotedCount, {
            fromCapacityRaise: true,
          });
        } else {
          const notify = createNotifyPort({ db: tx, clock });
          for (const candidate of promo.offeredTo) {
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
              offeredCount++;
            } else {
              const g = guestById.get(candidate.id);
              if (!g || g.rsvpId === null || g.status === "offered") continue;
              await tx.update(guest).set({ status: "offered" }).where(eq(guest.id, g.id));
              await notify.notify({
                memberId: g.hostMemberId,
                category: "rsvp_status",
                title: "Spot available for guest",
                body: `A spot opened up for your guest ${g.name} at ${e.title}. Tap to claim it.`,
                link: `/events/${e.shareSlug}`,
                idempotencyKey: `offer-notify:${e.id}:guest:${g.id}:${String(now.getTime())}`,
              });
              offeredCount++;
            }
          }
        }
      }
    } else if (e.status === "scheduled" && e.allocationMode === "instant") {
      const filled = fillFromWaitlist("instant", updatedRoster);
      promotedCount = await applyPromoted(
        tx,
        clock,
        updatedEvent,
        filled.promoted,
        memberById,
        guestById,
        guests,
        false,
      );
    }

    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: "event.capacity",
        entity: "event",
        entityId: e.id,
        before: { capacity: e.capacity },
        after: isV2
          ? {
              capacity: input.capacity,
              capacityBefore: e.capacity,
              capacityAfter: input.capacity,
              offeredCount,
              reversedSek: 0,
              retainedSek: 0,
              withdrawnOfferCount: 0,
            }
          : { capacity: input.capacity },
      },
      `aud_${crypto.randomUUID()}`,
    );

    const resBody = {
      capacity: input.capacity,
      waitlistedCount: 0,
      promotedCount,
      offeredCount,
      ...(isV2 ? { reversedSek: 0, retainedSek: 0, withdrawnOfferCount: 0 } : {}),
    };
    if (isV2 && input.bookingAction) {
      await recordBookingAction(tx, clock, {
        ...input.bookingAction,
        statusCode: 200,
        responseJson: resBody,
      });
    }
    return { ok: true, ...(isV2 ? { isV2: true } : {}), ...resBody } as const;
  });
}

async function contractCheck(c: Context<AppEnv>, eventId: string): Promise<Response | null> {
  const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
  if (!e || (await isEventInDraftTerm(c.var.db, e))) {
    return c.json({ error: "not_found" }, 404);
  }
  if (!(await canManageEventInTx(c.var.db, actorOf(c), e))) {
    return c.json({ error: "forbidden" }, 403);
  }
  return checkBookingContract(c, e);
}

export default new Hono<AppEnv>()
  .use(CAPACITY_PATH, contextMiddleware())
  .use(CAPACITY_PREVIEW_PATH, contextMiddleware())
  .post(CAPACITY_PREVIEW_PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    const err = await contractCheck(c, eventId);
    if (err) return err;
    const parsed = parseCapacityBody(await c.req.json().catch(() => null), false);
    if (!parsed) return c.json({ error: "invalid_body" }, 400);
    const result = await previewEventCapacityChange(c.var.db, c.var.clock, {
      eventId,
      actor: actorOf(c),
      capacity: parsed.capacity,
    });
    if (result.ok) return c.json({ preview: result.preview });
    if (result.error === "not_found") return c.json({ error: "not_found" }, 404);
    if (result.error === "forbidden") return c.json({ error: "forbidden" }, 403);
    return c.json({ error: result.error }, 409);
  })
  .patch(
    CAPACITY_PATH,
    requireGuard("member"),
    withBookingActionRecovery(`PATCH /api/v1${CAPACITY_PATH}`, {
      parse: (body) => parseCapacityBody(body, true),
      actionOf: () => "capacity_change",
      hydrate: (_tx, responseJson) => Promise.resolve(responseJson as Record<string, unknown>),
    }),
    async (c) => {
      const eventId = c.req.param("id");
      const err = await contractCheck(c, eventId);
      if (err) return err;
      const parsed = parseCapacityBody(await c.req.json().catch(() => null), true);
      if (!parsed) return c.json({ error: "invalid_body" }, 400);
      const bookingAction = await buildBookingActionKey(c, eventId, "capacity_change", parsed);

      const result = await changeEventCapacity(c.var.db, c.var.clock, {
        eventId,
        actor: actorOf(c),
        capacity: parsed.capacity,
        override: parsed.override,
        ...(parsed.expected !== undefined ? { expected: parsed.expected } : {}),
        ...(bookingAction ? { bookingAction } : {}),
      });

      if (result.ok && "replayed" in result) {
        c.header("Idempotent-Replayed", "true");
        c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
        return c.json(result.body, result.statusCode as 200);
      }
      if (result.ok) {
        if (result.isV2) c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
        return c.json({
          capacity: result.capacity,
          waitlistedCount: result.waitlistedCount,
          promotedCount: result.promotedCount,
          offeredCount: result.offeredCount,
          ...(result.reversedSek !== undefined ? { reversedSek: result.reversedSek } : {}),
          ...(result.retainedSek !== undefined ? { retainedSek: result.retainedSek } : {}),
          ...(result.withdrawnOfferCount !== undefined
            ? { withdrawnOfferCount: result.withdrawnOfferCount }
            : {}),
        });
      }
      if (result.error === "stale_action") {
        return c.json(
          { error: "stale_action", reason: result.reason, preview: result.preview },
          409,
        );
      }
      if (result.error === "invalid_body") return c.json({ error: "invalid_body" }, 400);
      if (result.error === "not_found") return c.json({ error: "not_found" }, 404);
      if (result.error === "forbidden" || result.error === "admin_required") {
        return c.json({ error: result.error }, 403);
      }
      if (result.error === "capacity_below_confirmed") {
        return c.json(
          {
            error: result.error,
            confirmedCount: result.confirmedCount,
            capacity: result.capacity,
          },
          409,
        );
      }
      if (result.error === "independent_guest_blocks_reduction") {
        return c.json(
          {
            error: result.error,
            independentGuestCount: result.independentGuestCount,
          },
          409,
        );
      }
      return c.json({ error: result.error }, 409);
    },
  );
