import { readOptionalJson } from "../core/body";
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { event } from "../../../db/schema";
import { contextMiddleware } from "../core/context";
import { idempotent } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import { canAccessEvent } from "../events/audience";
import { isEventInDraftTerm } from "../events/model";
import { canManageEventInTx } from "../events/rules";
import type { AppEnv } from "../types";
import { closeDueEvents } from "./close";
import "./close-tick";
import capacityRoutes from "./capacity";
import claimRoutes from "./claim";
import { rsvpDeps } from "./deps";
import eventchangeRoutes from "./eventchange";
import { checkBookingContract } from "./offers";
import organizerRoutes from "./organizer";
import { CAPTAIN_ADD_WINDOW_MS, isEventInClosedTerm } from "./organizer-preview";
import postcloseRoutes from "./postclose";
import { resolveEventBookingPolicy } from "./policy";
import {
  cancelRsvp,
  declineRsvp,
  getEventAttendees,
  getRsvp,
  parseGuests,
  putRsvp,
  type RsvpResult,
} from "./model";

const PATH = "/events/:id/rsvp";
const DECLINE_PATH = "/events/:id/rsvp/decline";
const ATTENDEES_PATH = "/events/:id/attendees";

const actorId = (c: Context<AppEnv>) => requireActor(c).id;

function reply(c: Context<AppEnv>, result: RsvpResult) {
  if (result.ok) return c.json({ rsvp: result.rsvp });
  if (result.error === "not_found") return c.json({ error: "not_found" }, 404);
  if (result.error === "not_eligible") return c.json({ error: "not_eligible" }, 403);
  if (result.error === "guest_limit") return c.json({ error: "guest_limit", max: result.max }, 400);
  return c.json({ error: "rsvp_closed" }, 409);
}

// Scoped to this area's path only: every area is mounted at /api/v1 (DECISIONS W2 contract 2).
export default new Hono<AppEnv>()
  .use(PATH, contextMiddleware())
  .use(DECLINE_PATH, contextMiddleware())
  .use(ATTENDEES_PATH, contextMiddleware())
  .get(ATTENDEES_PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    let [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (!e || (await isEventInDraftTerm(c.var.db, e))) return c.json({ error: "not_found" }, 404);
    const actor = requireActor(c);
    if (!(await canAccessEvent(c.var.db, actor, e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    if ((await closeDueEvents(c.var.db, c.var.clock, { targetEventId: eventId })) > 0) {
      [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
      if (!e) return c.json({ error: "not_found" }, 404);
    }
    const canManage = await canManageEventInTx(c.var.db, actor, e);
    const view = await getEventAttendees(c.var.db, eventId, {
      includeGuestIds: canManage,
      includeLateGuests:
        canManage &&
        actor.role === "admin" &&
        resolveEventBookingPolicy(e) === "v2" &&
        (e.status === "closed" || e.status === "completed"),
      viewerMemberId: actor.id,
    });
    if (!view) return c.json({ error: "not_found" }, 404);
    if (!canManage) return c.json(view);
    const now = c.var.clock.now();
    const organizerCapabilities = {
      canAdd:
        e.status !== "cancelled" &&
        (actor.role === "admin" || now.getTime() < e.endsAt.getTime() + CAPTAIN_ADD_WINDOW_MS),
      canRemove: e.status !== "cancelled" && e.status !== "completed" && e.endsAt > now,
      canAdminCorrect: e.status !== "cancelled" && actor.role === "admin",
      closedTerm: await isEventInClosedTerm(c.var.db, e),
    };
    return c.json({ ...view, organizerCapabilities });
  })
  .get(PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    let [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (!e || (await isEventInDraftTerm(c.var.db, e))) return c.json({ error: "not_found" }, 404);
    const actor = requireActor(c);
    if (!(await canAccessEvent(c.var.db, actor, e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    if ((await closeDueEvents(c.var.db, c.var.clock, { targetEventId: eventId })) > 0) {
      [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    }
    const now = c.var.clock.now();
    const result = await getRsvp(c.var.db, eventId, actor.id, {
      hideExpiredOffers: e !== undefined && e.startsAt <= now,
    });
    if (!result.ok) return reply(c, result);
    const coveredByPass =
      e?.kind === "series"
        ? await rsvpDeps().prepaid(c.var.db).isPrepaid({ memberId: actor.id, eventId })
        : false;
    return c.json({
      rsvp: result.rsvp,
      coveredByPass,
      serverNow: now.toISOString(),
    });
  })
  .put(PATH, requireGuard("member"), idempotent("PUT /api/v1/events/:id/rsvp"), async (c) => {
    const guests = parseGuests(await readOptionalJson(c));
    if (!guests) return c.json({ error: "invalid_body" }, 400);
    const eventId = c.req.param("id");
    const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (e && (await isEventInDraftTerm(c.var.db, e))) return c.json({ error: "not_found" }, 404);
    if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    const contractErr = checkBookingContract(c, e);
    if (contractErr) return contractErr;
    const result = await putRsvp(c.var.db, c.var.clock, rsvpDeps().prepaid(c.var.db), {
      eventId,
      memberId: actorId(c),
      guests,
    });
    return reply(c, result);
  })
  .delete(PATH, requireGuard("member"), idempotent("DELETE /api/v1/events/:id/rsvp"), async (c) => {
    const eventId = c.req.param("id");
    const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (e && (await isEventInDraftTerm(c.var.db, e))) return c.json({ error: "not_found" }, 404);
    if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    const contractErr = checkBookingContract(c, e);
    if (contractErr) return contractErr;
    const result = await cancelRsvp(c.var.db, c.var.clock, {
      eventId,
      memberId: actorId(c),
    });
    return reply(c, result);
  })
  .post(
    DECLINE_PATH,
    requireGuard("member"),
    idempotent("POST /api/v1/events/:id/rsvp/decline"),
    async (c) => {
      const eventId = c.req.param("id");
      const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
      if (e && (await isEventInDraftTerm(c.var.db, e))) return c.json({ error: "not_found" }, 404);
      if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
        return c.json({ error: "not_eligible" }, 403);
      }
      const contractErr = checkBookingContract(c, e);
      if (contractErr) return contractErr;
      const result = await declineRsvp(c.var.db, c.var.clock, {
        eventId,
        memberId: actorId(c),
      });
      return reply(c, result);
    },
  )
  .route("/", postcloseRoutes)
  .route("/", claimRoutes)
  .route("/", capacityRoutes)
  .route("/", eventchangeRoutes)
  .route("/", organizerRoutes);
