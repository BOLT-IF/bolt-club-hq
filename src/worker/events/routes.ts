import { and, eq, inArray } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { pass, rsvp, series, term, type SeriesAccessMode } from "../../../db/schema";
import { flagsFromEnv } from "../config/flags";
import { contextMiddleware } from "../core/context";
import { idempotent } from "../core/idempotency";
import { requireGuard } from "../core/permissions";
import { closeDueEvents } from "../rsvp/close";
import { updateEventDetails, type EventDetailsPatch } from "../rsvp/eventchange";
import {
  activateBookingPolicyV2,
  inventoryPaidEvents,
  resolveEventBookingPolicy,
} from "../rsvp/policy";
import type { AppEnv } from "../types";
import { canAccessEvent, canAccessSeries } from "./audience";
import { eventsDeps } from "./deps";
import oneoffRoutes from "./oneoff-routes";
import rosterLinkRoutes from "./roster-link";
import {
  getEventById,
  getEventBySlug,
  isEventInDraftTerm,
  listEvents,
  nextOpenEventForSeries,
  type EventRow,
} from "./model";
import { canManageEventInTx, canSeeAttendees, isReadOnly } from "./rules";

/** The public shape of an event. No `createdBy`: the creator is not shown to other members. */
function toDto(
  row: EventRow,
  now: Date,
  audienceLabel: string | null = null,
  seriesAccessMode: SeriesAccessMode | null = null,
) {
  return {
    id: row.id,
    slug: row.shareSlug,
    seriesId: row.seriesId,
    seriesAccessMode,
    kind: row.kind,
    title: row.title,
    format: row.format,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    location: row.location,
    capacity: row.capacity,
    adhocFee: row.adhocFee,
    adhocFeeMode: row.adhocFeeMode,
    settledShareSek: row.settledShareSek,
    bookingPolicy: resolveEventBookingPolicy(row),
    maxGuestsPerMember: row.maxGuestsPerMember,
    rsvpCloseAt: row.rsvpCloseAt,
    allocationMode: row.allocationMode,
    audienceKind: row.audienceKind,
    audienceLabel,
    status: row.status,
    readOnly: isReadOnly(row, now),
  };
}

async function resolveAudienceLabel(c: Context<AppEnv>, row: EventRow): Promise<string | null> {
  if (row.audienceKind === "series" && row.audienceSeriesId) {
    const [s] = await c.var.db
      .select({ name: series.name })
      .from(series)
      .where(eq(series.id, row.audienceSeriesId));
    return s ? `${s.name} pass holders` : "Series pass holders";
  }
  if (row.audienceKind === "members") return "Selected members";
  return null;
}

const notFound = (c: Context<AppEnv>) => c.json({ error: "not_found" }, 404);

async function detail(c: Context<AppEnv>, row: EventRow, options: { verified?: boolean } = {}) {
  const actor = c.var.actor ?? null;
  if (!options.verified) {
    if (await isEventInDraftTerm(c.var.db, row)) return notFound(c);
    if (!(await canAccessEvent(c.var.db, actor, row))) {
      return c.json({ error: "not_eligible" }, 403);
    }
  }
  const audienceLabel = await resolveAudienceLabel(c, row);
  let seriesAccessMode: SeriesAccessMode | null = null;
  let eventOnlyAccess = false;
  if (row.seriesId !== null) {
    const [sRow] = await c.var.db
      .select({ accessMode: series.accessMode })
      .from(series)
      .where(eq(series.id, row.seriesId))
      .limit(1);
    seriesAccessMode = sRow?.accessMode ?? null;
    if (seriesAccessMode === "restricted") {
      eventOnlyAccess = !(await canAccessSeries(c.var.db, actor, row.seriesId));
    }
  }
  return c.json({
    event: toDto(row, c.var.clock.now(), audienceLabel, seriesAccessMode),
    viewer: {
      canManage: await canManageEventInTx(c.var.db, actor, row),
      canSeeAttendees: canSeeAttendees(actor),
      ...(seriesAccessMode === "restricted" ? { eventOnlyAccess } : {}),
    },
  });
}

/** Only these fields are editable here. Anything else is rejected, never silently dropped. */
function parsePatch(body: unknown): Pick<EventDetailsPatch, "title" | "location"> | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const patch: Pick<EventDetailsPatch, "title" | "location"> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key === "title" && typeof value === "string" && value.trim() !== "") {
      patch.title = value.trim();
    } else if (key === "location" && (value === null || typeof value === "string")) {
      patch.location = value === null || value.trim() === "" ? null : value.trim();
    } else {
      return null;
    }
  }
  return Object.keys(patch).length === 0 ? null : patch;
}

// The registry mounts every area under /api/v1, so a "*" middleware here would also run for
// other areas' routes (and open the database for /config). Scope it to this area's paths.
export default new Hono<AppEnv>()
  .use("/events/*", contextMiddleware())
  .use("/series/*", contextMiddleware())
  .use("/admin/booking-policy/*", contextMiddleware())
  .route("/", oneoffRoutes)
  .route("/", rosterLinkRoutes)
  .get("/events", requireGuard("member"), async (c) => {
    await closeDueEvents(c.var.db, c.var.clock);
    const scope = c.req.query("scope") === "past" ? "past" : "upcoming";
    const now = c.var.clock.now();
    const actor = c.var.actor ?? null;
    const visible = await listEvents(c.var.db, now, scope, actor);
    const rsvpByEvent = new Map<string, typeof rsvp.$inferSelect.status>();
    let myPassSeriesIds: string[] = [];
    if (actor && actor.status === "active") {
      const [myRsvpRows, myPassRows] = await Promise.all([
        visible.length > 0
          ? c.var.db
              .select({ eventId: rsvp.eventId, status: rsvp.status })
              .from(rsvp)
              .where(
                and(
                  eq(rsvp.memberId, actor.id),
                  inArray(
                    rsvp.eventId,
                    visible.map((r) => r.id),
                  ),
                ),
              )
          : Promise.resolve([]),
        c.var.db
          .select({ seriesId: pass.seriesId })
          .from(pass)
          .where(and(eq(pass.memberId, actor.id), eq(pass.status, "active"))),
      ]);
      for (const row of myRsvpRows) rsvpByEvent.set(row.eventId, row.status);
      myPassSeriesIds = [...new Set(myPassRows.map((p) => p.seriesId))].sort();
    }
    return c.json({
      events: visible.map((row) => ({
        ...toDto(row, now, null, row.seriesAccessMode),
        myRsvpStatus: rsvpByEvent.get(row.id) ?? null,
      })),
      myPassSeriesIds,
      now: now.toISOString(),
    });
  })
  .get("/events/by-slug/:slug", requireGuard("member"), async (c) => {
    const slug = c.req.param("slug");
    let row = await getEventBySlug(c.var.db, slug);
    if (!row || (await isEventInDraftTerm(c.var.db, row))) return notFound(c);
    if (!(await canAccessEvent(c.var.db, c.var.actor ?? null, row))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    if ((await closeDueEvents(c.var.db, c.var.clock, { targetSlug: slug })) > 0) {
      row = (await getEventBySlug(c.var.db, slug)) ?? row;
    }
    return detail(c, row, { verified: true });
  })
  .get("/series/by-slug/:slug/next", requireGuard("member"), async (c) => {
    const [found] = await c.var.db
      .select({ id: series.id, termStatus: term.status })
      .from(series)
      .innerJoin(term, eq(series.termId, term.id))
      .where(eq(series.shareSlug, c.req.param("slug")));
    if (!found || found.termStatus === "draft") return notFound(c);

    const actor = c.var.actor ?? null;
    if (await canAccessSeries(c.var.db, actor, found.id)) {
      await closeDueEvents(c.var.db, c.var.clock);
      const row = await nextOpenEventForSeries(c.var.db, found.id, c.var.clock.now());
      return row ? await detail(c, row, { verified: true }) : notFound(c);
    }

    const row = await nextOpenEventForSeries(c.var.db, found.id, c.var.clock.now());
    if (row && (await canAccessEvent(c.var.db, actor, row))) {
      return detail(c, row, { verified: true });
    }
    return c.json({ error: "not_eligible" }, 403);
  })
  .get("/events/:id", requireGuard("member"), async (c) => {
    const id = c.req.param("id");
    let row = await getEventById(c.var.db, id);
    if (!row || (await isEventInDraftTerm(c.var.db, row))) return notFound(c);
    if (!(await canAccessEvent(c.var.db, c.var.actor ?? null, row))) {
      return c.json({ error: "not_eligible" }, 403);
    }
    if ((await closeDueEvents(c.var.db, c.var.clock, { targetEventId: id })) > 0) {
      row = (await getEventById(c.var.db, id)) ?? row;
    }
    return detail(c, row, { verified: true });
  })
  .patch("/events/:id", requireGuard("member"), async (c) => {
    const actor = c.var.actor;
    if (!actor) return c.json({ error: "forbidden" }, 403);

    const patch = parsePatch(await c.req.json().catch(() => null));
    if (!patch) return c.json({ error: "invalid_body" }, 400);

    const eventId = c.req.param("id");
    const existing = await getEventById(c.var.db, eventId);
    if (!existing || (await isEventInDraftTerm(c.var.db, existing))) return notFound(c);

    const result = await updateEventDetails(c.var.db, c.var.clock, {
      eventId,
      actor,
      patch,
      publishOg: eventsDeps().publishOg(c.env),
      onOgError: (error) => {
        c.var.logger.warn("og_publish_failed", { error: String(error) });
      },
    });
    if (!result.ok) {
      if (result.error === "not_found") return notFound(c);
      if (result.error === "forbidden") return c.json({ error: "forbidden" }, 403);
      if (result.error === "invalid_body") return c.json({ error: "invalid_body" }, 400);
      return c.json({ error: result.error }, 409);
    }
    return detail(c, result.event);
  })
  .get("/admin/booking-policy/inventory", requireGuard("admin"), async (c) => {
    const bookingV2Enabled =
      flagsFromEnv(c.env as unknown as Record<string, unknown>).booking_v2 === true;
    const inv = await inventoryPaidEvents(c.var.db, c.var.clock);
    const summarize = (row: EventRow) => ({
      id: row.id,
      title: row.title,
      startsAt: row.startsAt.toISOString(),
      status: row.status,
      activePassHolders: row.seriesId ? (inv.activePassHoldersBySeries.get(row.seriesId) ?? 0) : 0,
    });
    return c.json({
      bookingV2Enabled,
      asOf: inv.asOf,
      protected: inv.protected.map(summarize),
      eligibleForV2: inv.eligibleForV2.map(summarize),
    });
  })
  .post(
    "/admin/booking-policy/activate-v2",
    requireGuard("admin"),
    idempotent("POST /api/v1/admin/booking-policy/activate-v2", { cacheClientErrors: false }),
    async (c) => {
      const actor = c.var.actor;
      if (!actor) return c.json({ error: "forbidden" }, 403);
      const bookingV2Enabled =
        flagsFromEnv(c.env as unknown as Record<string, unknown>).booking_v2 === true;
      if (!bookingV2Enabled) {
        return c.json({ error: "booking_v2_disabled" }, 409);
      }
      const result = await activateBookingPolicyV2(c.var.db, c.var.clock, { actorId: actor.id });
      return c.json(result, 200);
    },
  );
