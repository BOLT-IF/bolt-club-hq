import { and, asc, eq } from "drizzle-orm";

import { member, seriesCaptain } from "../../../db/schema";
import type { Db, Tx } from "../core/db/client";
import type { EventRow } from "./model";

export async function resolveEventContactNames(
  db: Db | Tx,
  event: Pick<EventRow, "seriesId" | "createdBy">,
  options: { adminFallback?: boolean } = {},
): Promise<string[]> {
  if (event.seriesId !== null) {
    const captains = await db
      .select({ displayName: member.displayName })
      .from(seriesCaptain)
      .innerJoin(member, eq(member.id, seriesCaptain.memberId))
      .where(and(eq(seriesCaptain.seriesId, event.seriesId), eq(member.status, "active")))
      .orderBy(asc(member.displayName), asc(member.id));
    if (captains.length > 0) return captains.map((captain) => captain.displayName);
  }

  const [creator] = await db
    .select({ displayName: member.displayName })
    .from(member)
    .where(and(eq(member.id, event.createdBy), eq(member.status, "active")));
  if (creator) return [creator.displayName];
  if (!options.adminFallback) return [];

  const [admin] = await db
    .select({ displayName: member.displayName })
    .from(member)
    .where(and(eq(member.role, "admin"), eq(member.status, "active")))
    .orderBy(asc(member.displayName), asc(member.id))
    .limit(1);
  return [admin?.displayName ?? "a club admin"];
}
