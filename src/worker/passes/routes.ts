import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { LedgerError, MAX_AMOUNT_SEK } from "../../domain/ledger";
import type { BulkPassAssignment, PassAssignmentCharge } from "../../domain/pass-assignment";
import { contextMiddleware } from "../core/context";
import { idempotent as createIdempotent } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import { LEDGER_ERROR_STATUS } from "../ledger/admin-routes";
import type { AppEnv } from "../types";
import { assignPassesInBulk, listAssignablePasses, previewBulkPassAssignment } from "./bulk";
import {
  issuePass,
  listAdminPasses,
  listOffersAndPasses,
  previewPassRevocation,
  revokePass,
  type ServiceOut,
} from "./model";

const NOTE_MAX = 500;

const actorOf = requireActor;
const context = contextMiddleware();
const idempotent = createIdempotent((c) => `${c.req.method} ${c.req.path}`);

async function jsonObject(
  c: Context,
  opts: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  const text = await c.req.text();
  if (text.trim() === "" && opts.allowEmpty) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function run<T>(
  c: Context<AppEnv>,
  successStatus: ContentfulStatusCode,
  fn: () => Promise<ServiceOut<T>>,
): Promise<Response> {
  try {
    const out = await fn();
    return out.ok ? c.json(out.value, successStatus) : c.json(out.body, out.status);
  } catch (error) {
    if (error instanceof LedgerError) {
      return c.json({ error: error.code }, LEDGER_ERROR_STATUS[error.code]);
    }
    throw error;
  }
}

function parsePurchaseBody(
  raw: Record<string, unknown> | null,
): { ok: true; seriesId: string } | { ok: false; error: string } {
  if (!raw) return { ok: false, error: "invalid_body" };
  const unknown = Object.keys(raw).find((k) => k !== "seriesId" && k !== "acceptedTerms");
  if (unknown) return { ok: false, error: "invalid_body" };
  if (typeof raw.seriesId !== "string" || raw.seriesId.trim() === "") {
    return { ok: false, error: "invalid_body" };
  }
  if (raw.acceptedTerms !== undefined && raw.acceptedTerms !== true) {
    return { ok: false, error: "terms_not_accepted" };
  }
  return { ok: true, seriesId: raw.seriesId.trim() };
}

function parseAdminGrantBody(
  raw: Record<string, unknown> | null,
):
  | { ok: true; memberId: string; seriesId: string; priceSek?: number }
  | { ok: false; error: string } {
  if (!raw) return { ok: false, error: "invalid_body" };
  const unknown = Object.keys(raw).find(
    (k) => k !== "memberId" && k !== "seriesId" && k !== "priceSek",
  );
  if (unknown) return { ok: false, error: "invalid_body" };
  if (
    typeof raw.memberId !== "string" ||
    raw.memberId.trim() === "" ||
    typeof raw.seriesId !== "string" ||
    raw.seriesId.trim() === ""
  ) {
    return { ok: false, error: "invalid_body" };
  }
  if (raw.priceSek !== undefined) {
    if (
      typeof raw.priceSek !== "number" ||
      !Number.isSafeInteger(raw.priceSek) ||
      raw.priceSek < 0 ||
      raw.priceSek > MAX_AMOUNT_SEK
    ) {
      return { ok: false, error: "invalid_amount" };
    }
    return {
      ok: true,
      memberId: raw.memberId.trim(),
      seriesId: raw.seriesId.trim(),
      priceSek: raw.priceSek,
    };
  }
  return { ok: true, memberId: raw.memberId.trim(), seriesId: raw.seriesId.trim() };
}

function parseBulkAssignment(raw: Record<string, unknown> | null): BulkPassAssignment | null {
  if (
    !raw ||
    Object.keys(raw).some(
      (key) => key !== "seriesId" && key !== "eventsCovered" && key !== "assignments",
    )
  )
    return null;
  const { seriesId, eventsCovered, assignments } = raw;
  if (
    typeof seriesId !== "string" ||
    !seriesId.trim() ||
    typeof eventsCovered !== "number" ||
    !Number.isSafeInteger(eventsCovered) ||
    eventsCovered < 1 ||
    !Array.isArray(assignments) ||
    assignments.length < 1 ||
    assignments.length > 1000
  )
    return null;
  const charges: PassAssignmentCharge[] = [];
  const ids = new Set<string>();
  for (const assignment of assignments as unknown[]) {
    if (
      !assignment ||
      typeof assignment !== "object" ||
      Array.isArray(assignment) ||
      Object.keys(assignment).some(
        (key) => key !== "memberId" && key !== "passPriceSek" && key !== "clubFeeSek",
      )
    )
      return null;
    const { memberId, passPriceSek, clubFeeSek } = assignment as Record<string, unknown>;
    if (
      typeof memberId !== "string" ||
      !memberId.trim() ||
      ids.has(memberId.trim()) ||
      !isQuotedAmount(passPriceSek) ||
      !isQuotedAmount(clubFeeSek)
    )
      return null;
    ids.add(memberId.trim());
    charges.push({ memberId: memberId.trim(), passPriceSek, clubFeeSek });
  }
  return { seriesId: seriesId.trim(), eventsCovered, assignments: charges };
}

function isQuotedAmount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_AMOUNT_SEK
  );
}

function parseRevokeBody(
  raw: Record<string, unknown> | null,
): { ok: true; note?: string } | { ok: false; error: string } {
  if (!raw) return { ok: false, error: "invalid_body" };
  const unknown = Object.keys(raw).find((k) => k !== "note");
  if (unknown) return { ok: false, error: "invalid_body" };
  if (raw.note === undefined) return { ok: true };
  if (typeof raw.note !== "string" || raw.note.length > NOTE_MAX) {
    return { ok: false, error: "invalid_body" };
  }
  return { ok: true, note: raw.note };
}

/**
 * Season passes (S5.3, PLAN §6.5, §11.6): prorated offers, cap-enforced purchase,
 * admin grants, and unpaid-pass revocation. No refund path exists.
 * Context is attached per route so it never runs on other areas mounted at /api/v1.
 */
export default new Hono<AppEnv>()
  .get("/passes/offers", context, requireGuard("member"), async (c) => {
    const data = await listOffersAndPasses(c.var.db, actorOf(c), c.var.clock);
    return c.json(data);
  })

  .post("/passes", context, requireGuard("member"), idempotent, async (c) => {
    const parsed = parsePurchaseBody(await jsonObject(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const actor = actorOf(c);
    return run(c, 201, () =>
      issuePass(c.var.db, c.var.clock, {
        seriesId: parsed.seriesId,
        memberId: actor.id,
        actorId: actor.id,
      }),
    );
  })

  .get("/admin/passes", context, requireGuard("admin"), async (c) => {
    return c.json(await listAdminPasses(c.var.db, c.var.clock));
  })

  .get("/admin/passes/offers", context, requireGuard("admin"), async (c) => {
    const memberId = c.req.query("memberId")?.trim();
    if (!memberId) return c.json({ error: "invalid_member_id" }, 400);
    const data = await listOffersAndPasses(c.var.db, memberId, c.var.clock, {
      includeRestricted: true,
    });
    return c.json(data);
  })

  .get("/admin/passes/assignable", context, requireGuard("admin"), async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ offers: await listAssignablePasses(c.var.db, c.var.clock, actorOf(c)) });
  })

  .get("/admin/passes/assignable/:seriesId", context, requireGuard("admin"), async (c) => {
    c.header("Cache-Control", "no-store");
    return run(c, 200, () =>
      previewBulkPassAssignment(c.var.db, c.var.clock, actorOf(c), c.req.param("seriesId")),
    );
  })

  .post("/admin/passes/bulk", context, requireGuard("admin"), idempotent, async (c) => {
    const input = parseBulkAssignment(await jsonObject(c));
    if (!input) return c.json({ error: "invalid_body" }, 400);
    return run(c, 201, () => assignPassesInBulk(c.var.db, c.var.clock, actorOf(c), input));
  })

  .post("/admin/passes", context, requireGuard("admin"), idempotent, async (c) => {
    const parsed = parseAdminGrantBody(await jsonObject(c));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const actor = actorOf(c);
    return run(c, 201, () =>
      issuePass(c.var.db, c.var.clock, {
        seriesId: parsed.seriesId,
        memberId: parsed.memberId,
        actorId: actor.id,
        grant: {
          actor,
          ...(parsed.priceSek !== undefined ? { customPriceSek: parsed.priceSek } : {}),
        },
      }),
    );
  })

  // Lazily closes any overdue unclosed events in the pass's series first (matching close-on-read)
  // so preview matches revocation consequences exactly; never cache the result.
  .get("/admin/passes/:id/revoke-preview", context, requireGuard("admin"), async (c) => {
    c.header("Cache-Control", "no-store");
    return run(c, 200, () =>
      previewPassRevocation(c.var.db, c.var.clock, { passId: c.req.param("id") }),
    );
  })

  .post("/admin/passes/:id/revoke", context, requireGuard("admin"), idempotent, async (c) => {
    const parsed = parseRevokeBody(await jsonObject(c, { allowEmpty: true }));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const actor = actorOf(c);
    return run(c, 200, () =>
      revokePass(c.var.db, c.var.clock, {
        passId: c.req.param("id"),
        actor,
        ...(parsed.note !== undefined ? { note: parsed.note } : {}),
      }),
    );
  });
