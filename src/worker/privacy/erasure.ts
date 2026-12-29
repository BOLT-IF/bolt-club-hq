import { and, asc, eq, inArray, like, or, sql } from "drizzle-orm";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  auditLog,
  bookingAction,
  eventEligibleMember,
  guest,
  idempotencyRecord,
  joinRequest,
  member,
  notification,
  notificationPref,
  outboundPush,
  paymentClaim,
  pushSubscription,
  receipt,
  seriesCaptain,
  seriesDiscountEligible,
  seriesInvitedMember,
} from "../../../db/schema";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import type { CurrentMember } from "../core/ports";
import { createLedgerService } from "../ledger/service";
import { getRsvpCancel } from "../members/rsvp-cancel";
import { ClerkDeleteError, getClerkErase } from "./clerk";

type MemberRow = typeof member.$inferSelect;

export const formerMemberName = (id: string) => `Former member #${id}`;
export const erasedClerkId = (id: string) => `erased:${id}`;
export const erasedPaymentRef = (id: string) => `ERASED-${id}`;

class EraseRefused extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly body: { error: string; balanceSek?: number },
  ) {
    super(body.error);
  }
}

const erasedView = (m: Pick<MemberRow, "id" | "status" | "displayName">) => ({
  id: m.id,
  status: m.status,
  displayName: m.displayName,
});

function pseudonymizeValue(value: unknown, memberId: string, redactNote = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => pseudonymizeValue(item, memberId, redactNote));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      if (key === "displayName" || key === "payerName") out[key] = formerMemberName(memberId);
      else if (key === "email" || key === "rosterName" || key === "clerkUserId") out[key] = null;
      else if (key === "paymentRef") out[key] = erasedPaymentRef(memberId);
      else if (key === "guestName") out[key] = "Guest";
      else if (key === "note" && redactNote) out[key] = "[redacted]";
      else out[key] = pseudonymizeValue(val, memberId, redactNote);
    }
    return out;
  }
  return value;
}

function pseudonymizeAuditJson(
  raw: string | null,
  memberId: string,
  redactInvalid: boolean,
  redactNote = false,
): string | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(pseudonymizeValue(parsed, memberId, redactNote));
  } catch {
    return redactInvalid ? "[redacted]" : raw;
  }
}

async function lockActiveAdmins(tx: Tx): Promise<string[]> {
  const rows = await tx
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.role, "admin"), eq(member.status, "active")))
    .orderBy(asc(member.id))
    .for("update");
  return rows.map((r) => r.id);
}

function isLastAdmin(admins: string[], target: MemberRow): boolean {
  return (
    target.role === "admin" &&
    target.status === "active" &&
    admins.length === 1 &&
    admins[0] === target.id
  );
}

export type EraseResult =
  | {
      ok: true;
      member: { id: string; status: MemberRow["status"]; displayName: string };
    }
  | { ok: false; status: ContentfulStatusCode; body: Record<string, unknown> };

/**
 * Erases a member under GDPR (PLAN §16):
 * - Requires zero ledger balance (returns 409 otherwise; settle or waive first).
 * - Protects the last active admin (409 `last_admin`).
 * - Strips PII from `member`, deletes push subscriptions, notification prefs, captaincies,
 *   join requests, idempotency cache, and the member's own notifications; scrubs guest names
 *   to "Guest" and payment-claim notes; pseudonymizes audit JSON; keeps `ledger_entry` intact.
 * - Deletes the Clerk user via the Clerk API inside the transaction boundary so a Clerk
 *   failure rolls back the DB erasure cleanly.
 */
export async function eraseMember(
  db: Db,
  clock: Clock,
  env: Cloudflare.Env,
  input: { targetId: string; actor: CurrentMember },
): Promise<EraseResult> {
  const { targetId, actor } = input;
  const now = clock.now();

  try {
    const outcome = await db.transaction(async (tx) => {
      const admins = await lockActiveAdmins(tx);
      const [before] = await tx.select().from(member).where(eq(member.id, targetId)).for("update");
      if (!before) throw new EraseRefused(404, { error: "not_found" });
      if (before.status === "erased") {
        // Re-run post-commit cancelFutureRsvps on retry in case an earlier attempt failed after commit.
        return {
          member: erasedView(before),
          cancelFuture: true,
          cancelAt: before.leftAt ?? now,
        };
      }
      if (isLastAdmin(admins, before)) throw new EraseRefused(409, { error: "last_admin" });

      const balanceSek = await createLedgerService({ db: tx, clock }).balance(targetId);
      if (balanceSek !== 0) {
        throw new EraseRefused(409, { error: "nonzero_balance", balanceSek });
      }

      const formerName = formerMemberName(targetId);
      const leftAt = before.leftAt ?? now;
      const cancelFuture = before.status === "active" || before.status === "pending";

      await tx.delete(pushSubscription).where(eq(pushSubscription.memberId, targetId));
      await tx.delete(notificationPref).where(eq(notificationPref.memberId, targetId));
      await tx.delete(seriesCaptain).where(eq(seriesCaptain.memberId, targetId));
      await tx.delete(seriesDiscountEligible).where(eq(seriesDiscountEligible.memberId, targetId));
      await tx.delete(seriesInvitedMember).where(eq(seriesInvitedMember.memberId, targetId));
      await tx
        .update(seriesInvitedMember)
        .set({ invitedBy: null })
        .where(eq(seriesInvitedMember.invitedBy, targetId));
      await tx.delete(eventEligibleMember).where(eq(eventEligibleMember.memberId, targetId));
      await tx.delete(idempotencyRecord).where(eq(idempotencyRecord.actorId, targetId));
      await tx.delete(bookingAction).where(eq(bookingAction.actorId, targetId));

      await tx.update(guest).set({ name: "Guest" }).where(eq(guest.hostMemberId, targetId));

      await tx.update(paymentClaim).set({ note: null }).where(eq(paymentClaim.memberId, targetId));

      const memberJoinRequests = await tx
        .select({ id: joinRequest.id })
        .from(joinRequest)
        .where(eq(joinRequest.memberId, targetId));
      const rejectedJoinAudits = await tx
        .select({ entity: auditLog.entity, entityId: auditLog.entityId, before: auditLog.before })
        .from(auditLog)
        .where(
          or(
            and(
              eq(auditLog.entity, "member"),
              eq(auditLog.entityId, targetId),
              eq(auditLog.action, "join_request.reject"),
            ),
            and(eq(auditLog.actorId, targetId), eq(auditLog.entity, "join_request")),
          ),
        );
      const joinRequestIdSet = new Set(memberJoinRequests.map((jr) => jr.id));
      for (const row of rejectedJoinAudits) {
        if (row.entity === "join_request") {
          joinRequestIdSet.add(row.entityId);
        } else if (row.before) {
          try {
            const parsed = JSON.parse(row.before) as { joinRequestId?: unknown };
            if (typeof parsed.joinRequestId === "string") {
              joinRequestIdSet.add(parsed.joinRequestId);
            }
          } catch {
            // ignore non-JSON
          }
        }
      }
      const joinRequestIds = [...joinRequestIdSet];
      for (const jrId of joinRequestIds) {
        await tx
          .update(notification)
          .set({ body: `${formerName} asked to join the club.` })
          .where(like(notification.idempotencyKey, `join-request:${jrId}:%`));
      }
      if (memberJoinRequests.length > 0) {
        await tx.delete(joinRequest).where(eq(joinRequest.memberId, targetId));
      }

      const memberNotifications = await tx
        .select({ id: notification.id })
        .from(notification)
        .where(eq(notification.memberId, targetId));
      const notificationIds = memberNotifications.map((n) => n.id);
      if (notificationIds.length > 0) {
        await tx.delete(outboundPush).where(inArray(outboundPush.notificationId, notificationIds));
        await tx.delete(notification).where(eq(notification.memberId, targetId));
      }

      if (before.displayName.length > 0) {
        const scrubContactListSuffix = (
          body: string,
          targetName: string,
          replacement: string,
          suffixes: readonly string[],
        ): string => {
          const contactIdx = body.lastIndexOf("Contact ");
          if (contactIdx === -1) return body;
          const afterContact = body.slice(contactIdx + "Contact ".length);
          const matchedSuffix = suffixes.find((s) => afterContact.endsWith(s));
          if (!matchedSuffix) return body;
          const namesPart = afterContact.slice(0, afterContact.length - matchedSuffix.length);
          const nextNames = namesPart
            .split(", ")
            .map((part) => (part === targetName ? replacement : part))
            .join(", ");
          if (nextNames === namesPart) return body;
          return `${body.slice(0, contactIdx + "Contact ".length)}${nextNames}${matchedSuffix}`;
        };

        const contactNotifs = await tx
          .select({
            id: notification.id,
            body: notification.body,
            idempotencyKey: notification.idempotencyKey,
          })
          .from(notification)
          .where(
            or(
              like(notification.idempotencyKey, "org-add-guest-notify:%"),
              like(notification.idempotencyKey, "event-change-notify:%"),
            ),
          );
        const actorPrefix = `${before.displayName} added guest `;
        for (const n of contactNotifs) {
          let nextBody = n.body;
          if (n.idempotencyKey.startsWith("org-add-guest-notify:")) {
            if (nextBody.startsWith(actorPrefix)) {
              nextBody = `${formerName} added guest ${nextBody.slice(actorPrefix.length)}`;
            }
            nextBody = scrubContactListSuffix(nextBody, before.displayName, formerName, [
              " if this needs correction.",
            ]);
          } else {
            nextBody = scrubContactListSuffix(nextBody, before.displayName, formerName, [
              " to cancel your guest or if you need help.",
              " if you need help.",
              " to cancel.",
            ]);
          }
          if (nextBody !== n.body) {
            await tx.update(notification).set({ body: nextBody }).where(eq(notification.id, n.id));
          }
        }
      }

      const memberReceipts = await tx
        .select({ id: receipt.id })
        .from(receipt)
        .where(eq(receipt.memberId, targetId));
      const receiptIds = memberReceipts.map((r) => r.id);
      const rosterNoteActions = [
        "event.roster_add_guest",
        "event.roster_correction",
        "event.roster_remove",
        "event.roster_remove_guest",
      ];
      const auditConditions = [
        and(eq(auditLog.entity, "member"), eq(auditLog.entityId, targetId)),
        eq(auditLog.actorId, targetId),
        and(
          eq(auditLog.entity, "event"),
          inArray(auditLog.action, rosterNoteActions),
          sql`CASE WHEN ${auditLog.after} IS NOT NULL AND ${auditLog.after} LIKE '{%' THEN (${auditLog.after}::jsonb->>'beneficiaryMemberId') = ${targetId} ELSE FALSE END`,
        ),
      ];
      if (joinRequestIds.length > 0) {
        auditConditions.push(
          and(eq(auditLog.entity, "join_request"), inArray(auditLog.entityId, joinRequestIds)),
        );
      }
      if (receiptIds.length > 0) {
        auditConditions.push(
          and(eq(auditLog.entity, "receipt"), inArray(auditLog.entityId, receiptIds)),
        );
      }
      const relatedAudits = await tx
        .select()
        .from(auditLog)
        .where(or(...auditConditions));
      for (const row of relatedAudits) {
        const redactInvalid = row.entity === "member" && row.entityId === targetId;
        const redactNote = row.entity === "event" && rosterNoteActions.includes(row.action);
        const nextBefore = pseudonymizeAuditJson(row.before, targetId, redactInvalid, redactNote);
        const nextAfter = pseudonymizeAuditJson(row.after, targetId, redactInvalid, redactNote);
        if (nextBefore !== row.before || nextAfter !== row.after) {
          await tx
            .update(auditLog)
            .set({ before: nextBefore, after: nextAfter })
            .where(eq(auditLog.id, row.id));
        }
      }

      const [updated] = await tx
        .update(member)
        .set({
          displayName: formerName,
          email: null,
          rosterName: null,
          clerkUserId: erasedClerkId(targetId),
          paymentRef: erasedPaymentRef(targetId),
          role: "member",
          status: "erased",
          leftAt,
          joinedAt: null,
          globalMute: false,
        })
        .where(eq(member.id, targetId))
        .returning();
      if (!updated) throw new Error("eraseMember: update returned no row");

      await audit(
        tx,
        clock,
        {
          actorId: actor.id,
          action: "member.erase",
          entity: "member",
          entityId: targetId,
          before: { status: before.status },
          after: { status: "erased", displayName: formerName },
        },
        crypto.randomUUID(),
      );

      await getClerkErase().deleteUser({ clerkUserId: before.clerkUserId, env });
      return { member: erasedView(updated), cancelFuture, cancelAt: leftAt };
    });

    if (outcome.cancelFuture) {
      await getRsvpCancel().cancelFutureRsvps({
        db,
        clock,
        memberId: targetId,
        at: outcome.cancelAt,
        idempotencyKey: `member-erase:${targetId}:${outcome.cancelAt.toISOString()}`,
      });
    }

    return { ok: true, member: outcome.member };
  } catch (error) {
    if (error instanceof EraseRefused) {
      return { ok: false, status: error.status, body: error.body };
    }
    if (error instanceof ClerkDeleteError) {
      return { ok: false, status: 502, body: { error: "clerk_delete_failed" } };
    }
    throw error;
  }
}
