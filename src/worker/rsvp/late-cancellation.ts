import { and, desc, eq, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { auditLog, ledgerEntry } from "../../../db/schema";
import { waiverCoverSek } from "../../domain/ledger";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import type { Tx } from "../core/db/client";
import { createLedgerService } from "../ledger/service";
import type { GuestRow, RsvpRow } from "./model";

type Seat = GuestRow | RsvpRow;

export function recordLateCancellationCharge(tx: Tx, clock: Clock, seat: Seat, cancelledAt: Date) {
  return audit(
    tx,
    clock,
    {
      actorId: null,
      action: "event.late_cancellation_charge",
      entity: "event",
      entityId: seat.eventId,
      after: {
        seatId: seat.id,
        cancelledAt: cancelledAt.toISOString(),
        entryId:
          "activeChargeReused" in seat && seat.activeChargeReused ? null : seat.activeChargeEntryId,
      },
    },
    crypto.randomUUID(),
  );
}

export async function inspectLateCancellationCharge(tx: Tx, clock: Clock, seat: Seat) {
  const unknown = { entryId: null, reversedSek: 0, retainedSek: 0, reviewNeededCount: 1 };
  const none = { ...unknown, reviewNeededCount: 0 };
  if (!seat.cancelledAt) return unknown;
  const [record] = await tx
    .select({ after: auditLog.after })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entity, "event"),
        eq(auditLog.entityId, seat.eventId),
        eq(auditLog.action, "event.late_cancellation_charge"),
        sql`CASE WHEN pg_input_is_valid(${auditLog.after}, 'jsonb') THEN
        ${auditLog.after}::jsonb->>'seatId' = ${seat.id}
        AND ${auditLog.after}::jsonb->>'cancelledAt' = ${seat.cancelledAt.toISOString()}
        ELSE FALSE END`,
      ),
    )
    .orderBy(desc(auditLog.at), desc(auditLog.id))
    .limit(1);
  if (!record?.after) return unknown;
  const { entryId } = JSON.parse(record.after) as { entryId?: unknown };
  if (entryId === null) return none;
  if (typeof entryId !== "string") return unknown;

  const memberSeat = "memberId" in seat;
  const payerId = memberSeat ? seat.memberId : seat.hostMemberId;
  const reversal = alias(ledgerEntry, "prior_reversal");
  const [charge] = await tx
    .select()
    .from(ledgerEntry)
    .where(
      and(
        eq(ledgerEntry.id, entryId),
        eq(ledgerEntry.memberId, payerId),
        eq(ledgerEntry.eventId, seat.eventId),
        eq(ledgerEntry.kind, "charge"),
        memberSeat ? isNull(ledgerEntry.guestId) : eq(ledgerEntry.guestId, seat.id),
        notExists(
          tx
            .select({ id: reversal.id })
            .from(reversal)
            .where(eq(reversal.reversesEntryId, ledgerEntry.id)),
        ),
      ),
    );
  if (!charge) return unknown;
  const ledger = createLedgerService({ db: tx, clock });
  const { items } = await ledger.itemize(payerId);
  if (
    waiverCoverSek(
      items.map((item) => item.entry),
      entryId,
    ) > 0
  ) {
    return { entryId, reversedSek: 0, retainedSek: charge.amountSek, reviewNeededCount: 1 };
  }
  return { entryId, reversedSek: charge.amountSek, retainedSek: 0, reviewNeededCount: 0 };
}
