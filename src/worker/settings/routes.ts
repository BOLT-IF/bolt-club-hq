import { eq } from "drizzle-orm";
import { Hono } from "hono";

import { clubSettings } from "../../../db/schema";
import { audit } from "../core/audit";
import { contextMiddleware } from "../core/context";
import type { Db, Tx } from "../core/db/client";
import { requireGuard } from "../core/permissions";
import type { AppEnv } from "../types";
import { DEFAULT_SETTINGS, toPublicSettings, type ClubSettingsValue } from "./model";
import { validateSettingsInput, type FieldErrors } from "./validation";

/** The settings table holds one row, id 1 (db/schema/club.ts). */
const SINGLETON_ID = 1;

class ValidationRefused extends Error {
  constructor(readonly errors: FieldErrors) {
    super("validation");
  }
}

function parseBank(raw: string | null): ClubSettingsValue["bank"] {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ClubSettingsValue["bank"];
  } catch {
    return null;
  }
}

/** jsonb columns come back untyped; null means "never set". */
function orElse<T>(value: unknown, fallback: T): T {
  return value === null || value === undefined ? fallback : (value as T);
}

async function loadSettings(db: Db | Tx, forUpdate = false): Promise<ClubSettingsValue> {
  const base = db.select().from(clubSettings).where(eq(clubSettings.id, SINGLETON_ID));
  const [row] = forUpdate ? await base.for("update") : await base;
  if (!row) return DEFAULT_SETTINGS;
  return {
    clubName: row.clubName,
    bank: parseBank(row.bankDetails),
    paymentInstructions: row.paymentInstructions,
    quietHours: orElse<ClubSettingsValue["quietHours"]>(row.quietHours, null),
    autoPromoteCutoffMin: row.autoPromoteCutoffMin,
    clubFeeFallSek: row.clubFeeFallSek,
    clubFeeSpringSek: row.clubFeeSpringSek,
    defaults: orElse<ClubSettingsValue["defaults"]>(row.defaults, {}),
    accountCodes: orElse<ClubSettingsValue["accountCodes"]>(row.accountingAccountCodes, {}),
    rosterAppUrl: row.rosterAppUrl,
    receipt: {
      orgName: row.receiptOrgName,
      orgNr: row.receiptOrgNr,
      addressLine1: row.receiptAddressLine1,
      addressLine2: row.receiptAddressLine2,
      email: row.receiptEmail,
      reference: row.receiptReference,
    },
  };
}

/**
 * Club settings (S2.3). `/admin/settings` is admin only. `/settings/public` is the member-visible
 * subset; it is a guarded route here, not part of the anonymous `/config` (DECISIONS 2026-11-24).
 *
 * The context middleware is scoped to this area's own two paths. `use("*")` would leak onto every
 * route mounted after this sub-app at /api/v1 (other areas, /config, /probe).
 */
export default new Hono<AppEnv>()
  .use("/admin/settings", contextMiddleware())
  .use("/settings/public", contextMiddleware())
  .get("/admin/settings", requireGuard("admin"), async (c) => c.json(await loadSettings(c.var.db)))
  .put("/admin/settings", requireGuard("admin"), async (c) => {
    const raw: unknown = await c.req.json().catch(() => undefined);
    const actorId = c.var.actor?.id ?? null;
    try {
      const saved = await c.var.db.transaction(async (tx) => {
        // Ensure singleton row exists and lock it before merging partial `receipt` fields so
        // concurrent PUTs (including first-ever saves) serialize cleanly; validation failure
        // throws ValidationRefused to roll back any placeholder insert.
        const inserted = await tx
          .insert(clubSettings)
          .values({ id: SINGLETON_ID, clubName: DEFAULT_SETTINGS.clubName })
          .onConflictDoNothing()
          .returning({ id: clubSettings.id });
        const before = inserted.length > 0 ? DEFAULT_SETTINGS : await loadSettings(tx, true);
        const parsed = validateSettingsInput(raw, before.receipt);
        if (!parsed.ok) throw new ValidationRefused(parsed.errors);
        const next = parsed.value;
        const values = {
          clubName: next.clubName,
          bankDetails: next.bank ? JSON.stringify(next.bank) : null,
          paymentInstructions: next.paymentInstructions,
          quietHours: next.quietHours,
          autoPromoteCutoffMin: next.autoPromoteCutoffMin,
          clubFeeFallSek: next.clubFeeFallSek,
          clubFeeSpringSek: next.clubFeeSpringSek,
          defaults: next.defaults,
          accountingAccountCodes: next.accountCodes,
          rosterAppUrl: next.rosterAppUrl,
          receiptOrgName: next.receipt.orgName,
          receiptOrgNr: next.receipt.orgNr,
          receiptAddressLine1: next.receipt.addressLine1,
          receiptAddressLine2: next.receipt.addressLine2,
          receiptEmail: next.receipt.email,
          receiptReference: next.receipt.reference,
        };
        await tx
          .insert(clubSettings)
          .values({ id: SINGLETON_ID, ...values })
          .onConflictDoUpdate({ target: clubSettings.id, set: values });
        await audit(
          tx,
          c.var.clock,
          {
            actorId,
            action: "settings.update",
            entity: "club_settings",
            entityId: String(SINGLETON_ID),
            before,
            after: next,
          },
          crypto.randomUUID(),
        );
        return next;
      });
      return c.json(saved);
    } catch (error) {
      if (error instanceof ValidationRefused) {
        return c.json({ error: "validation", fields: error.errors }, 400);
      }
      throw error;
    }
  })
  // allowInactive: exited members still need bank details to settle a balance (PLAN §6.7).
  .get("/settings/public", requireGuard("member", { allowInactive: true }), async (c) =>
    c.json(toPublicSettings(await loadSettings(c.var.db))),
  );
