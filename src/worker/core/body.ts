import type { Context } from "hono";

/**
 * Reads an optional JSON body. An empty body is `{}` (callers treat it as "no fields");
 * a malformed body is `null` so the route can answer `400 invalid_body` instead of
 * silently acting on defaults (e.g. cancelling every guest on a truncated PUT).
 */
export async function readOptionalJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
