import { and, eq } from "drizzle-orm";

import { member } from "../../../db/schema";
import type { Tx } from "../core/db/client";

/** Call after taking the event lock, in the same transaction as the cancellation. */
export async function lockMatchingDeactivation(tx: Tx, memberId: string, leftAt: Date) {
  const [inactive] = await tx
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.id, memberId), eq(member.status, "inactive"), eq(member.leftAt, leftAt)))
    .for("no key update");
  return inactive !== undefined;
}
