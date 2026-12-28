import { and, asc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { event, guest, member, rsvp } from "../../../db/schema";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import { idempotent } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import type { CurrentMember, PrepaidPort } from "../core/ports";
import { canAccessEvent } from "../events/audience";
import { canManageEvent, isReadOnly } from "../events/rules";
import { createNotifyPort } from "../notifications/notify";
import type { AppEnv } from "../types";
import { closeDueEvents } from "./close";
import { rsvpDeps } from "./deps";
import { reverseMemberEventCharges } from "./eventchange";
import {
  cancelLocked,
  fillInstant,
  type EventRow,
  type GuestRow,
  type RsvpRow,
  type RsvpStatus,
  type RsvpView,
} from "./model";
import { reconcilePaidOffers } from "./offers";
import { runPromotionAndRefill } from "./postclose";
import { afterSeatsFilled, chargeConfirmedCandidate, isUnsettledTotalEvent } from "./refill";

const ADD_PATH = "/events/:id/roster/add";
const REMOVE_PATH = "/events/:id/roster/remove";

const isActive = (status: RsvpStatus) =>
  status !== "cancelled" && status !== "late_cancelled" && status !== "declined";

const actorOf = (c: Context<AppEnv>): CurrentMember => requireActor(c);

function parseMemberBody(body: unknown): { memberId: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "memberId") return null;
  const memberId = (body as { memberId?: unknown }).memberId;
  if (typeof memberId !== "string" || memberId.trim() === "") return null;
  return { memberId: memberId.trim() };
}

function parseRemoveBody(body: unknown): { memberId: string; guestId?: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.some((k) => k !== "memberId" && k !== "guestId")) return null;
  const { memberId, guestId } = body as { memberId?: unknown; guestId?: unknown };
  if (typeof memberId !== "string" || memberId.trim() === "") return null;
  if (guestId === undefined) return { memberId: memberId.trim() };
  if (typeof guestId !== "string" || guestId.trim() === "") return null;
  return { memberId: memberId.trim(), guestId: guestId.trim() };
}

function toView(row: RsvpRow, guests: readonly GuestRow[]): RsvpView {
  return {
    id: row.id,
    status: row.status,
    tier: row.tier,
    guests: isActive(row.status)
      ? guests
          .filter((g) => isActive(g.status))
          .map((g) => ({ id: g.id, name: g.name, status: g.status }))
      : [],
  };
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

async function countConfirmedSpots(tx: Tx, eventId: string): Promise<number> {
  const confirmedRsvps = await tx
    .select({ id: rsvp.id })
    .from(rsvp)
    .where(and(eq(rsvp.eventId, eventId), eq(rsvp.status, "confirmed")));
  const confirmedGuests = await tx
    .select({ id: guest.id })
    .from(guest)
    .innerJoin(rsvp, eq(rsvp.id, guest.rsvpId))
    .where(and(eq(rsvp.eventId, eventId), eq(guest.status, "confirmed")));
  return confirmedRsvps.length + confirmedGuests.length;
}

export type OrganizerRosterError =
  | "not_found"
  | "forbidden"
  | "event_read_only"
  | "event_not_settled"
  | "member_not_found"
  | "member_inactive"
  | "not_eligible"
  | "event_full"
  | "no_active_rsvp"
  | "guest_not_found";

export type OrganizerRosterResult =
  { ok: true; rsvp: RsvpView } | { ok: false; error: OrganizerRosterError };

async function lockManageableEvent(
  tx: Tx,
  eventId: string,
  actor: CurrentMember,
  now: Date,
): Promise<{ ok: true; event: EventRow } | { ok: false; error: OrganizerRosterError }> {
  const [e] = await tx.select().from(event).where(eq(event.id, eventId)).for("update");
  if (!e) return { ok: false, error: "not_found" };
  if (!canManageEvent(actor, e)) return { ok: false, error: "forbidden" };
  if (isReadOnly(e, now) || e.status === "cancelled" || e.status === "completed") {
    return { ok: false, error: "event_read_only" };
  }
  return { ok: true, event: e };
}

/**
 * Organizer adds or confirms a member on an event (requires an open spot: confirmedSpots < capacity).
 * Works both before close and after close/cutoff; on closed paid events charges `adhocFee` for
 * non-pass-holders.
 */
export async function organizerAddMember(
  db: Db,
  clock: Clock,
  prepaid: PrepaidPort,
  input: { eventId: string; actor: CurrentMember; memberId: string },
): Promise<OrganizerRosterResult> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });
  const now = clock.now();

  return db.transaction(async (tx) => {
    const locked = await lockManageableEvent(tx, input.eventId, input.actor, now);
    if (!locked.ok) return locked;
    const e = locked.event;
    if (e.status === "closed" && isUnsettledTotalEvent(e)) {
      return { ok: false, error: "event_not_settled" } as const;
    }

    const [target] = await tx.select().from(member).where(eq(member.id, input.memberId));
    if (!target) return { ok: false, error: "member_not_found" } as const;
    if (target.status !== "active") return { ok: false, error: "member_inactive" } as const;

    const targetAsActor: CurrentMember = {
      id: target.id,
      role: target.role,
      status: target.status,
      seriesIds: [],
    };
    if (!(await canAccessEvent(tx, targetAsActor, e))) {
      return { ok: false, error: "not_eligible" } as const;
    }

    const [existing] = await tx
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, target.id)));

    if (existing?.status === "confirmed") {
      return { ok: true, rsvp: toView(existing, await guestsOf(tx, existing.id)) } as const;
    }

    if ((await countConfirmedSpots(tx, e.id)) >= e.capacity) {
      return { ok: false, error: "event_full" } as const;
    }

    const isPrepaid =
      e.kind === "series" &&
      e.seriesId !== null &&
      (await prepaid.isPrepaid({ memberId: target.id, eventId: e.id, tx }));
    const tier = isPrepaid ? 1 : 2;
    const confirmNow = e.status === "closed" || e.allocationMode === "instant" || isPrepaid;
    const nextStatus: RsvpStatus = confirmNow ? "confirmed" : "requested";
    const confirmedAt = confirmNow ? now : null;

    let saved: RsvpRow;
    if (existing) {
      const [updated] = await tx
        .update(rsvp)
        .set({
          status: nextStatus,
          tier,
          requestedAt: isActive(existing.status) ? existing.requestedAt : now,
          confirmedAt,
          offerId: null,
          cancelledAt: null,
          cancelledAtCapacity: null,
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
          eventId: e.id,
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

    if (e.status === "closed" && nextStatus === "confirmed") {
      await chargeConfirmedCandidate(
        tx,
        clock,
        e,
        target.id,
        tier,
        null,
        `org-add:${e.id}:${target.id}:${String(now.getTime())}`,
        { skipIfAlreadyCharged: true, prepaid },
      );
      await afterSeatsFilled(tx, clock, e, 1);
      await reconcilePaidOffers(tx, clock, e);
    }

    const currentGuests = await guestsOf(tx, saved.id);
    const activeGuests = currentGuests.filter((g) => isActive(g.status)).length;
    await emitRsvpChanged(tx, clock, saved, existing?.status ?? null, activeGuests, "rsvp");

    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: "event.roster_add",
        entity: "event",
        entityId: e.id,
        after: { memberId: target.id, status: nextStatus },
      },
      `aud_${crypto.randomUUID()}`,
    );

    if (target.id !== input.actor.id) {
      const notify = createNotifyPort({ db: tx, clock });
      await notify.notify({
        memberId: target.id,
        category: "rsvp_status",
        title: "You've been added",
        body: `An organizer added you to ${e.title}.`,
        link: `/events/${e.shareSlug}`,
        idempotencyKey: `org-add:${e.id}:${target.id}:${String(now.getTime())}`,
      });
    }

    return { ok: true, rsvp: toView(saved, currentGuests) } as const;
  });
}

/**
 * Organizer removes/cancels an active member's RSVP (and active guests), or a single active guest
 * when `guestId` is supplied. On closed events, reverses event ledger charges for the removed
 * member or guest and runs waitlist/refill if before cutoff (or leaves the spot open if past cutoff).
 */
export async function organizerRemoveMember(
  db: Db,
  clock: Clock,
  input: { eventId: string; actor: CurrentMember; memberId: string; guestId?: string },
): Promise<OrganizerRosterResult> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });
  const now = clock.now();

  return db.transaction(async (tx) => {
    const locked = await lockManageableEvent(tx, input.eventId, input.actor, now);
    if (!locked.ok) return locked;
    const e = locked.event;

    const [row] = await tx
      .select()
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, input.memberId)));
    if (!row || !isActive(row.status)) {
      return { ok: false, error: "no_active_rsvp" } as const;
    }

    if (input.guestId !== undefined) {
      const currentGuests = await guestsOf(tx, row.id);
      const target = currentGuests.find((g) => g.id === input.guestId && isActive(g.status));
      if (!target) return { ok: false, error: "guest_not_found" } as const;

      if (e.status === "scheduled") {
        await tx
          .update(guest)
          .set({ status: "cancelled", cancelledAt: now, offerId: null, activeChargeEntryId: null })
          .where(eq(guest.id, target.id));
        if (e.allocationMode === "instant" && target.status === "confirmed") {
          await fillInstant(tx, clock, e, row.id);
        }
      } else {
        await reverseMemberEventCharges(tx, clock, {
          eventId: e.id,
          memberId: input.memberId,
          guestId: target.id,
          actorId: input.actor.id,
          keyPrefix: "org-remove",
        });
        await tx
          .update(guest)
          .set({ status: "cancelled", cancelledAt: now, offerId: null, activeChargeEntryId: null })
          .where(eq(guest.id, target.id));
        if (target.status === "confirmed") {
          await runPromotionAndRefill(tx, clock, e, row.id);
        }
      }

      const updatedGuests = await guestsOf(tx, row.id);
      const after = toView(row, updatedGuests);
      await emitRsvpChanged(tx, clock, row, row.status, after.guests.length, "rsvp");

      await audit(
        tx,
        clock,
        {
          actorId: input.actor.id,
          action: "event.roster_remove_guest",
          entity: "event",
          entityId: e.id,
          before: { memberId: input.memberId, guestId: target.id, status: target.status },
          after: { memberId: input.memberId, guestId: target.id, status: "cancelled" },
        },
        `aud_${crypto.randomUUID()}`,
      );

      if (input.memberId !== input.actor.id) {
        const notify = createNotifyPort({ db: tx, clock });
        await notify.notify({
          memberId: input.memberId,
          category: "rsvp_status",
          title: "Guest removed from event",
          body: `An organizer removed your guest ${target.name} from ${e.title}.`,
          link: `/events/${e.shareSlug}`,
          idempotencyKey: `org-remove-guest:${e.id}:${target.id}:${String(now.getTime())}`,
        });
      }

      return { ok: true, rsvp: after } as const;
    }

    let cancelled: RsvpRow;
    if (e.status === "scheduled") {
      cancelled = await cancelLocked(tx, clock, e, row, "cancel");
    } else {
      const wasConfirmed = row.status === "confirmed";
      const currentGuests = await guestsOf(tx, row.id);
      const confirmedGuestIds = currentGuests
        .filter((g) => isActive(g.status) && g.status === "confirmed")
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
        .where(eq(rsvp.id, row.id))
        .returning();
      if (!updated) throw new Error("organizerRemoveMember: update returned no row");
      cancelled = updated;

      let freedSpot = wasConfirmed;
      for (const g of currentGuests) {
        if (!isActive(g.status)) continue;
        if (g.status === "confirmed") freedSpot = true;
        await tx
          .update(guest)
          .set({ status: "cancelled", cancelledAt: now, offerId: null, activeChargeEntryId: null })
          .where(eq(guest.id, g.id));
      }

      if (freedSpot) {
        await runPromotionAndRefill(tx, clock, e, cancelled.id);
      }

      await emitRsvpChanged(tx, clock, cancelled, row.status, 0, "cancel");
    }

    await audit(
      tx,
      clock,
      {
        actorId: input.actor.id,
        action: "event.roster_remove",
        entity: "event",
        entityId: e.id,
        before: { memberId: input.memberId, status: row.status },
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

    return { ok: true, rsvp: toView(cancelled, []) } as const;
  });
}

function reply(c: Context<AppEnv>, result: OrganizerRosterResult) {
  if (result.ok) return c.json({ rsvp: result.rsvp });
  switch (result.error) {
    case "not_found":
    case "member_not_found":
    case "no_active_rsvp":
    case "guest_not_found":
      return c.json({ error: result.error }, 404);
    case "forbidden":
    case "not_eligible":
      return c.json({ error: result.error }, 403);
    case "event_read_only":
    case "event_not_settled":
    case "member_inactive":
    case "event_full":
      return c.json({ error: result.error }, 409);
  }
}

export default new Hono<AppEnv>()
  .use(ADD_PATH, contextMiddleware())
  .use(REMOVE_PATH, contextMiddleware())
  .post(
    ADD_PATH,
    requireGuard("member"),
    idempotent("POST /api/v1/events/:id/roster/add"),
    async (c) => {
      const parsed = parseMemberBody(await c.req.json().catch(() => null));
      if (!parsed) return c.json({ error: "invalid_body" }, 400);
      const result = await organizerAddMember(c.var.db, c.var.clock, rsvpDeps().prepaid(c.var.db), {
        eventId: c.req.param("id"),
        actor: actorOf(c),
        memberId: parsed.memberId,
      });
      return reply(c, result);
    },
  )
  .post(
    REMOVE_PATH,
    requireGuard("member"),
    idempotent("POST /api/v1/events/:id/roster/remove"),
    async (c) => {
      const parsed = parseRemoveBody(await c.req.json().catch(() => null));
      if (!parsed) return c.json({ error: "invalid_body" }, 400);
      const result = await organizerRemoveMember(c.var.db, c.var.clock, {
        eventId: c.req.param("id"),
        actor: actorOf(c),
        memberId: parsed.memberId,
        ...(parsed.guestId !== undefined ? { guestId: parsed.guestId } : {}),
      });
      return reply(c, result);
    },
  );
