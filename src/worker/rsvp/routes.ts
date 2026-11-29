import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { event } from "../../../db/schema";
import { contextMiddleware } from "../core/context";
import { idempotent } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import { canAccessEvent } from "../events/audience";
import type { AppEnv } from "../types";
import { closeDueEvents } from "./close";
import "./close-tick";
import capacityRoutes from "./capacity";
import claimRoutes from "./claim";
import { rsvpDeps } from "./deps";
import eventchangeRoutes from "./eventchange";
import postcloseRoutes from "./postclose";
import {
  DEFAULT_GUEST_NAME,
  MAX_GUEST_NAME,
  cancelRsvp,
  declineRsvp,
  getEventAttendees,
  getRsvp,
  putRsvp,
  type RsvpResult,
} from "./model";

const PATH = "/events/:id/rsvp";
const DECLINE_PATH = "/events/:id/rsvp/decline";
const ATTENDEES_PATH = "/events/:id/attendees";

/** `{ guests?: string[] }`, nothing else. Blank names become "Guest" (A4). Null when malformed. */
export function parseGuests(body: unknown): string[] | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.some((k) => k !== "guests")) return null;
  const raw = (body as { guests?: unknown }).guests;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const name = item.trim();
    if (name.length > MAX_GUEST_NAME) return null;
    names.push(name === "" ? DEFAULT_GUEST_NAME : name);
  }
  return names;
}

const actorId = (c: Context<AppEnv>) => requireActor(c).id;

function reply(c: Context<AppEnv>, result: RsvpResult) {
  if (result.ok) return c.json({ rsvp: result.rsvp });
  if (result.error === "not_found") return c.json({ error: "not_found" }, 404);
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
    await closeDueEvents(c.var.db, c.var.clock, { targetEventId: eventId });
    const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (!e) return c.json({ error: "not_found" }, 404);
    if (!(await canAccessEvent(c.var.db, requireActor(c), e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    const view = await getEventAttendees(c.var.db, eventId);
    return view ? c.json(view) : c.json({ error: "not_found" }, 404);
  })
  .get(PATH, requireGuard("member"), async (c) => {
    const eventId = c.req.param("id");
    await closeDueEvents(c.var.db, c.var.clock, { targetEventId: eventId });
    const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    const result = await getRsvp(c.var.db, eventId, actorId(c));
    return reply(c, result);
  })
  .put(PATH, requireGuard("member"), idempotent("PUT /api/v1/events/:id/rsvp"), async (c) => {
    const guests = parseGuests(await c.req.json().catch(() => ({})));
    if (!guests) return c.json({ error: "invalid_body" }, 400);
    const eventId = c.req.param("id");
    const [e] = await c.var.db.select().from(event).where(eq(event.id, eventId));
    if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    const result = await putRsvp(c.var.db, c.var.clock, rsvpDeps().prepaid(c.var.db), {
      eventId,
      memberId: actorId(c),
      guests,
    });
    return reply(c, result);
  })
  .delete(PATH, requireGuard("member"), idempotent("DELETE /api/v1/events/:id/rsvp"), async (c) => {
    const result = await cancelRsvp(c.var.db, c.var.clock, {
      eventId: c.req.param("id"),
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
      if (e && !(await canAccessEvent(c.var.db, requireActor(c), e))) {
        return c.json({ error: "not_eligible" }, 403);
      }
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
  .route("/", eventchangeRoutes);
