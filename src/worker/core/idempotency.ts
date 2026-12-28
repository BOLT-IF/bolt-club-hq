import type { Context, MiddlewareHandler } from "hono";
import { and, eq } from "drizzle-orm";

import { idempotencyRecord } from "../../../db/schema";
import type { AppEnv } from "../types";
import { systemClock, type Clock } from "./clock";
import type { Db } from "./db/client";
import { requireActor } from "./permissions";

/** Standard per-request idempotency middleware for guarded routes using `c.var.db` and `c.var.actor`. */
export function idempotent(
  route: string | ((c: Context<AppEnv>) => string),
  options: ResponseOptions<Context<AppEnv>> = {},
): MiddlewareHandler<AppEnv> {
  return (c, next) =>
    idempotencyKeyMiddleware({
      ...(options as ResponseOptions<Parameters<MiddlewareHandler>[0]>),
      db: c.var.db,
      clock: c.var.clock,
      route: typeof route === "function" ? route(c) : route,
      actorOf: () => requireActor(c).id,
    })(c, next);
}

/**
 * Optional response handling (review of #234). Every option defaults to the original
 * behaviour, so routes that pass none are unchanged.
 */
export interface ResponseOptions<C> {
  /**
   * Store and replay 4xx answers (default true). False releases the claim on a 4xx, like a
   * 5xx, so the same key can run again once the problem is fixed.
   */
  cacheClientErrors?: boolean;
  /** What to store for a kept answer (default: the response body as text). */
  storeResponse?: (res: Response) => Promise<string>;
  /**
   * Builds a replay from the stored text (default: the stored body and status as they are).
   * Return null to fall back to the default. The replay is marked `Idempotent-Replayed`.
   */
  replayResponse?: (c: C, stored: string, status: number) => Promise<Response | null>;
}

export interface IdempotencyOptions extends ResponseOptions<Parameters<MiddlewareHandler>[0]> {
  db: Db;
  /** Clock used for claim `createdAt` timestamps (defaults to `systemClock`). */
  clock?: Clock;
  /** Route label stored with the record, e.g. "POST /api/v1/ledger". */
  route: string;
  /** Resolves the acting member id from the request context. */
  actorOf: (c: Parameters<MiddlewareHandler>[0]) => string;
}

const HEADER = "Idempotency-Key";
const MAX_KEY_LENGTH = 255;
/** Internal response header telling the middleware to release the claim instead of caching it. */
export const SKIP_IDEMPOTENCY_STORE_HEADER = "X-Internal-Idempotency-Skip-Store";

/**
 * Requires an `Idempotency-Key` header on money and RSVP POSTs (PLAN §5.2 invariant 2).
 *
 * Claim first, then run: the request inserts a claim for (key, actor, route, requestHash)
 * with ON CONFLICT DO NOTHING. Only the request whose insert lands runs the handler,
 * so concurrent duplicates (a double-tap) can never run it twice. The others replay
 * the stored response if `requestHash` matches, or get 409 on payload mismatch or
 * while the first is still running. A handler that throws or returns 5xx releases the claim.
 * `ResponseOptions` can also release on 4xx, store a locator instead of the body, and rebuild
 * a replay from it (receipts: no PII in `idempotency_record`, no stale snapshots).
 */
export function idempotencyKeyMiddleware(options: IdempotencyOptions): MiddlewareHandler {
  const clock = options.clock ?? systemClock;
  return async (c, next) => {
    const key = c.req.header(HEADER);
    if (!key) {
      return c.json({ error: "idempotency_key_required", header: HEADER }, 400);
    }
    if (key.trim().length === 0 || key.length > MAX_KEY_LENGTH) {
      return c.json({ error: "invalid_idempotency_key", header: HEADER }, 400);
    }
    const actorId = options.actorOf(c);
    const rawBody = await c.req.raw.clone().text();
    const requestHash = await sha256(`${c.req.method}\n${c.req.path}\n${rawBody}`);
    const match = and(
      eq(idempotencyRecord.key, key),
      eq(idempotencyRecord.actorId, actorId),
      eq(idempotencyRecord.route, options.route),
    );

    const claimed = await options.db
      .insert(idempotencyRecord)
      .values({
        key,
        actorId,
        route: options.route,
        requestHash,
        createdAt: clock.now(),
      })
      .onConflictDoNothing()
      .returning({ key: idempotencyRecord.key });

    if (claimed.length === 0) {
      const [existing] = await options.db.select().from(idempotencyRecord).where(match).limit(1);
      if (existing?.requestHash != null && existing.requestHash !== requestHash) {
        return c.json({ error: "idempotency_key_payload_mismatch", header: HEADER }, 409);
      }
      if (existing?.responseBody != null) {
        const status = existing.responseStatus ?? 200;
        const rebuilt = await options.replayResponse?.(c, existing.responseBody, status);
        if (rebuilt) {
          const replayed = new Response(rebuilt.body, rebuilt);
          replayed.headers.set("Idempotent-Replayed", "true");
          return replayed;
        }
        return new Response(existing.responseBody, {
          status,
          headers: { "Content-Type": "application/json", "Idempotent-Replayed": "true" },
        });
      }
      return c.json({ error: "idempotency_key_in_progress", header: HEADER }, 409);
    }

    const release = () => options.db.delete(idempotencyRecord).where(match);
    try {
      await next();
    } catch (error) {
      await release();
      throw error;
    }

    // Hono catches handler errors itself and sets c.error and a 500 response.
    if (c.error !== undefined || c.res.status >= 500) {
      await release();
      return;
    }
    // Opt-in: a refused request (4xx) is not kept, so the key can retry after a fix.
    if (options.cacheClientErrors === false && c.res.status >= 400) {
      await release();
      return;
    }
    // Replays answered from the domain DB after a lost record must not store the retry's hash.
    if (c.res.headers.has(SKIP_IDEMPOTENCY_STORE_HEADER)) {
      c.res.headers.delete(SKIP_IDEMPOTENCY_STORE_HEADER);
      await release();
      return;
    }

    try {
      const body = options.storeResponse
        ? await options.storeResponse(c.res.clone())
        : await c.res.clone().text();
      await options.db
        .update(idempotencyRecord)
        .set({ responseBody: body, responseStatus: c.res.status })
        .where(match);
    } catch (error) {
      await release().catch(() => undefined);
      throw error;
    }
  };
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
