import { and, eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";

import { member, seriesCaptain } from "../../../db/schema";
import type { AppEnv } from "../types";
import type { Db, Tx } from "./db/client";
import type { CurrentMember } from "./ports";

/** Live DB-backed series management check: active admin or active series captain in `tx`. */
export async function canManageSeriesInTx(
  db: Db | Tx,
  actor: CurrentMember | null,
  seriesId: string,
): Promise<boolean> {
  if (!actor || actor.status !== "active") return false;
  if (actor.role === "admin") return true;
  const [hit] = await db
    .select({ memberId: seriesCaptain.memberId })
    .from(seriesCaptain)
    .innerJoin(member, eq(member.id, seriesCaptain.memberId))
    .where(
      and(
        eq(seriesCaptain.seriesId, seriesId),
        eq(seriesCaptain.memberId, actor.id),
        eq(member.status, "active"),
      ),
    )
    .limit(1);
  return hit !== undefined;
}

/** Reads the verified actor set by `requireGuard(...)`. Throws if called on an unguarded route. */
export function requireActor(c: Context<AppEnv>): CurrentMember {
  const actor = c.var.actor;
  if (!actor) throw new Error("route reached without an actor");
  return actor;
}

export type GuardKind = "member" | "admin" | "owner-or-admin" | "captain-of-series";

export interface GuardOptions {
  /** Owner member id of the resource, for owner-or-admin. */
  ownerOf?: (c: Context) => string | null;
  /** Series id of the resource, for captain-of-series. */
  seriesIdOf?: (c: Context) => string | undefined;
  /** Resolves the current member from the request context. */
  actorOf?: (c: Context) => CurrentMember | null;
  /** Lets inactive (exited) members through, for their own Money and attendance (PLAN §6.7). */
  allowInactive?: boolean;
}

/** Marker stored on the handler so the route-guard test can see that a guard is declared. */
export const GUARD_MARK = Symbol.for("bolt-club-hq.guard");

/**
 * Permission middleware (PLAN §5.2 invariant 7 and §13 matrix). Responses:
 * 401 without an actor, 403 when the actor lacks the role, 200 otherwise.
 * Pending and erased members never pass; inactive members pass only with allowInactive.
 */
export function requireGuard(kind: GuardKind, options: GuardOptions = {}): MiddlewareHandler {
  const handler: MiddlewareHandler = async (c, next) => {
    const actor = options.actorOf
      ? options.actorOf(c)
      : (c.get("actor" as never) as CurrentMember | null);
    if (!actor) return c.json({ error: "unauthenticated" }, 401);
    const statusOk =
      actor.status === "active" || (options.allowInactive === true && actor.status === "inactive");
    if (!statusOk) return c.json({ error: "forbidden" }, 403);

    const isAdmin = actor.role === "admin";
    const allowed = await (async () => {
      switch (kind) {
        case "member":
          return true;
        case "admin":
          return isAdmin;
        case "owner-or-admin":
          return isAdmin || (options.ownerOf?.(c) ?? null) === actor.id;
        case "captain-of-series": {
          if (isAdmin) return true;
          const seriesId = options.seriesIdOf?.(c);
          if (seriesId === undefined) return false;
          const db = c.get("db" as never) as Db | undefined;
          if (db) return canManageSeriesInTx(db, actor, seriesId);
          return actor.seriesIds.includes(seriesId);
        }
      }
    })();

    if (!allowed) return c.json({ error: "forbidden" }, 403);
    await next();
  };
  Object.defineProperty(handler, GUARD_MARK, { value: kind });
  return handler;
}

interface RouteLike {
  method: string;
  path: string;
  handler: unknown;
  // Hono also includes middleware entries in app.routes; those share the same handler chain.
}

/**
 * Lists `/api/v1` routes whose handler chain declares no guard. Hono stores each
 * middleware as its own route entry with method "ALL" or the verb, so a route
 * is guarded when any middleware on the same path carries GUARD_MARK.
 */
export function unguardedRoutes(routes: readonly RouteLike[]): RouteLike[] {
  const guarded = new Set(
    routes
      .filter((route) => hasGuard(route.handler))
      .map((route) => `${route.method} ${route.path}`),
  );
  return routes.filter(
    (route) =>
      route.path.startsWith("/api/v1") &&
      route.method !== "ALL" &&
      !guarded.has(`${route.method} ${route.path}`),
  );
}

function hasGuard(handler: unknown): boolean {
  return typeof handler === "function" && GUARD_MARK in handler;
}
