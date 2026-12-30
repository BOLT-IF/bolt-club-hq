import { and, asc, eq } from "drizzle-orm";

import { member } from "../../../db/schema";
import type { Tx } from "../core/db/client";

/**
 * Locks every active admin in id order, so two concurrent demotions serialise. After the wait
 * Postgres re-checks the predicate, so a row the first transaction demoted drops out.
 */
export async function lockActiveAdmins(tx: Tx): Promise<string[]> {
  const rows = await tx
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.role, "admin"), eq(member.status, "active")))
    .orderBy(asc(member.id))
    .for("update");
  return rows.map((r) => r.id);
}

export const isLastAdmin = (
  admins: readonly string[],
  target: Pick<typeof member.$inferSelect, "id" | "role" | "status">,
): boolean =>
  target.role === "admin" &&
  target.status === "active" &&
  admins.length === 1 &&
  admins[0] === target.id;
