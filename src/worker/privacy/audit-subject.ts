import { and, eq, inArray, sql } from "drizzle-orm";

import { auditLog } from "../../../db/schema";

export const rosterAuditActions = [
  "event.roster_add",
  "event.roster_add_guest",
  "event.roster_correction",
  "event.roster_remove",
  "event.roster_remove_guest",
];

export function rosterAuditFor(memberId: string) {
  return and(
    eq(auditLog.entity, "event"),
    inArray(auditLog.action, rosterAuditActions),
    sql`CASE WHEN pg_input_is_valid(${auditLog.after}, 'jsonb') THEN (${auditLog.after}::jsonb->>'beneficiaryMemberId') = ${memberId} ELSE FALSE END`,
  );
}
