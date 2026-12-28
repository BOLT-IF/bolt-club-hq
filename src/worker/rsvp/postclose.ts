import { and, asc, eq, inArray } from "drizzle-orm";
import { Hono, type Context } from "hono";

import {
  clubSettings,
  event,
  guest,
  member,
  rsvp,
  series,
  seriesCaptain,
} from "../../../db/schema";
import { promote } from "../../domain/allocation";
import type { Clock } from "../core/clock";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { publishEvent } from "../core/events";
import { idempotent } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import type { PrepaidPort } from "../core/ports";
import { canAccessEvent } from "../events/audience";
import { rsvpTier } from "../events/oneoff-rules";
import { createNotifyPort } from "../notifications/notify";
import type { AppEnv } from "../types";
import { closeDueEvents } from "./close";
import { rsvpDeps } from "./deps";
import { isInMaterialChangeWindow, reverseMemberEventCharges } from "./eventchange";
import {
  type EventRow,
  type GuestRow,
  type RsvpRow,
  type RsvpStatus,
  type RsvpView,
  parseGuests,
} from "./model";
import { resolveEventBookingPolicy } from "./policy";
import { afterSeatsFilled, chargeConfirmedCandidate, isUnsettledTotalEvent } from "./refill";
import { ACTIVE_STATUSES, loadRoster } from "./roster";

const LATE_PATH = "/events/:id/rsvp/late";
const CANCEL_PATH = "/events/:id/rsvp/late-cancel";
const STATUS_PATH = "/events/:id/rsvp/postclose";
const DEFAULT_CUTOFF_MIN = 180;

const isActive = (status: RsvpStatus) =>
  status !== "cancelled" && status !== "late_cancelled" && status !== "declined";

const actorId = (c: Context<AppEnv>) => requireActor(c).id;

function parseCancelBody(body: unknown): { guestId?: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.some((k) => k !== "guestId")) return null;
  const guestId = (body as { guestId?: unknown }).guestId;
  if (guestId === undefined) return {};
  if (typeof guestId !== "string" || guestId.trim() === "") return null;
  return { guestId: guestId.trim() };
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

async function contactNamesForEvent(
  db: Db | Tx,
  e: Pick<EventRow, "seriesId" | "createdBy">,
): Promise<string[]> {
  if (e.seriesId) {
    const captains = await db
      .select({ displayName: member.displayName })
      .from(seriesCaptain)
      .innerJoin(member, eq(member.id, seriesCaptain.memberId))
      .where(and(eq(seriesCaptain.seriesId, e.seriesId), eq(member.status, "active")))
      .orderBy(asc(member.displayName));
    if (captains.length > 0) return captains.map((c) => c.displayName);
  }
  const [creator] = await db
    .select({ displayName: member.displayName })
    .from(member)
    .where(and(eq(member.id, e.createdBy), eq(member.status, "active")));
  return creator ? [creator.displayName] : [];
}

export async function runPromotionAndRefill(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  actorRsvpId?: string,
  newlyConfirmed = 0,
): Promise<void> {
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
        if (!g) continue;
        const host = memberById.get(g.rsvpId);
        if (!host) continue;
        await tx.update(guest).set({ status: "confirmed" }).where(eq(guest.id, g.id));
        await chargeConfirmedCandidate(
          tx,
          clock,
          e,
          host.memberId,
          host.tier,
          g.id,
          `guest:${g.id}:${String(now.getTime())}`,
          { skipIfAlreadyCharged: true },
        );
        if (host.id !== actorRsvpId) {
          await notify.notify({
            memberId: host.memberId,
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
      if (!g || g.status === "offered") continue;
      const host = memberById.get(g.rsvpId);
      if (!host) continue;
      await tx.update(guest).set({ status: "offered" }).where(eq(guest.id, g.id));
      await notify.notify({
        memberId: host.memberId,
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
  | "rsvp_not_closed"
  | "rsvp_cutoff_frozen"
  | "event_ended"
  | "event_not_settled"
  | "guest_limit"
  | "no_active_rsvp";

type PostCloseResult =
  { ok: true; rsvp: RsvpView } | { ok: false; error: PostCloseError; max?: number };

export async function putLateRsvp(
  db: Db,
  clock: Clock,
  prepaid: PrepaidPort,
  input: { eventId: string; memberId: string; guests: string[] },
): Promise<PostCloseResult> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });
  const now = clock.now();

  return db.transaction(async (tx) => {
    const [e] = await tx.select().from(event).where(eq(event.id, input.eventId)).for("update");
    if (!e) return { ok: false, error: "not_found" } as const;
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
    const isV2 = resolveEventBookingPolicy(e) === "v2";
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

    // Outside cutoff: if joining into an open spot when the waitlist is empty, confirm immediately.
    const canImmediateConfirm =
      reopening &&
      initialRoster.waitlist.length === 0 &&
      initialRoster.confirmed.length < e.capacity;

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
          refilled: false,
        })
        .where(eq(rsvp.id, existing.id))
        .returning();
      if (!updated) throw new Error("putLateRsvp: update returned no row");
      row = updated;
    } else {
      row = existing;
    }

    if (canImmediateConfirm) {
      await chargeConfirmedCandidate(
        tx,
        clock,
        e,
        row.memberId,
        row.tier,
        null,
        `${row.id}:${String(now.getTime())}`,
        { skipIfAlreadyCharged: true, prepaid },
      );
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
        await cancelGuestRow(tx, g, now, freeWindow);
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
    return { ok: true, rsvp: after } as const;
  });
}

async function cancelGuestRow(
  tx: Tx,
  g: GuestRow,
  now: Date,
  freeWindow: boolean,
): Promise<boolean> {
  const wasConfirmed = g.status === "confirmed";
  const isLate = wasConfirmed && !freeWindow;
  await tx
    .update(guest)
    .set({
      status: isLate ? "late_cancelled" : "cancelled",
      cancelledAt: now,
      ...(isLate ? { firstLateCancelledAt: g.firstLateCancelledAt ?? now } : {}),
      activeChargeEntryId: null,
    })
    .where(eq(guest.id, g.id));
  return wasConfirmed;
}

export async function lateCancelRsvp(
  db: Db | Tx,
  clock: Clock,
  input: { eventId: string; memberId: string; guestId?: string },
): Promise<PostCloseResult> {
  await closeDueEvents(db, clock, { targetEventId: input.eventId });
  const now = clock.now();

  return db.transaction(async (tx) => {
    const [e] = await tx.select().from(event).where(eq(event.id, input.eventId)).for("update");
    if (!e) return { ok: false, error: "not_found" } as const;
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

    if (input.guestId) {
      const target = currentGuests.find((g) => g.id === input.guestId && isActive(g.status));
      if (!target) return { ok: false, error: "not_found" } as const;
      if (target.status === "confirmed" && freeWindow) {
        await reverseMemberEventCharges(tx, clock, {
          eventId: e.id,
          memberId: input.memberId,
          guestId: target.id,
          keyPrefix: "free-cancel",
        });
      }
      const wasConfirmed = await cancelGuestRow(tx, target, now, freeWindow);

      if (wasConfirmed) {
        await runPromotionAndRefill(tx, clock, e, row.id);
      }
      const updatedGuests = await guestsOf(tx, row.id);
      const after = toView(row, updatedGuests);
      await emitRsvpChanged(tx, clock, row, row.status, after.guests.length, "rsvp");
      return { ok: true, rsvp: after } as const;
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
    const [cancelled] = await tx
      .update(rsvp)
      .set({
        status: isLate ? "late_cancelled" : "cancelled",
        cancelledAt: now,
        ...(isLate ? { firstLateCancelledAt: row.firstLateCancelledAt ?? now } : {}),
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
      if (await cancelGuestRow(tx, g, now, freeWindow)) freedSpot = true;
    }

    if (freedSpot) {
      await runPromotionAndRefill(tx, clock, e, cancelled.id);
    }

    await emitRsvpChanged(tx, clock, cancelled, row.status, 0, "cancel");
    return { ok: true, rsvp: toView(cancelled, []) } as const;
  });
}

function reply(c: Context<AppEnv>, result: PostCloseResult) {
  if (result.ok) return c.json({ rsvp: result.rsvp });
  if (result.error === "not_found") return c.json({ error: "not_found" }, 404);
  if (result.error === "guest_limit") return c.json({ error: "guest_limit", max: result.max }, 400);
  return c.json({ error: result.error }, 409);
}

export default new Hono<AppEnv>()
  .use(STATUS_PATH, contextMiddleware())
  .use(LATE_PATH, contextMiddleware())
  .use(CANCEL_PATH, contextMiddleware())
  .get(STATUS_PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    await closeDueEvents(c.var.db, c.var.clock, { targetEventId: eventId });
    const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (!e) return c.json({ error: "not_found" }, 404);
    if (!(await canAccessEvent(c.var.db, requireActor(c), e))) {
      return c.json({ error: "not_eligible" }, 403);
    }

    const now = c.var.clock.now();
    const row = await findRsvp(c.var.db, eventId, actorId(c));
    const view = row ? toView(row, await guestsOf(c.var.db, row.id)) : null;

    const activeRsvps = await c.var.db
      .select({ id: rsvp.id, status: rsvp.status })
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), inArray(rsvp.status, [...ACTIVE_STATUSES])));
    const rsvpIds = activeRsvps.map((r) => r.id);
    const activeGuests =
      rsvpIds.length === 0
        ? []
        : await c.var.db
            .select({ id: guest.id, status: guest.status })
            .from(guest)
            .where(
              and(inArray(guest.rsvpId, rsvpIds), inArray(guest.status, [...ACTIVE_STATUSES])),
            );

    const confirmedCount =
      activeRsvps.filter((r) => r.status === "confirmed").length +
      activeGuests.filter((g) => g.status === "confirmed").length;
    const waitlistCount =
      activeRsvps.filter((r) => r.status !== "confirmed").length +
      activeGuests.filter((g) => g.status !== "confirmed").length;
    const [cutoffMin, contactNames] = await Promise.all([
      getCutoffMinutes(c.var.db, e),
      contactNamesForEvent(c.var.db, e),
    ]);
    const isPastCutoff = now.getTime() >= e.startsAt.getTime() - cutoffMin * 60_000;

    return c.json({
      rsvp: view,
      freeSpots: Math.max(0, e.capacity - confirmedCount),
      waitlistCount,
      isPastCutoff,
      contactNames,
    });
  })
  .put(LATE_PATH, requireGuard("member"), idempotent(`PUT /api/v1${LATE_PATH}`), async (c) => {
    const guests = parseGuests(await c.req.json().catch(() => ({})));
    if (!guests) return c.json({ error: "invalid_body" }, 400);
    const eventId = c.req.param("id");
    const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    const result = await putLateRsvp(c.var.db, c.var.clock, rsvpDeps().prepaid(c.var.db), {
      eventId,
      memberId: actorId(c),
      guests,
    });
    return reply(c, result);
  })
  .post(
    CANCEL_PATH,
    requireGuard("member"),
    idempotent(`POST /api/v1${CANCEL_PATH}`),
    async (c) => {
      const parsed = parseCancelBody(await c.req.json().catch(() => ({})));
      if (!parsed) return c.json({ error: "invalid_body" }, 400);
      const result = await lateCancelRsvp(c.var.db, c.var.clock, {
        eventId: c.req.param("id"),
        memberId: actorId(c),
        ...(parsed.guestId ? { guestId: parsed.guestId } : {}),
      });
      return reply(c, result);
    },
  );
