import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { clubFee, ledgerEntry, member, receipt, receiptEntry } from "../../db/schema";
import { isClubYear } from "../../src/domain/club-fee";
import { audit } from "../../src/worker/core/audit";
import type { Clock } from "../../src/worker/core/clock";
import type { Db, Tx } from "../../src/worker/core/db/client";

// Include even advance charges: timestamps are hints, never evidence of coverage.
export function reviewSpringFees(db: Db | Tx, feeId?: string) {
  const reversal = alias(ledgerEntry, "reversal");
  return db
    .select({
      id: clubFee.id,
      memberId: clubFee.memberId,
      clubYear: clubFee.clubYear,
      receiptNumber: receipt.number,
      checkYear: sql<boolean>`extract(year from ${ledgerEntry.createdAt} at time zone 'Europe/Stockholm') = ${clubFee.clubYear}`,
      printedSpring: sql<number>`${clubFee.clubYear} + 1`,
      amount: clubFee.amountSek,
      charged: ledgerEntry.createdAt,
      note: ledgerEntry.note,
      feeNote: clubFee.note,
    })
    .from(clubFee)
    .innerJoin(
      ledgerEntry,
      and(
        eq(ledgerEntry.id, clubFee.ledgerEntryId),
        eq(ledgerEntry.memberId, clubFee.memberId),
        eq(ledgerEntry.amountSek, clubFee.amountSek),
      ),
    )
    .leftJoin(
      receiptEntry,
      and(eq(receiptEntry.ledgerEntryId, ledgerEntry.id), eq(receiptEntry.active, true)),
    )
    .leftJoin(receipt, eq(receipt.id, receiptEntry.receiptId))
    .leftJoin(reversal, eq(reversal.reversesEntryId, ledgerEntry.id))
    .where(
      and(
        eq(clubFee.season, "spring"),
        eq(clubFee.kind, "charged"),
        eq(ledgerEntry.kind, "charge"),
        eq(ledgerEntry.reason, "club_fee"),
        isNull(reversal.id),
        feeId === undefined ? undefined : eq(clubFee.id, feeId),
      ),
    );
}

export async function correctSpringFee(
  db: Db,
  clock: Clock,
  input: { memberId: string; feeId: string; year: number; actorId: string; evidence: string },
) {
  const { memberId, feeId, year, actorId, evidence } = input;
  if (!evidence.trim() || !isClubYear(year - 1))
    throw new Error("Provide an evidence reference and a supported Spring calendar year.");
  return db.transaction(async (tx) => {
    const [actor] = await tx
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.id, actorId), eq(member.role, "admin"), eq(member.status, "active")));
    if (!actor) throw new Error("An active admin must confirm the correction.");
    await tx.select({ id: member.id }).from(member).where(eq(member.id, memberId)).for("update");
    const [fee] = await reviewSpringFees(tx, feeId);
    if (!fee || fee.memberId !== memberId || fee.clubYear !== year)
      throw new Error("Missing, reversed, stale or mismatched fee.");
    const nearby = await tx
      .select({ id: clubFee.id })
      .from(clubFee)
      .where(and(eq(clubFee.memberId, memberId), inArray(clubFee.clubYear, [year - 1, year])));
    if (nearby.length !== 1)
      throw new Error("Conflicting fee history. Reconcile both years before proceeding.");
    await tx
      .update(clubFee)
      .set({ clubYear: year - 1 })
      .where(eq(clubFee.id, feeId));
    await audit(
      tx,
      clock,
      {
        actorId,
        action: "club_fee.correct_year",
        entity: "club_fee",
        entityId: feeId,
        before: { clubYear: year },
        after: { clubYear: year - 1, evidence },
      },
      `spring-correction:${feeId}`,
    );
  });
}
