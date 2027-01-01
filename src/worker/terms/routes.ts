import { and, asc, count, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  event,
  member,
  pass,
  rsvp,
  series,
  seriesCaptain,
  seriesDiscountEligible,
  seriesInvitedMember,
  term,
} from "../../../db/schema";
import { isClubYear, resolveTermMembershipPeriod, termFromStart } from "../../domain/club-fee";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { idempotent } from "../core/idempotency";
import { canManageSeriesInTx, requireActor, requireGuard } from "../core/permissions";
import { ACTIVE_BOOKING_STATUSES } from "../events/audience";
import { uniqueSlug } from "../events/slugs";
import { markDue } from "../scheduler/schedule";
import type { AppEnv } from "../types";
import recurrenceRoutes from "./recurrence-routes";
import { canTransition, derivePassCap } from "./rules";
import {
  CAPTAIN_EDITABLE_FIELDS,
  parseCaptainIds,
  parseClone,
  parseInvitationPatch,
  parseMemberIds,
  parseSeriesCreate,
  parseSeriesPatch,
  START_RANGE_ERROR,
  parseTermCreate,
  parseTermPatch,
  type SeriesPatchField,
} from "./validate";

type Q = Db | Tx;
type SeriesRow = typeof series.$inferSelect;
type Out<T> = { ok: true; value: T } | { ok: false; status: ContentfulStatusCode; body: object };

const ok = <T>(value: T): Out<T> => ({ ok: true, value });
const fail = (status: ContentfulStatusCode, error: string, extra: object = {}): Out<never> => ({
  ok: false,
  status,
  body: { error, ...extra },
});

const invalid = (c: Context<AppEnv>, detail: string) =>
  c.json({ error: "invalid_input", detail }, 422);

const actorOf = (c: Context<AppEnv>) => {
  const actor = c.var.actor;
  if (!actor) throw new Error("terms route reached without a guard");
  return actor;
};

const jsonBody = async (c: Context<AppEnv>): Promise<unknown> =>
  c.req.json().catch(() => null) as Promise<unknown>;

function idempotentDraftDelete(route: string): MiddlewareHandler<AppEnv> {
  const replay = idempotent(route, {
    cacheClientErrors: false,
    replayResponse: (_c, _body, status) =>
      Promise.resolve(status === 204 ? new Response(null, { status }) : null),
  });
  // Keep the existing DELETE endpoints compatible with clients that omit the header.
  return (c, next) => (c.req.header("Idempotency-Key") === undefined ? next() : replay(c, next));
}

function uniqueSeriesSlug(tx: Tx, reserved?: ReadonlySet<string>): Promise<string> {
  return uniqueSlug(async (candidate) => {
    if (reserved?.has(candidate)) return true;
    const [existing] = await tx
      .select({ id: series.id })
      .from(series)
      .where(eq(series.shareSlug, candidate));
    return existing !== undefined;
  });
}

async function withCaptains(q: Q, rows: readonly SeriesRow[]) {
  if (rows.length === 0) return [];
  const seriesIds = rows.map((r) => r.id);
  const [captains, eligible] = await Promise.all([
    q
      .select({
        seriesId: seriesCaptain.seriesId,
        id: member.id,
        displayName: member.displayName,
      })
      .from(seriesCaptain)
      .innerJoin(member, eq(member.id, seriesCaptain.memberId))
      .where(inArray(seriesCaptain.seriesId, seriesIds))
      .orderBy(asc(member.displayName)),
    q
      .select({
        seriesId: seriesDiscountEligible.seriesId,
        id: member.id,
        displayName: member.displayName,
      })
      .from(seriesDiscountEligible)
      .innerJoin(member, eq(member.id, seriesDiscountEligible.memberId))
      .where(inArray(seriesDiscountEligible.seriesId, seriesIds))
      .orderBy(asc(member.displayName)),
  ]);
  return rows.map((row) => ({
    ...row,
    captains: captains
      .filter((cap) => cap.seriesId === row.id)
      .map(({ id, displayName }) => ({ id, displayName })),
    discountEligible: eligible
      .filter((m) => m.seriesId === row.id)
      .map(({ id, displayName }) => ({ id, displayName })),
  }));
}

async function oneSeries(q: Q, id: string) {
  const [row] = await q.select().from(series).where(eq(series.id, id));
  if (!row) return null;
  return (await withCaptains(q, [row]))[0] ?? null;
}

async function loadSeriesInvitationsView(q: Q, clock: Clock, seriesId: string) {
  const [seriesRow] = await q
    .select({
      id: series.id,
      name: series.name,
      termId: series.termId,
      accessMode: series.accessMode,
      termStatus: term.status,
    })
    .from(series)
    .innerJoin(term, eq(term.id, series.termId))
    .where(eq(series.id, seriesId))
    .limit(1);
  if (!seriesRow) return null;

  const now = clock.now();
  const [invitedRows, activePasses, upcomingRsvps, captainRows, activeMembers] = await Promise.all([
    q
      .select({
        memberId: member.id,
        displayName: member.displayName,
        status: member.status,
        createdAt: seriesInvitedMember.createdAt,
      })
      .from(seriesInvitedMember)
      .innerJoin(member, eq(member.id, seriesInvitedMember.memberId))
      .where(eq(seriesInvitedMember.seriesId, seriesId)),
    q
      .select({ memberId: member.id, displayName: member.displayName })
      .from(pass)
      .innerJoin(member, eq(member.id, pass.memberId))
      .where(
        and(eq(pass.seriesId, seriesId), eq(pass.status, "active"), eq(member.status, "active")),
      )
      .orderBy(asc(member.displayName)),
    q
      .select({ memberId: rsvp.memberId })
      .from(rsvp)
      .innerJoin(event, eq(event.id, rsvp.eventId))
      .where(
        and(
          eq(event.seriesId, seriesId),
          ne(event.status, "cancelled"),
          gt(event.endsAt, now),
          inArray(rsvp.status, [...ACTIVE_BOOKING_STATUSES]),
        ),
      ),
    q
      .select({ memberId: member.id, displayName: member.displayName })
      .from(seriesCaptain)
      .innerJoin(member, eq(member.id, seriesCaptain.memberId))
      .where(and(eq(seriesCaptain.seriesId, seriesId), eq(member.status, "active")))
      .orderBy(asc(member.displayName)),
    q
      .select({ id: member.id, displayName: member.displayName })
      .from(member)
      .where(eq(member.status, "active"))
      .orderBy(asc(member.displayName)),
  ]);

  const passHolderIds = new Set(activePasses.map((p) => p.memberId));
  const bookingCounts = new Map<string, number>();
  for (const row of upcomingRsvps) {
    bookingCounts.set(row.memberId, (bookingCounts.get(row.memberId) ?? 0) + 1);
  }

  const invited = invitedRows
    .map((row) => ({
      memberId: row.memberId,
      displayName: row.displayName,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      hasActivePass: passHolderIds.has(row.memberId),
      upcomingBookingCount: bookingCounts.get(row.memberId) ?? 0,
    }))
    .sort((a, b) => {
      const aActive = a.status === "active" ? 0 : 1;
      const bActive = b.status === "active" ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return a.displayName.localeCompare(b.displayName);
    });

  const invitedSet = new Set(invited.map((i) => i.memberId));
  const seenPassHolders = new Set<string>();
  const passHolders: Array<{ memberId: string; displayName: string; alsoInvited: boolean }> = [];
  for (const p of activePasses) {
    if (seenPassHolders.has(p.memberId)) continue;
    seenPassHolders.add(p.memberId);
    passHolders.push({
      memberId: p.memberId,
      displayName: p.displayName,
      alsoInvited: invitedSet.has(p.memberId),
    });
  }

  return {
    series: {
      id: seriesRow.id,
      name: seriesRow.name,
      termId: seriesRow.termId,
      accessMode: seriesRow.accessMode,
      isClosed: seriesRow.termStatus === "closed",
    },
    invited,
    automaticAccess: {
      passHolders,
      captains: captainRows,
    },
    candidates: activeMembers.filter((m) => !invitedSet.has(m.id)),
  };
}

/** A8: lowest capacity across the series' live events, else the series capacity. */
async function currentPassCap(q: Q, seriesId: string, capacity: number): Promise<number> {
  const events = await q
    .select({ capacity: event.capacity })
    .from(event)
    .where(and(eq(event.seriesId, seriesId), ne(event.status, "cancelled")));
  return derivePassCap(
    capacity,
    events.map((e) => e.capacity),
  );
}

const seriesIdParam = (c: Context) => c.req.param("id");

/**
 * Terms, series, captains and term cloning (S3.1). Recurrence and event generation are S3.2.
 * Context is scoped to this area's paths: a sub-app is mounted at /api/v1, so a "*" would
 * leak onto every route registered after it.
 */
export default new Hono<AppEnv>()
  .use("/terms", contextMiddleware())
  .use("/terms/*", contextMiddleware())
  .use("/series", contextMiddleware())
  .use("/series/*", contextMiddleware())
  .route("/", recurrenceRoutes)

  // ---- Terms (admin) ------------------------------------------------------------------

  .get("/terms", requireGuard("admin"), async (c) => {
    const rows = await c.var.db
      .select({
        id: term.id,
        name: term.name,
        startsOn: term.startsOn,
        endsOn: term.endsOn,
        season: term.season,
        clubYear: term.clubYear,
        status: term.status,
        clonedFromTermId: term.clonedFromTermId,
        // Hand-qualified: drizzle drops table prefixes in single-table selects, which would make
        // the correlated column ambiguous.
        seriesCount: sql<number>`(select count(*)::int from "series" "s" where "s"."term_id" = "term"."id")`,
      })
      .from(term)
      .orderBy(desc(term.startsOn), asc(term.id));
    return c.json({ terms: rows });
  })

  .post("/terms", requireGuard("admin"), async (c) => {
    const parsed = parseTermCreate(await jsonBody(c));
    if (!parsed.ok) return invalid(c, parsed.error);
    const { db, clock } = c.var;
    const actor = actorOf(c);
    const id = crypto.randomUUID();
    const row = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(term)
        .values({ id, ...parsed.value, ...termFromStart(parsed.value.startsOn) })
        .returning();
      await audit(
        tx,
        clock,
        { actorId: actor.id, action: "term.create", entity: "term", entityId: id, after: created },
        crypto.randomUUID(),
      );
      return created;
    });
    return c.json({ term: row }, 201);
  })

  .get("/terms/:id", requireGuard("admin"), async (c) => {
    const [row] = await c.var.db
      .select()
      .from(term)
      .where(eq(term.id, c.req.param("id")));
    if (!row) return c.json({ error: "not_found" }, 404);
    const rows = await c.var.db
      .select()
      .from(series)
      .where(eq(series.termId, row.id))
      .orderBy(asc(series.weekday), asc(series.startTime), asc(series.name));
    return c.json({ term: row, series: await withCaptains(c.var.db, rows) });
  })

  .patch("/terms/:id", requireGuard("admin"), async (c) => {
    const parsed = parseTermPatch(await jsonBody(c));
    if (!parsed.ok) return invalid(c, parsed.error);
    const { db, clock } = c.var;
    const actor = actorOf(c);
    const id = c.req.param("id");
    const patch = parsed.value;

    const out = await db.transaction(async (tx): Promise<Out<typeof term.$inferSelect>> => {
      const [row] = await tx.select().from(term).where(eq(term.id, id)).for("update");
      if (!row) return fail(404, "not_found");

      if (patch.status !== undefined && !canTransition(row.status, patch.status)) {
        return fail(409, "invalid_transition", { from: row.status, to: patch.status });
      }
      const touchesDates = patch.startsOn !== undefined || patch.endsOn !== undefined;
      if (touchesDates && row.status !== "draft") return fail(409, "dates_locked");
      if ((patch.startsOn ?? row.startsOn) >= (patch.endsOn ?? row.endsOn)) {
        return fail(422, "invalid_input", { detail: "startsOn must be before endsOn" });
      }

      if (patch.name !== undefined && (row.status === "draft" || row.season !== null)) {
        return fail(422, "invalid_input", {
          detail: "Term names are generated from the start date.",
        });
      }
      const changes = { ...patch };
      if (patch.startsOn !== undefined || patch.status === "open_for_passes") {
        const period = termFromStart(patch.startsOn ?? row.startsOn);
        if (!isClubYear(period.clubYear))
          return fail(422, "invalid_input", { detail: START_RANGE_ERROR });
        if (patch.status === "open_for_passes") {
          // Draft row locks alone cannot serialize admins opening different drafts.
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext('term.open'),hashtext(${period.name}))`,
          );
          const published = await tx
            .select({ startsOn: term.startsOn, season: term.season, clubYear: term.clubYear })
            .from(term)
            .where(ne(term.status, "draft"));
          if (
            published.some((t) => {
              const prior = resolveTermMembershipPeriod(t);
              return (
                termFromStart(t.startsOn).name === period.name ||
                (prior.season === period.season && prior.clubYear === period.clubYear)
              );
            })
          )
            return fail(409, "season_already_published", {
              detail: `${period.name} already has a published term. Check the existing term before opening sales.`,
            });
        }
        Object.assign(changes, period);
      }
      const [updated] = await tx.update(term).set(changes).where(eq(term.id, id)).returning();
      if (!updated) return fail(404, "not_found");
      // PLAN §6.5: skip-dates lock when sales open.
      if (patch.status === "open_for_passes") {
        await tx.update(series).set({ skipDatesLocked: true }).where(eq(series.termId, id));
      }
      await audit(
        tx,
        clock,
        {
          actorId: actor.id,
          action: patch.status ? "term.transition" : "term.update",
          entity: "term",
          entityId: id,
          before: row,
          after: updated,
        },
        crypto.randomUUID(),
      );
      return ok(updated);
    });
    if (!out.ok) return c.json(out.body, out.status);
    if (patch.status === "open_for_passes") {
      const kv = (c.env as Partial<Cloudflare.Env> | undefined)?.KV;
      if (kv) {
        const [earliest] = await db
          .select({ rsvpCloseAt: event.rsvpCloseAt })
          .from(event)
          .innerJoin(series, eq(event.seriesId, series.id))
          .where(
            and(
              eq(series.termId, id),
              eq(event.status, "scheduled"),
              isNull(event.closedProcessedAt),
            ),
          )
          .orderBy(asc(event.rsvpCloseAt))
          .limit(1);
        if (earliest) {
          try {
            await markDue(kv, earliest.rsvpCloseAt);
          } catch (error) {
            c.var.logger.warn("mark_due_failed", { error: String(error) });
          }
        }
      }
    }
    return c.json({ term: out.value });
  })

  .delete(
    "/terms/:id",
    requireGuard("admin"),
    idempotentDraftDelete("DELETE /api/v1/terms/:id"),
    async (c) => {
      const { db, clock } = c.var;
      const actor = actorOf(c);
      const id = c.req.param("id");
      const out = await db.transaction(async (tx): Promise<Out<null>> => {
        const [row] = await tx.select().from(term).where(eq(term.id, id)).for("update");
        if (!row) return fail(404, "not_found");
        const [{ n } = { n: 0 }] = await tx
          .select({ n: count() })
          .from(series)
          .where(eq(series.termId, id));
        if (row.status !== "draft" || n > 0) return fail(409, "term_not_deletable");
        await tx.delete(term).where(eq(term.id, id));
        await audit(
          tx,
          clock,
          { actorId: actor.id, action: "term.delete", entity: "term", entityId: id, before: row },
          crypto.randomUUID(),
        );
        return ok(null);
      });
      return out.ok ? c.body(null, 204) : c.json(out.body, out.status);
    },
  )

  .post(
    "/terms/:id/clone",
    requireGuard("admin"),
    idempotent("POST /api/v1/terms/:id/clone", { cacheClientErrors: false }),
    async (c) => {
      const parsed = parseClone(await jsonBody(c));
      if (!parsed.ok) return invalid(c, parsed.error);
      const { db, clock } = c.var;
      const actor = actorOf(c);
      const sourceId = c.req.param("id");

      const out = await db.transaction(async (tx) => {
        const [source] = await tx.select().from(term).where(eq(term.id, sourceId));
        if (!source) return fail(404, "not_found");
        const sourceSeries = await tx.select().from(series).where(eq(series.termId, sourceId));

        const newId = crypto.randomUUID();
        const [created] = await tx
          .insert(term)
          .values({
            id: newId,
            startsOn: parsed.value.startsOn,
            endsOn: parsed.value.endsOn,
            ...termFromStart(parsed.value.startsOn),
            clonedFromTermId: sourceId,
          })
          .returning();

        // Series only: no events, passes, captains or skip-dates travel with a clone.
        const copies: (typeof series.$inferInsert)[] = [];
        const reservedSlugs = new Set<string>();
        for (const s of sourceSeries) {
          const shareSlug = await uniqueSeriesSlug(tx, reservedSlugs);
          reservedSlugs.add(shareSlug);
          copies.push({
            id: crypto.randomUUID(),
            termId: newId,
            name: s.name,
            format: s.format,
            level: s.level,
            weekday: s.weekday,
            startTime: s.startTime,
            durationMin: s.durationMin,
            location: s.location,
            capacity: s.capacity,
            passPrice: s.passPrice,
            discountedPassPrice: s.discountedPassPrice,
            adhocFee: s.adhocFee,
            maxGuestsDefault: s.maxGuestsDefault,
            rsvpCloseOffsetMin: s.rsvpCloseOffsetMin,
            autoPromoteCutoffMin: s.autoPromoteCutoffMin,
            shareSlug,
            skipDates: [],
            skipDatesLocked: false,
            passCap: s.capacity,
            accessMode: s.accessMode,
          });
        }
        const inserted =
          copies.length > 0 ? await tx.insert(series).values(copies).returning() : [];
        const clonedSeriesIdBySource = new Map<string, string>();
        for (let i = 0; i < sourceSeries.length; i++) {
          const src = sourceSeries[i];
          const dst = inserted[i];
          if (src && dst) clonedSeriesIdBySource.set(src.id, dst.id);
        }
        let clonedInvitationsCount = 0;
        if (sourceSeries.length > 0) {
          const activeInvitees = await tx
            .select({
              seriesId: seriesInvitedMember.seriesId,
              memberId: seriesInvitedMember.memberId,
            })
            .from(seriesInvitedMember)
            .innerJoin(member, eq(member.id, seriesInvitedMember.memberId))
            .where(
              and(
                inArray(
                  seriesInvitedMember.seriesId,
                  sourceSeries.map((s) => s.id),
                ),
                eq(member.status, "active"),
              ),
            );
          const cloneNow = clock.now();
          const inviteValues = activeInvitees.flatMap((inv) => {
            const targetSeriesId = clonedSeriesIdBySource.get(inv.seriesId);
            return targetSeriesId
              ? [
                  {
                    seriesId: targetSeriesId,
                    memberId: inv.memberId,
                    invitedBy: actor.id,
                    createdAt: cloneNow,
                  },
                ]
              : [];
          });
          if (inviteValues.length > 0) {
            await tx.insert(seriesInvitedMember).values(inviteValues);
            clonedInvitationsCount = inviteValues.length;
          }
        }
        await audit(
          tx,
          clock,
          {
            actorId: actor.id,
            action: "term.clone",
            entity: "term",
            entityId: newId,
            before: { sourceTermId: sourceId },
            after: { term: created, seriesCount: inserted.length, clonedInvitationsCount },
          },
          crypto.randomUUID(),
        );
        return ok({ term: created, series: await withCaptains(tx, inserted) });
      });
      return out.ok ? c.json(out.value, 201) : c.json(out.body, out.status);
    },
  )

  // ---- Series -------------------------------------------------------------------------

  // Any active member may list; a captain sees only their own series, a plain member none.
  .get("/series", requireGuard("member"), async (c) => {
    const actor = actorOf(c);
    const where =
      actor.role === "admin"
        ? undefined
        : inArray(
            series.id,
            c.var.db
              .select({ seriesId: seriesCaptain.seriesId })
              .from(seriesCaptain)
              .where(eq(seriesCaptain.memberId, actor.id)),
          );
    const rows = await c.var.db
      .select({
        series,
        termName: term.name,
        termStatus: term.status,
      })
      .from(series)
      .innerJoin(term, eq(term.id, series.termId))
      .where(where)
      .orderBy(asc(series.weekday), asc(series.startTime), asc(series.name));
    const enriched = await withCaptains(
      c.var.db,
      rows.map((r) => r.series),
    );
    const termBySeriesId = new Map(
      rows.map((r) => [r.series.id, { termName: r.termName, termStatus: r.termStatus }]),
    );
    return c.json({
      series: enriched.map((s) => ({
        ...s,
        ...termBySeriesId.get(s.id),
      })),
    });
  })

  // Registered before /series/:id so "captain-candidates" is not read as an id.
  .get("/series/captain-candidates", requireGuard("admin"), async (c) => {
    const rows = await c.var.db
      .select({ id: member.id, displayName: member.displayName })
      .from(member)
      .where(eq(member.status, "active"))
      .orderBy(asc(member.displayName));
    return c.json({ members: rows });
  })

  .post("/series", requireGuard("admin"), async (c) => {
    const parsed = parseSeriesCreate(await jsonBody(c));
    if (!parsed.ok) return invalid(c, parsed.error);
    const { discountEligibleIds, ...values } = parsed.value;
    if (
      values.discountedPassPrice !== undefined &&
      values.discountedPassPrice !== null &&
      values.discountedPassPrice > values.passPrice
    ) {
      return invalid(c, "discountedPassPrice cannot exceed passPrice");
    }
    const { db, clock } = c.var;
    const actor = actorOf(c);

    const out = await db.transaction(async (tx) => {
      const [parent] = await tx.select().from(term).where(eq(term.id, values.termId)).for("update");
      if (!parent) return fail(404, "term_not_found");
      if (parent.status === "closed") return fail(409, "term_closed");
      if (discountEligibleIds && discountEligibleIds.length > 0) {
        const active = await tx
          .select({ id: member.id })
          .from(member)
          .where(and(inArray(member.id, discountEligibleIds), eq(member.status, "active")));
        if (active.length !== discountEligibleIds.length) {
          return fail(422, "invalid_discount_members");
        }
      }
      const id = crypto.randomUUID();
      const [created] = await tx
        .insert(series)
        .values({
          id,
          ...values,
          shareSlug: await uniqueSeriesSlug(tx),
          skipDates: [],
          // Skip-dates lock at open_for_passes and stay locked (PLAN §6.5).
          skipDatesLocked: parent.status !== "draft",
          passCap: values.capacity,
        })
        .returning();
      if (discountEligibleIds && discountEligibleIds.length > 0) {
        await tx
          .insert(seriesDiscountEligible)
          .values(discountEligibleIds.map((memberId) => ({ seriesId: id, memberId })));
      }
      await audit(
        tx,
        clock,
        {
          actorId: actor.id,
          action: "series.create",
          entity: "series",
          entityId: id,
          after: created,
        },
        crypto.randomUUID(),
      );
      return ok(await oneSeries(tx, id));
    });
    return out.ok ? c.json({ series: out.value }, 201) : c.json(out.body, out.status);
  })

  .get(
    "/series/:id",
    requireGuard("captain-of-series", { seriesIdOf: seriesIdParam }),
    async (c) => {
      const found = await oneSeries(c.var.db, c.req.param("id"));
      if (!found) return c.json({ error: "not_found" }, 404);
      // paymentRef is treasurer data: captains see pass holders, but not their
      // payment references (Ashok decision 2026-12-02 — not needed).
      const actor = requireActor(c);
      const includeRef = actor.role === "admin";
      const now = c.var.clock.now();
      const [passHolders, inviteCountRow, upcomingGuestRows, [parent]] = await Promise.all([
        c.var.db
          .select({
            id: pass.id,
            memberId: member.id,
            displayName: member.displayName,
            ...(includeRef ? { paymentRef: member.paymentRef } : {}),
            priceCharged: pass.priceCharged,
            purchasedAt: pass.purchasedAt,
          })
          .from(pass)
          .innerJoin(member, eq(member.id, pass.memberId))
          .where(and(eq(pass.seriesId, found.id), eq(pass.status, "active")))
          .orderBy(asc(member.displayName), asc(pass.purchasedAt)),
        c.var.db
          .select({ n: count() })
          .from(seriesInvitedMember)
          .where(eq(seriesInvitedMember.seriesId, found.id)),
        c.var.db
          .select({ maxGuestsPerMember: event.maxGuestsPerMember })
          .from(event)
          .where(
            and(
              eq(event.seriesId, found.id),
              ne(event.status, "cancelled"),
              gt(event.endsAt, now),
              gt(event.maxGuestsPerMember, 0),
            ),
          ),
        c.var.db.select({ status: term.status }).from(term).where(eq(term.id, found.termId)),
      ]);
      const invitedCount = inviteCountRow[0]?.n ?? 0;
      const upcomingGuestLimits = {
        eventsWithGuests: upcomingGuestRows.length,
        maxGuestLimit: upcomingGuestRows.reduce((max, r) => Math.max(max, r.maxGuestsPerMember), 0),
      };
      return c.json({
        series: {
          ...found,
          termStatus: parent?.status,
          passHolders,
          invitedCount,
          canEditAdminFields: includeRef,
          upcomingGuestLimits,
        },
      });
    },
  )

  .get(
    "/series/:id/invitations",
    requireGuard("captain-of-series", { seriesIdOf: seriesIdParam }),
    async (c) => {
      const view = await loadSeriesInvitationsView(c.var.db, c.var.clock, c.req.param("id"));
      if (!view) return c.json({ error: "not_found" }, 404);
      return c.json(view);
    },
  )

  .patch(
    "/series/:id/invitations",
    requireGuard("captain-of-series", { seriesIdOf: seriesIdParam }),
    async (c) => {
      const parsed = parseInvitationPatch(await jsonBody(c));
      if (!parsed.ok) return invalid(c, parsed.error);
      const { db, clock } = c.var;
      const actor = actorOf(c);
      const id = c.req.param("id");
      const { add, remove } = parsed.value;

      const out = await db.transaction(async (tx) => {
        const [sRow] = await tx.select().from(series).where(eq(series.id, id)).for("update");
        if (!sRow) return fail(404, "not_found");
        if (!(await canManageSeriesInTx(tx, actor, id))) return fail(403, "forbidden");
        const [parent] = await tx.select().from(term).where(eq(term.id, sRow.termId));
        if (parent?.status === "closed") return fail(409, "term_closed");

        if (add.length > 0) {
          const active = await tx
            .select({ id: member.id })
            .from(member)
            .where(and(inArray(member.id, add), eq(member.status, "active")));
          if (active.length !== add.length) {
            return fail(422, "invalid_invited_members");
          }
        }

        const now = clock.now();
        let added: string[] = [];
        if (add.length > 0) {
          const inserted = await tx
            .insert(seriesInvitedMember)
            .values(
              add.map((memberId) => ({
                seriesId: id,
                memberId,
                invitedBy: actor.id,
                createdAt: now,
              })),
            )
            .onConflictDoNothing({
              target: [seriesInvitedMember.seriesId, seriesInvitedMember.memberId],
            })
            .returning({ memberId: seriesInvitedMember.memberId });
          added = inserted.map((r) => r.memberId).sort();
        }

        let removed: string[] = [];
        if (remove.length > 0) {
          const deleted = await tx
            .delete(seriesInvitedMember)
            .where(
              and(
                eq(seriesInvitedMember.seriesId, id),
                inArray(seriesInvitedMember.memberId, remove),
              ),
            )
            .returning({ memberId: seriesInvitedMember.memberId });
          removed = deleted.map((r) => r.memberId).sort();
        }

        if (added.length > 0 || removed.length > 0) {
          await audit(
            tx,
            clock,
            {
              actorId: actor.id,
              action: "series.invitations_update",
              entity: "series",
              entityId: id,
              after: { added, removed },
            },
            crypto.randomUUID(),
          );
        }

        const view = await loadSeriesInvitationsView(tx, clock, id);
        if (!view) return fail(404, "not_found");
        return ok(view);
      });
      return out.ok ? c.json(out.value) : c.json(out.body, out.status);
    },
  )

  .patch(
    "/series/:id",
    requireGuard("captain-of-series", { seriesIdOf: seriesIdParam }),
    async (c) => {
      const parsed = parseSeriesPatch(await jsonBody(c));
      if (!parsed.ok) return invalid(c, parsed.error);
      const { db, clock } = c.var;
      const actor = actorOf(c);
      const id = c.req.param("id");

      if (actor.role !== "admin") {
        const denied = Object.keys(parsed.value).filter(
          (key) => !CAPTAIN_EDITABLE_FIELDS.includes(key as SeriesPatchField),
        );
        if (denied.length > 0) return c.json({ error: "forbidden_field", fields: denied }, 403);
      }
      const { overrideCapBelowSold, ...changes } = parsed.value;

      const out = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(series).where(eq(series.id, id)).for("update");
        if (!row) return fail(404, "not_found");
        if (!(await canManageSeriesInTx(tx, actor, id))) return fail(403, "forbidden");
        const [parent] = await tx.select().from(term).where(eq(term.id, row.termId));
        if (parent?.status === "closed") return fail(409, "term_closed");

        const nextPassPrice = changes.passPrice ?? row.passPrice;
        const nextDiscountPrice =
          changes.discountedPassPrice !== undefined
            ? changes.discountedPassPrice
            : row.discountedPassPrice;
        if (nextDiscountPrice !== null && nextDiscountPrice > nextPassPrice) {
          return fail(422, "invalid_input", {
            detail: "discountedPassPrice cannot exceed passPrice",
          });
        }

        const passCap = await currentPassCap(tx, id, changes.capacity ?? row.capacity);
        let overridden = false;
        if (changes.capacity !== undefined && passCap < row.passCap) {
          const [{ n } = { n: 0 }] = await tx
            .select({ n: count() })
            .from(pass)
            .where(and(eq(pass.seriesId, id), eq(pass.status, "active")));
          if (n > passCap) {
            if (overrideCapBelowSold !== true) {
              return fail(409, "cap_below_passes_sold", { passCap, passesSold: n });
            }
            overridden = true;
          }
        }

        await tx
          .update(series)
          .set({ ...changes, passCap })
          .where(eq(series.id, id));
        await audit(
          tx,
          clock,
          {
            actorId: actor.id,
            action: "series.update",
            entity: "series",
            entityId: id,
            before: Object.fromEntries(
              Object.keys(changes).map((key) => [key, row[key as keyof SeriesRow]]),
            ),
            after: { ...changes, passCap, ...(overridden ? { overrideCapBelowSold: true } : {}) },
          },
          crypto.randomUUID(),
        );
        return ok(await oneSeries(tx, id));
      });
      return out.ok ? c.json({ series: out.value }) : c.json(out.body, out.status);
    },
  )

  .delete(
    "/series/:id",
    requireGuard("admin"),
    idempotentDraftDelete("DELETE /api/v1/series/:id"),
    async (c) => {
      const { db, clock } = c.var;
      const actor = actorOf(c);
      const id = c.req.param("id");
      try {
        const out = await db.transaction(async (tx): Promise<Out<null>> => {
          // Match the term-opening lock order so only one operation can win.
          const [parent] = await tx
            .select({ status: term.status })
            .from(term)
            .innerJoin(series, eq(series.termId, term.id))
            .where(eq(series.id, id))
            .for("update", { of: term });
          if (!parent) return fail(404, "not_found");
          if (parent.status !== "draft") return fail(409, "series_not_deletable");

          const [row] = await tx.select().from(series).where(eq(series.id, id)).for("update");
          if (!row) return fail(404, "not_found");
          await tx.delete(event).where(and(eq(event.seriesId, id), eq(event.kind, "series")));
          await tx.delete(seriesCaptain).where(eq(seriesCaptain.seriesId, id));
          await tx.delete(seriesDiscountEligible).where(eq(seriesDiscountEligible.seriesId, id));
          await tx.delete(series).where(eq(series.id, id));
          await audit(
            tx,
            clock,
            {
              actorId: actor.id,
              action: "series.delete",
              entity: "series",
              entityId: id,
              before: row,
            },
            crypto.randomUUID(),
          );
          return ok(null);
        });
        return out.ok ? c.body(null, 204) : c.json(out.body, out.status);
      } catch (error) {
        // Foreign keys protect bookings, passes, ledger entries, and other events using the series.
        const cause = error instanceof Error ? (error.cause ?? error) : error;
        if (cause instanceof Error && "code" in cause && cause.code === "23503") {
          return c.json({ error: "series_in_use" }, 409);
        }
        throw error;
      }
    },
  )

  // Admin only: a captain cannot appoint captains, even for their own series.
  .put("/series/:id/captains", requireGuard("admin"), async (c) => {
    const parsed = parseCaptainIds(await jsonBody(c));
    if (!parsed.ok) return invalid(c, parsed.error);
    const { db, clock } = c.var;
    const actor = actorOf(c);
    const id = c.req.param("id");
    const wanted = parsed.value;

    const out = await db.transaction(async (tx) => {
      const [row] = await tx.select().from(series).where(eq(series.id, id)).for("update");
      if (!row) return fail(404, "not_found");
      if (wanted.length > 0) {
        const active = await tx
          .select({ id: member.id })
          .from(member)
          .where(and(inArray(member.id, wanted), eq(member.status, "active")));
        if (active.length !== wanted.length) return fail(422, "invalid_captains");
      }
      const before = await tx
        .select({ memberId: seriesCaptain.memberId })
        .from(seriesCaptain)
        .where(eq(seriesCaptain.seriesId, id));
      await tx.delete(seriesCaptain).where(eq(seriesCaptain.seriesId, id));
      if (wanted.length > 0) {
        await tx
          .insert(seriesCaptain)
          .values(wanted.map((memberId) => ({ seriesId: id, memberId })));
      }
      await audit(
        tx,
        clock,
        {
          actorId: actor.id,
          action: "series.captains",
          entity: "series",
          entityId: id,
          before: before.map((b) => b.memberId),
          after: wanted,
        },
        crypto.randomUUID(),
      );
      return ok(await oneSeries(tx, id));
    });
    return out.ok ? c.json({ series: out.value }) : c.json(out.body, out.status);
  })

  .put("/series/:id/discount-eligible", requireGuard("admin"), async (c) => {
    const parsed = parseMemberIds(await jsonBody(c));
    if (!parsed.ok) return invalid(c, parsed.error);
    const { db, clock } = c.var;
    const actor = actorOf(c);
    const id = c.req.param("id");
    const wanted = parsed.value;

    const out = await db.transaction(async (tx) => {
      const [row] = await tx.select().from(series).where(eq(series.id, id)).for("update");
      if (!row) return fail(404, "not_found");
      if (wanted.length > 0) {
        const active = await tx
          .select({ id: member.id })
          .from(member)
          .where(and(inArray(member.id, wanted), eq(member.status, "active")));
        if (active.length !== wanted.length) return fail(422, "invalid_discount_members");
      }
      const before = await tx
        .select({ memberId: seriesDiscountEligible.memberId })
        .from(seriesDiscountEligible)
        .where(eq(seriesDiscountEligible.seriesId, id));
      await tx.delete(seriesDiscountEligible).where(eq(seriesDiscountEligible.seriesId, id));
      if (wanted.length > 0) {
        await tx
          .insert(seriesDiscountEligible)
          .values(wanted.map((memberId) => ({ seriesId: id, memberId })));
      }
      await audit(
        tx,
        clock,
        {
          actorId: actor.id,
          action: "series.discount_eligible",
          entity: "series",
          entityId: id,
          before: before.map((b) => b.memberId),
          after: wanted,
        },
        crypto.randomUUID(),
      );
      return ok(await oneSeries(tx, id));
    });
    return out.ok ? c.json({ series: out.value }) : c.json(out.body, out.status);
  });
