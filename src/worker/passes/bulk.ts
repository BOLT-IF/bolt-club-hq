import { and, asc, count, eq, inArray, ne } from "drizzle-orm";

import { member, pass, series, seriesDiscountEligible, term } from "../../../db/schema";
import { resolveTermMembershipPeriod } from "../../domain/club-fee";
import { LedgerError, selfLedgerGuard } from "../../domain/ledger";
import type {
  AssignablePass,
  BulkPassAssignment,
  BulkPassAssignmentResult,
  PassAssignmentCandidate,
  PassAssignmentReview,
} from "../../domain/pass-assignment";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import type { CurrentMember } from "../core/ports";
import { previewClubFeesForMembers } from "../ledger/club-fees";
import { loadOccurrenceEvents } from "../terms/occurrence-events";
import {
  calculateOffer,
  listOffersAndPasses,
  SALE_TERM_STATUSES,
  type ServiceOut,
  writeIssuedPass,
} from "./model";

type SeriesRow = typeof series.$inferSelect;
type TermRow = typeof term.$inferSelect;

const memberFields = {
  memberId: member.id,
  displayName: member.displayName,
  paymentRef: member.paymentRef,
  role: member.role,
  status: member.status,
};
type CandidateMember = Pick<typeof member.$inferSelect, "displayName" | "paymentRef"> & {
  memberId: string;
};

export async function listAssignablePasses(
  db: Db,
  clock: Clock,
  actor: CurrentMember,
): Promise<AssignablePass[]> {
  const { offers } = await listOffersAndPasses(db, actor, clock, { includeRestricted: true });
  return offers.map(
    ({ seriesId, seriesName, termName, accessMode, remainingEvents, seatsRemaining }) => ({
      seriesId,
      seriesName,
      termName,
      accessMode,
      remainingEvents,
      seatsRemaining,
    }),
  );
}

async function buildReview(
  tx: Tx,
  actor: CurrentMember,
  s: SeriesRow,
  t: TermRow,
  now: Date,
  candidates: readonly CandidateMember[],
): Promise<PassAssignmentReview> {
  const memberIds = candidates.map((row) => row.memberId);
  const events = await loadOccurrenceEvents(tx, [s.id]);
  const regular = calculateOffer(s, t, events, now);
  const discounted =
    s.discountedPassPrice === null ? regular : calculateOffer(s, t, events, now, true);
  const sold = await tx
    .select({ memberId: pass.memberId })
    .from(pass)
    .where(and(eq(pass.seriesId, s.id), eq(pass.status, "active")));
  const owners = new Set(sold.map((row) => row.memberId));
  const discounts =
    memberIds.length === 0 || !discounted.discounted
      ? []
      : await tx
          .select({ memberId: seriesDiscountEligible.memberId })
          .from(seriesDiscountEligible)
          .where(
            and(
              eq(seriesDiscountEligible.seriesId, s.id),
              inArray(seriesDiscountEligible.memberId, memberIds),
            ),
          );
  const returning = new Set(discounts.map((row) => row.memberId));
  const clubFees = await previewClubFeesForMembers(tx, memberIds, resolveTermMembershipPeriod(t));
  const [admins] = memberIds.includes(actor.id)
    ? await tx
        .select({ n: count() })
        .from(member)
        .where(and(eq(member.role, "admin"), eq(member.status, "active"), ne(member.id, actor.id)))
    : [];
  const members: PassAssignmentCandidate[] = candidates.map(
    ({ memberId, displayName, paymentRef }) => {
      const offer = returning.has(memberId) ? discounted : regular;
      const blocked =
        selfLedgerGuard({ actorId: actor.id, memberId, otherActiveAdmins: admins?.n ?? 0 }) ===
        "block";
      return {
        memberId,
        displayName,
        paymentRef,
        passPriceSek: offer.offered ? offer.priceSek : 0,
        clubFeeSek: clubFees.get(memberId) ?? 0,
        discounted: offer.discounted,
        reason: owners.has(memberId) ? "already_has_pass" : blocked ? "self_ledger_blocked" : null,
      };
    },
  );
  const saleOpen = SALE_TERM_STATUSES.some((status) => status === t.status) && regular.offered;
  return {
    seriesId: s.id,
    seriesName: s.name,
    termName: t.name,
    accessMode: s.accessMode,
    remainingEvents: saleOpen ? regular.remainingEvents : 0,
    seatsRemaining: saleOpen ? Math.max(0, s.passCap - sold.length) : 0,
    members,
  };
}

export async function previewBulkPassAssignment(
  db: Db,
  clock: Clock,
  actor: CurrentMember,
  seriesId: string,
): Promise<ServiceOut<PassAssignmentReview>> {
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({ series, term })
      .from(series)
      .innerJoin(term, eq(term.id, series.termId))
      .where(eq(series.id, seriesId));
    if (!found) return { ok: false, status: 404, body: { error: "series_not_found" } };
    const candidates = await tx
      .select(memberFields)
      .from(member)
      .where(eq(member.status, "active"))
      .orderBy(asc(member.displayName), asc(member.id));
    return {
      ok: true,
      value: await buildReview(tx, actor, found.series, found.term, clock.now(), candidates),
    };
  });
}

/* A thrown mismatch rolls back any writes already made in the transaction. */
class StaleReview extends Error {}

const stale = { ok: false, status: 409, body: { error: "pass_assignment_stale" } } as const;

export async function assignPassesInBulk(
  db: Db,
  clock: Clock,
  actor: CurrentMember,
  input: BulkPassAssignment,
): Promise<ServiceOut<BulkPassAssignmentResult>> {
  try {
    return await db.transaction(async (tx) => {
      // Match the lock order used when opening a term. The series lock also serializes purchases and capacity edits.
      const [parent] = await tx
        .select({ term })
        .from(term)
        .innerJoin(series, eq(series.termId, term.id))
        .where(eq(series.id, input.seriesId))
        .for("share", { of: term });
      if (!parent || !SALE_TERM_STATUSES.some((status) => status === parent.term.status))
        return stale;
      const [s] = await tx.select().from(series).where(eq(series.id, input.seriesId)).for("update");
      if (!s || s.termId !== parent.term.id) return stale;

      const expected = new Map(input.assignments.map((row) => [row.memberId, row]));
      const lockedMembers = await tx
        .select(memberFields)
        .from(member)
        .where(inArray(member.id, [...new Set([actor.id, ...expected.keys()])]))
        .orderBy(asc(member.id))
        .for("no key update");
      const admin = lockedMembers.find((row) => row.memberId === actor.id);
      if (admin?.role !== "admin" || admin.status !== "active") {
        return { ok: false, status: 403, body: { error: "forbidden" } };
      }
      const candidates = lockedMembers.filter(
        (row) => expected.has(row.memberId) && row.status === "active",
      );
      if (candidates.length !== expected.size) return stale;
      const now = clock.now();
      const review = await buildReview(tx, actor, s, parent.term, now, candidates);
      if (
        review.seatsRemaining < candidates.length ||
        review.remainingEvents !== input.eventsCovered ||
        review.members.some((row) => {
          const quote = expected.get(row.memberId);
          return (
            row.reason !== null ||
            row.passPriceSek !== quote?.passPriceSek ||
            row.clubFeeSek !== quote.clubFeeSek
          );
        })
      )
        return stale;

      let totalChargedSek = 0;
      for (const row of review.members) {
        const issued = await writeIssuedPass(
          tx,
          clock,
          { seriesId: s.id, memberId: row.memberId, actorId: actor.id, grant: { actor } },
          {
            series: s,
            term: parent.term,
            now,
            priceCharged: row.passPriceSek,
            eventsCovered: review.remainingEvents,
            selfLedgerFlagged: actor.id === row.memberId && row.passPriceSek === 0,
          },
        );
        // A fee setting or a reversal may change between the read and the actual fee write.
        if (issued.clubFeeSek !== row.clubFeeSek) throw new StaleReview();
        totalChargedSek += row.passPriceSek + issued.clubFeeSek;
      }
      return { ok: true, value: { assigned: review.members.length, totalChargedSek } };
    });
  } catch (error) {
    if (
      error instanceof StaleReview ||
      (error instanceof LedgerError && error.code === "self_ledger_blocked")
    )
      return stale;
    throw error;
  }
}
