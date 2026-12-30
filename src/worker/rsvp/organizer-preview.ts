import { and, asc, desc, eq, inArray, isNull, notExists, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { auditLog, guest, ledgerEntry, member, rsvp, series, term } from "../../../db/schema";
import type { Candidate } from "../../domain/allocation";
import { waiverCoverSek } from "../../domain/ledger";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import type { CurrentMember, PrepaidPort } from "../core/ports";
import { createLedgerService } from "../ledger/service";
import { isInMaterialChangeWindow } from "./eventchange";
import { inspectLateCancellationCharge } from "./late-cancellation";
import {
  type EventRow,
  type GuestRow,
  type RsvpRow,
  type RsvpStatus,
  type RsvpView,
} from "./model";
import {
  computeSeatFeeSek,
  countEligibleQueue,
  hydrateStoredRsvpView,
  withBookingActionRecovery,
  type StoredBookingSnapshot,
} from "./offers";
import { resolveEventBookingPolicy } from "./policy";
import { eventSeatFeeSek, isUnsettledTotalEvent } from "./refill";
import { loadRoster } from "./roster";

export { withBookingActionRecovery };

export const CAPTAIN_ADD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export async function isEventInClosedTerm(
  db: Db | Tx,
  e: { seriesId: string | null },
): Promise<boolean> {
  if (e.seriesId === null) return false;
  const [row] = await db
    .select({ status: term.status })
    .from(series)
    .innerJoin(term, eq(series.termId, term.id))
    .where(eq(series.id, e.seriesId));
  return row?.status === "closed";
}

export type RemoveReason = "simple" | "player_cancelled" | "reduce_headcount" | "admin_correction";

export interface DisplacedSeat {
  readonly seatId: string;
  readonly kind: "member" | "guest";
  readonly displayName: string;
}

export interface AddMemberExpected {
  readonly chargeSek: number;
  readonly currentCapacity?: number;
  readonly finalCapacity: number;
  readonly displacedOfferCount: number;
  readonly displacedSeatIds?: readonly string[];
  readonly currentConfirmed?: number;
}

export interface AddMemberPreview {
  readonly policy: "v2" | "legacy";
  readonly eventStatus: EventRow["status"];
  readonly memberId: string;
  readonly memberDisplayName: string;
  readonly existingStatus: RsvpStatus | null;
  readonly alreadyConfirmed: boolean;
  readonly payerMemberId: string;
  readonly payerDisplayName: string;
  readonly chargeSek: number;
  readonly coveredByPass: boolean;
  readonly hasRetainedCharge: boolean;
  readonly currentConfirmed: number;
  readonly currentCapacity: number;
  readonly finalConfirmed: number;
  readonly finalCapacity: number;
  readonly isFull: boolean;
  readonly requiresCapacityBump: boolean;
  readonly beforeStart: boolean;
  readonly closedTerm: boolean;
  readonly requiresWaiterClaim: boolean;
  readonly eligibleQueueCount: number;
  readonly requiresOverride: boolean;
  readonly displacedOfferCount: number;
  readonly displacedSeats: readonly DisplacedSeat[];
  readonly singleEventAccess: boolean;
  readonly expected: {
    readonly chargeSek: number;
    readonly currentCapacity: number;
    readonly finalCapacity: number;
    readonly displacedOfferCount: number;
    readonly displacedSeatIds: string[];
    readonly currentConfirmed: number;
  };
}

export interface AddGuestExpected {
  readonly chargeSek: number;
  readonly currentCapacity: number;
  readonly finalCapacity: number;
  readonly currentConfirmed: number;
  readonly displacedOfferCount: number;
  readonly displacedSeatIds?: readonly string[];
}

export interface AddGuestPreview {
  readonly policy: "v2" | "legacy";
  readonly eventStatus: EventRow["status"];
  readonly guestName: string;
  readonly payerMemberId: string;
  readonly payerDisplayName: string;
  readonly payerHasRsvp: boolean;
  readonly chargeSek: number;
  readonly currentConfirmed: number;
  readonly currentCapacity: number;
  readonly isFull: boolean;
  readonly finalConfirmed: number;
  readonly finalCapacity: number;
  readonly requiresCapacityBump: boolean;
  readonly beforeStart: boolean;
  readonly closedTerm: boolean;
  readonly eligibleQueueCount: number;
  readonly requiresOverride: boolean;
  readonly displacedOfferCount: number;
  readonly displacedSeats: readonly DisplacedSeat[];
  readonly expected: {
    readonly chargeSek: number;
    readonly currentCapacity: number;
    readonly finalCapacity: number;
    readonly currentConfirmed: number;
    readonly displacedOfferCount: number;
    readonly displacedSeatIds: string[];
  };
}

export interface RemoveMemberExpected {
  readonly cancelledAt?: string;
  readonly reason: RemoveReason;
  readonly reversedSek: number;
  readonly retainedSek: number;
  readonly reviewNeededCount: number;
  readonly finalCapacity: number;
  readonly affectedSeatIds: readonly string[];
  readonly withdrawnOfferCount: number;
}

export interface RemoveMemberPreview {
  readonly policy: "v2" | "legacy";
  readonly eventStatus: EventRow["status"];
  readonly isAdmin: boolean;
  readonly canAdminCorrect: boolean;
  readonly canRestoreCapacity: boolean;
  readonly targetKind: "member" | "guest";
  readonly targetStatus: RsvpStatus;
  readonly isSimpleRemoval: boolean;
  readonly reason: RemoveReason;
  readonly payerMemberId: string;
  readonly payerDisplayName: string;
  readonly reversedSek: number;
  readonly retainedSek: number;
  readonly reviewNeededCount: number;
  readonly hasReusedCharge: boolean;
  readonly currentConfirmed: number;
  readonly capacityBefore: number;
  readonly capacityAfter: number;
  readonly canReduceHeadcount: boolean;
  readonly cannotReduceToZero: boolean;
  readonly affectedSeats: readonly DisplacedSeat[];
  readonly withdrawnOfferCount: number;
  readonly expected: RemoveMemberExpected;
}

export interface BumpedSeat {
  readonly seatId: string;
  readonly kind: "member" | "guest";
  readonly memberId: string;
  readonly displayName: string;
}

export interface CapacityExpected {
  readonly currentCapacity: number;
  readonly finalCapacity: number;
  readonly bumpedSeatCount: number;
  readonly bumpedSeatIds: readonly string[];
  readonly reversedSek: number;
  readonly reviewNeededCount: number;
  readonly withdrawnOfferCount: number;
}

export interface CapacityPreview {
  readonly policy: "v2" | "legacy";
  readonly currentCapacity: number;
  readonly finalCapacity: number;
  readonly confirmedCount: number;
  readonly bumpedSeats: readonly BumpedSeat[];
  readonly bumpedSeatCount: number;
  readonly reversedSek: number;
  readonly retainedSek: number;
  readonly reviewNeededCount: number;
  readonly withdrawnOfferCount: number;
  readonly offersToIssueCount: number;
  readonly freeSpotsAfter: number;
  readonly requiresOverride: boolean;
  readonly canOverride: boolean;
  readonly blockedByIndependentGuests: boolean;
  readonly independentGuestCount: number;
  readonly expected: CapacityExpected;
}

export const isActiveStatus = (status: RsvpStatus): boolean =>
  status !== "cancelled" && status !== "late_cancelled" && status !== "declined";

const isRemoveReason = (v: unknown): v is RemoveReason =>
  v === "simple" ||
  v === "player_cancelled" ||
  v === "reduce_headcount" ||
  v === "admin_correction";

const isSafeNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);

export const sortedIds = (ids: readonly string[]): string[] => [...new Set(ids)].sort();

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const sa = sortedIds(a);
  const sb = sortedIds(b);
  return sa.length === sb.length && sa.every((id, i) => id === sb[i]);
}

export const formatGuestPreviewLabel = (guestName: string, hostName: string): string =>
  `${guestName} (guest of ${hostName})`;

/** Reverse priority order for capacity bumps: linked guests -> non-prepaid -> prepaid, latest first. Independent guests are never bumped. */
export function sortConfirmedForBump(confirmed: readonly Candidate[]): Candidate[] {
  return [...confirmed]
    .filter((c) => !(c.kind === "guest" && c.hostId === null))
    .sort((a, b) => {
      if (a.tier !== b.tier) return b.tier - a.tier;
      if (a.requestedAt !== b.requestedAt) return b.requestedAt - a.requestedAt;
      return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
    });
}

export function parseAddExpected(value: unknown): AddMemberExpected | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const allowed = new Set([
    "chargeSek",
    "currentCapacity",
    "finalCapacity",
    "displacedOfferCount",
    "displacedSeatIds",
    "currentConfirmed",
  ]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (
    !isSafeNonNegInt(obj.chargeSek) ||
    !isSafeNonNegInt(obj.finalCapacity) ||
    !isSafeNonNegInt(obj.displacedOfferCount)
  ) {
    return null;
  }
  if (obj.currentCapacity !== undefined && !isSafeNonNegInt(obj.currentCapacity)) return null;
  if (obj.displacedSeatIds !== undefined && !isStringArray(obj.displacedSeatIds)) return null;
  if (obj.displacedOfferCount > 0 && !isStringArray(obj.displacedSeatIds)) return null;
  if (obj.currentConfirmed !== undefined && !isSafeNonNegInt(obj.currentConfirmed)) return null;
  return {
    chargeSek: obj.chargeSek,
    ...(obj.currentCapacity !== undefined ? { currentCapacity: obj.currentCapacity } : {}),
    finalCapacity: obj.finalCapacity,
    displacedOfferCount: obj.displacedOfferCount,
    ...(obj.displacedSeatIds !== undefined
      ? { displacedSeatIds: sortedIds(obj.displacedSeatIds) }
      : {}),
    ...(obj.currentConfirmed !== undefined ? { currentConfirmed: obj.currentConfirmed } : {}),
  };
}

export function parseGuestAddExpected(value: unknown): AddGuestExpected | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const allowed = new Set([
    "chargeSek",
    "currentCapacity",
    "finalCapacity",
    "currentConfirmed",
    "displacedOfferCount",
    "displacedSeatIds",
  ]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (
    !isSafeNonNegInt(obj.chargeSek) ||
    !isSafeNonNegInt(obj.currentCapacity) ||
    !isSafeNonNegInt(obj.finalCapacity) ||
    !isSafeNonNegInt(obj.currentConfirmed) ||
    !isSafeNonNegInt(obj.displacedOfferCount)
  ) {
    return null;
  }
  if (obj.displacedSeatIds !== undefined && !isStringArray(obj.displacedSeatIds)) return null;
  if (obj.displacedOfferCount > 0 && !isStringArray(obj.displacedSeatIds)) return null;
  return {
    chargeSek: obj.chargeSek,
    currentCapacity: obj.currentCapacity,
    finalCapacity: obj.finalCapacity,
    currentConfirmed: obj.currentConfirmed,
    displacedOfferCount: obj.displacedOfferCount,
    ...(obj.displacedSeatIds !== undefined
      ? { displacedSeatIds: sortedIds(obj.displacedSeatIds) }
      : {}),
  };
}

export function parseRemoveExpected(value: unknown): RemoveMemberExpected | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const allowed = new Set([
    "reason",
    "cancelledAt",
    "reversedSek",
    "retainedSek",
    "reviewNeededCount",
    "finalCapacity",
    "affectedSeatIds",
    "withdrawnOfferCount",
  ]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (
    (obj.cancelledAt !== undefined && typeof obj.cancelledAt !== "string") ||
    !isRemoveReason(obj.reason) ||
    !isSafeNonNegInt(obj.reversedSek) ||
    !isSafeNonNegInt(obj.retainedSek) ||
    !isSafeNonNegInt(obj.reviewNeededCount) ||
    !isSafeNonNegInt(obj.finalCapacity) ||
    !isSafeNonNegInt(obj.withdrawnOfferCount) ||
    !isStringArray(obj.affectedSeatIds)
  ) {
    return null;
  }
  return {
    reason: obj.reason,
    ...(typeof obj.cancelledAt === "string" ? { cancelledAt: obj.cancelledAt } : {}),
    reversedSek: obj.reversedSek,
    retainedSek: obj.retainedSek,
    reviewNeededCount: obj.reviewNeededCount,
    finalCapacity: obj.finalCapacity,
    affectedSeatIds: sortedIds(obj.affectedSeatIds),
    withdrawnOfferCount: obj.withdrawnOfferCount,
  };
}

export function parseCapacityExpected(value: unknown): CapacityExpected | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const allowed = new Set([
    "currentCapacity",
    "finalCapacity",
    "bumpedSeatCount",
    "bumpedSeatIds",
    "reversedSek",
    "reviewNeededCount",
    "withdrawnOfferCount",
  ]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (
    !isSafeNonNegInt(obj.currentCapacity) ||
    !isSafeNonNegInt(obj.finalCapacity) ||
    !isSafeNonNegInt(obj.bumpedSeatCount) ||
    !isStringArray(obj.bumpedSeatIds) ||
    !isSafeNonNegInt(obj.reversedSek) ||
    !isSafeNonNegInt(obj.reviewNeededCount) ||
    !isSafeNonNegInt(obj.withdrawnOfferCount)
  ) {
    return null;
  }
  return {
    currentCapacity: obj.currentCapacity,
    finalCapacity: obj.finalCapacity,
    bumpedSeatCount: obj.bumpedSeatCount,
    bumpedSeatIds: sortedIds(obj.bumpedSeatIds),
    reversedSek: obj.reversedSek,
    reviewNeededCount: obj.reviewNeededCount,
    withdrawnOfferCount: obj.withdrawnOfferCount,
  };
}

export function expectedAddMatches(
  expected: AddMemberExpected,
  live: AddMemberPreview["expected"],
): boolean {
  if (
    expected.chargeSek !== live.chargeSek ||
    expected.finalCapacity !== live.finalCapacity ||
    expected.displacedOfferCount !== live.displacedOfferCount
  ) {
    return false;
  }
  if (expected.currentCapacity !== undefined && expected.currentCapacity !== live.currentCapacity) {
    return false;
  }
  if (
    expected.currentConfirmed !== undefined &&
    expected.currentConfirmed !== live.currentConfirmed
  ) {
    return false;
  }
  if (
    (live.displacedOfferCount > 0 && !expected.displacedSeatIds) ||
    (expected.displacedSeatIds !== undefined &&
      !sameIds(expected.displacedSeatIds, live.displacedSeatIds))
  ) {
    return false;
  }
  return true;
}

export function expectedGuestAddMatches(
  expected: AddGuestExpected,
  live: AddGuestPreview["expected"],
): boolean {
  if (
    expected.chargeSek !== live.chargeSek ||
    expected.currentCapacity !== live.currentCapacity ||
    expected.finalCapacity !== live.finalCapacity ||
    expected.currentConfirmed !== live.currentConfirmed ||
    expected.displacedOfferCount !== live.displacedOfferCount
  ) {
    return false;
  }
  if (
    (live.displacedOfferCount > 0 && !expected.displacedSeatIds) ||
    (expected.displacedSeatIds !== undefined &&
      !sameIds(expected.displacedSeatIds, live.displacedSeatIds))
  ) {
    return false;
  }
  return true;
}

export function expectedRemoveMatches(
  expected: RemoveMemberExpected,
  live: RemoveMemberExpected,
): boolean {
  return (
    expected.cancelledAt === live.cancelledAt &&
    expected.reason === live.reason &&
    expected.reversedSek === live.reversedSek &&
    expected.retainedSek === live.retainedSek &&
    expected.reviewNeededCount === live.reviewNeededCount &&
    expected.finalCapacity === live.finalCapacity &&
    expected.withdrawnOfferCount === live.withdrawnOfferCount &&
    sameIds(expected.affectedSeatIds, live.affectedSeatIds)
  );
}

export function expectedCapacityMatches(
  expected: CapacityExpected,
  live: CapacityExpected,
): boolean {
  return (
    expected.currentCapacity === live.currentCapacity &&
    expected.finalCapacity === live.finalCapacity &&
    expected.bumpedSeatCount === live.bumpedSeatCount &&
    expected.reversedSek === live.reversedSek &&
    expected.reviewNeededCount === live.reviewNeededCount &&
    expected.withdrawnOfferCount === live.withdrawnOfferCount &&
    sameIds(expected.bumpedSeatIds, live.bumpedSeatIds)
  );
}

export async function countConfirmedSpots(tx: Tx, eventId: string): Promise<number> {
  const confirmedRsvps = await tx
    .select({ id: rsvp.id })
    .from(rsvp)
    .where(and(eq(rsvp.eventId, eventId), eq(rsvp.status, "confirmed")));
  const confirmedGuests = await tx
    .select({ id: guest.id })
    .from(guest)
    .where(and(eq(guest.eventId, eventId), eq(guest.status, "confirmed")));
  return confirmedRsvps.length + confirmedGuests.length;
}

/**
 * Inspects exact seat-scoped active charges without mutating the ledger.
 * Matches `reverseMemberEventCharges`: reused charges and partially waived charges
 * stay in `retainedSek` rather than `reversedSek`.
 */
export async function inspectSeatCharges(
  tx: Tx,
  clock: Clock,
  e: Pick<EventRow, "id" | "kind" | "adhocFee" | "bookingPolicy">,
  memberId: string,
  seatScope: { includeMember?: boolean; guestIds?: readonly string[] },
  itemizedCache?: Map<
    string,
    Awaited<ReturnType<ReturnType<typeof createLedgerService>["itemize"]>>
  >,
): Promise<{
  reversedSek: number;
  retainedSek: number;
  reviewNeededCount: number;
  hasReusedCharge: boolean;
  totalActiveSek: number;
}> {
  const zero = {
    reversedSek: 0,
    retainedSek: 0,
    reviewNeededCount: 0,
    hasReusedCharge: false,
    totalActiveSek: 0,
  };
  const isV2 = resolveEventBookingPolicy(e) === "v2";

  const reusedIds = new Set<string>();
  const reversibleCandidateIds: string[] = [];

  if (isV2 && seatScope.includeMember) {
    const [row] = await tx
      .select({
        activeChargeEntryId: rsvp.activeChargeEntryId,
        activeChargeReused: rsvp.activeChargeReused,
      })
      .from(rsvp)
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, memberId)));
    if (row?.activeChargeEntryId) {
      if (row.activeChargeReused) reusedIds.add(row.activeChargeEntryId);
      else reversibleCandidateIds.push(row.activeChargeEntryId);
    }
  }

  const gIds = seatScope.guestIds ? [...new Set(seatScope.guestIds)] : [];
  if (isV2 && gIds.length > 0) {
    const guestRows = await tx
      .select({ activeChargeEntryId: guest.activeChargeEntryId })
      .from(guest)
      .where(
        and(eq(guest.eventId, e.id), eq(guest.hostMemberId, memberId), inArray(guest.id, gIds)),
      );
    for (const g of guestRows) {
      if (g.activeChargeEntryId) reversibleCandidateIds.push(g.activeChargeEntryId);
    }
  }

  const allIds = [...new Set([...reusedIds, ...reversibleCandidateIds])];
  if (isV2 ? allIds.length === 0 : !seatScope.includeMember && gIds.length === 0) return zero;
  const scope = isV2
    ? inArray(ledgerEntry.id, allIds)
    : or(
        seatScope.includeMember ? isNull(ledgerEntry.guestId) : undefined,
        gIds.length > 0 ? inArray(ledgerEntry.guestId, gIds) : undefined,
      );

  const reversal = alias(ledgerEntry, "reversal");
  const unreversed = await tx
    .select({ id: ledgerEntry.id, amountSek: ledgerEntry.amountSek })
    .from(ledgerEntry)
    .where(
      and(
        scope,
        eq(ledgerEntry.eventId, e.id),
        eq(ledgerEntry.memberId, memberId),
        eq(ledgerEntry.kind, "charge"),
        notExists(
          tx
            .select({ id: reversal.id })
            .from(reversal)
            .where(eq(reversal.reversesEntryId, ledgerEntry.id)),
        ),
      ),
    )
    .orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id));

  if (unreversed.length === 0) return zero;

  let reversedSek = 0;
  let retainedSek = 0;
  let reviewNeededCount = 0;
  let hasReusedCharge = false;
  let totalActiveSek = 0;

  const needsWaiverCheck = unreversed.some((u) => !reusedIds.has(u.id));
  let itemizedEntries: Parameters<typeof waiverCoverSek>[0] = [];
  if (needsWaiverCheck) {
    type ItemizedResult = Awaited<ReturnType<ReturnType<typeof createLedgerService>["itemize"]>>;
    const cache: Map<string, ItemizedResult> = itemizedCache ?? new Map<string, ItemizedResult>();
    let itemized = cache.get(memberId);
    if (!itemized) {
      itemized = await createLedgerService({ db: tx, clock }).itemize(memberId);
      cache.set(memberId, itemized);
    }
    itemizedEntries = itemized.items.map((i) => i.entry);
  }

  for (const row of unreversed) {
    totalActiveSek += row.amountSek;
    if (reusedIds.has(row.id)) {
      hasReusedCharge = true;
      retainedSek += row.amountSek;
      continue;
    }
    if (waiverCoverSek(itemizedEntries, row.id) > 0) {
      reviewNeededCount++;
      retainedSek += row.amountSek;
    } else {
      reversedSek += row.amountSek;
      // Mirror the real reversal: it shifts FIFO payment/waiver cover onto later charges,
      // so later rows must be evaluated without this one (matches `reverseIfNotPartiallyWaived`).
      itemizedEntries = itemizedEntries.filter((entry) => entry.id !== row.id);
    }
  }

  return { reversedSek, retainedSek, reviewNeededCount, hasReusedCharge, totalActiveSek };
}

/** Loads outstanding offered member and guest seats for organizer preview UI (never persisted). */
async function loadOutstandingOfferedSeats(
  tx: Tx,
  eventId: string,
  excludeSeatIds: ReadonlySet<string> = new Set(),
): Promise<DisplacedSeat[]> {
  const offeredMembers = await tx
    .select({ seatId: rsvp.id, displayName: member.displayName })
    .from(rsvp)
    .innerJoin(member, eq(member.id, rsvp.memberId))
    .where(and(eq(rsvp.eventId, eventId), eq(rsvp.status, "offered")));

  const offeredGuests = await tx
    .select({ seatId: guest.id, guestName: guest.name, hostName: member.displayName })
    .from(guest)
    .innerJoin(member, eq(member.id, guest.hostMemberId))
    .where(and(eq(guest.eventId, eventId), eq(guest.status, "offered")));

  const seats: DisplacedSeat[] = [];
  for (const m of offeredMembers) {
    if (!excludeSeatIds.has(m.seatId)) {
      seats.push({ seatId: m.seatId, kind: "member", displayName: m.displayName });
    }
  }
  for (const g of offeredGuests) {
    if (!excludeSeatIds.has(g.seatId)) {
      seats.push({
        seatId: g.seatId,
        kind: "guest",
        displayName: formatGuestPreviewLabel(g.guestName, g.hostName),
      });
    }
  }
  return seats.sort((a, b) => (a.seatId < b.seatId ? -1 : a.seatId > b.seatId ? 1 : 0));
}

export async function computeAddPreview(
  tx: Tx,
  clock: Clock,
  prepaid: PrepaidPort,
  e: EventRow,
  target: { id: string; displayName: string },
  existing: RsvpRow | undefined,
  now: Date = clock.now(),
  options: { singleEventAccess?: boolean } = {},
): Promise<AddMemberPreview> {
  const policy = resolveEventBookingPolicy(e);
  const isV2 = policy === "v2";
  const isPostClose = e.status === "closed" || e.status === "completed";
  const beforeStart = e.startsAt > now;
  const closedTerm = await isEventInClosedTerm(tx, e);
  const alreadyConfirmed = existing?.status === "confirmed";
  const currentConfirmed = await countConfirmedSpots(tx, e.id);
  const isFull = !alreadyConfirmed && currentConfirmed >= e.capacity;
  const requiresCapacityBump = isPostClose && isFull;
  const finalConfirmed = alreadyConfirmed ? currentConfirmed : currentConfirmed + 1;
  const finalCapacity = requiresCapacityBump ? currentConfirmed + 1 : e.capacity;

  let chargeSek = 0;
  let coveredByPass = false;
  let hasRetainedCharge = false;
  if (isPostClose && !alreadyConfirmed) {
    const fee = await computeSeatFeeSek(tx, e, target.id, null, prepaid);
    chargeSek = fee.feeSek ?? 0;
    coveredByPass = fee.coveredByPass;
    hasRetainedCharge = fee.hasRetainedCharge;
  }

  const requiresWaiterClaim =
    isV2 &&
    isPostClose &&
    beforeStart &&
    (existing?.status === "waitlisted" || existing?.status === "offered");

  let eligibleQueueCount = 0;
  if (isV2 && isPostClose && beforeStart) {
    const { roster } = await loadRoster(tx, e);
    eligibleQueueCount = countEligibleQueue(roster);
  }

  const requiresOverride =
    isV2 &&
    isPostClose &&
    beforeStart &&
    !alreadyConfirmed &&
    !requiresWaiterClaim &&
    eligibleQueueCount > 0;

  const freeSpotsAfter = Math.max(0, finalCapacity - finalConfirmed);
  const displacedSeats =
    isV2 &&
    e.status === "closed" &&
    beforeStart &&
    !alreadyConfirmed &&
    !isFull &&
    freeSpotsAfter === 0 &&
    !isUnsettledTotalEvent(e)
      ? await loadOutstandingOfferedSeats(tx, e.id, existing ? new Set([existing.id]) : undefined)
      : [];

  const displacedSeatIds = sortedIds(displacedSeats.map((s) => s.seatId));

  return {
    policy,
    eventStatus: e.status,
    memberId: target.id,
    memberDisplayName: target.displayName,
    existingStatus: existing?.status ?? null,
    alreadyConfirmed,
    payerMemberId: target.id,
    payerDisplayName: target.displayName,
    chargeSek,
    coveredByPass,
    hasRetainedCharge,
    currentConfirmed,
    currentCapacity: e.capacity,
    finalConfirmed,
    finalCapacity,
    isFull,
    requiresCapacityBump,
    beforeStart,
    closedTerm,
    requiresWaiterClaim,
    eligibleQueueCount,
    requiresOverride,
    displacedOfferCount: displacedSeats.length,
    displacedSeats,
    singleEventAccess: options.singleEventAccess === true,
    expected: {
      chargeSek,
      currentCapacity: e.capacity,
      finalCapacity,
      displacedOfferCount: displacedSeats.length,
      displacedSeatIds,
      currentConfirmed,
    },
  };
}

export async function computeGuestAddPreview(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  payer: { id: string; displayName: string },
  guestName: string,
  now: Date = clock.now(),
): Promise<AddGuestPreview> {
  const policy = resolveEventBookingPolicy(e);
  const isV2 = policy === "v2";
  const beforeStart = e.startsAt > now;
  const closedTerm = await isEventInClosedTerm(tx, e);

  const [payerRsvp] = await tx
    .select({ status: rsvp.status })
    .from(rsvp)
    .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, payer.id)))
    .limit(1);
  const payerHasRsvp = payerRsvp !== undefined && isActiveStatus(payerRsvp.status);

  const chargeSek = eventSeatFeeSek(e);
  const currentConfirmed = await countConfirmedSpots(tx, e.id);
  const isFull = currentConfirmed >= e.capacity;
  const finalConfirmed = currentConfirmed + 1;
  const finalCapacity = isFull ? currentConfirmed + 1 : e.capacity;
  const requiresCapacityBump = isFull;

  let eligibleQueueCount = 0;
  if (isV2 && e.status === "closed" && beforeStart) {
    const { roster } = await loadRoster(tx, e);
    eligibleQueueCount = countEligibleQueue(roster);
  }

  const requiresOverride =
    isV2 && e.status === "closed" && beforeStart && !isFull && eligibleQueueCount > 0;
  const freeSpotsAfter = Math.max(0, finalCapacity - finalConfirmed);
  const displacedSeats =
    isV2 &&
    e.status === "closed" &&
    beforeStart &&
    !isFull &&
    freeSpotsAfter === 0 &&
    !isUnsettledTotalEvent(e)
      ? await loadOutstandingOfferedSeats(tx, e.id)
      : [];
  const displacedSeatIds = sortedIds(displacedSeats.map((s) => s.seatId));

  return {
    policy,
    eventStatus: e.status,
    guestName,
    payerMemberId: payer.id,
    payerDisplayName: payer.displayName,
    payerHasRsvp,
    chargeSek,
    currentConfirmed,
    currentCapacity: e.capacity,
    isFull,
    finalConfirmed,
    finalCapacity,
    requiresCapacityBump,
    beforeStart,
    closedTerm,
    eligibleQueueCount,
    requiresOverride,
    displacedOfferCount: displacedSeats.length,
    displacedSeats,
    expected: {
      chargeSek,
      currentCapacity: e.capacity,
      finalCapacity,
      currentConfirmed,
      displacedOfferCount: displacedSeats.length,
      displacedSeatIds,
    },
  };
}

const CAPACITY_MUTATING_AUDIT_ACTIONS = new Set([
  "event.capacity",
  "event.roster_add",
  "event.roster_add_guest",
  "event.roster_remove",
  "event.roster_remove_guest",
  "event.roster_correction",
  "event.occurrence_update",
]);

function parseAuditJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore non-JSON
  }
  return null;
}

/**
 * Checks whether removing `targetGuest` via `admin_correction` can safely restore
 * `event.capacity` by 1 (`e.capacity - 1`):
 * - `targetGuest` must be a confirmed independent guest on an event with `capacity > 1`;
 * - its `event.roster_add_guest` audit row must record `bumpCapacity: true` and `capacityAfter === e.capacity`;
 * - no subsequent capacity-mutating audit row (`event.capacity` or roster/occurrence capacity change)
 *   may have occurred since that add;
 * - remaining confirmed spots after removal must fit inside `e.capacity - 1 >= 1`.
 */
export async function isCapacityRestoreAttributableAndSafe(
  tx: Tx,
  e: EventRow,
  targetGuest: GuestRow,
): Promise<boolean> {
  if (targetGuest.rsvpId !== null || targetGuest.status !== "confirmed" || e.capacity <= 1) {
    return false;
  }

  const rows = await tx
    .select({
      id: auditLog.id,
      action: auditLog.action,
      before: auditLog.before,
      after: auditLog.after,
      at: auditLog.at,
    })
    .from(auditLog)
    .where(and(eq(auditLog.entity, "event"), eq(auditLog.entityId, e.id)))
    .orderBy(desc(auditLog.at), desc(auditLog.id));

  let addRow: (typeof rows)[number] | null = null;
  let addAfter: Record<string, unknown> | null = null;
  for (const row of rows) {
    if (row.action !== "event.roster_add_guest") continue;
    const parsed = parseAuditJson(row.after);
    if (parsed?.guestId === targetGuest.id) {
      addRow = row;
      addAfter = parsed;
      break;
    }
  }

  if (!addRow || !addAfter) return false;
  if (addAfter.bumpCapacity !== true || addAfter.capacityAfter !== e.capacity) {
    return false;
  }

  const addAtMs = addRow.at.getTime();
  for (const other of rows) {
    if (other.id === addRow.id || other.at.getTime() < addAtMs) continue;
    if (!CAPACITY_MUTATING_AUDIT_ACTIONS.has(other.action)) continue;
    if (other.action === "event.capacity") return false;
    const newerAfter = parseAuditJson(other.after);
    const newerBefore = parseAuditJson(other.before);
    if (other.action === "event.occurrence_update") {
      if (
        typeof newerAfter?.capacity === "number" &&
        typeof newerBefore?.capacity === "number" &&
        newerAfter.capacity !== newerBefore.capacity
      ) {
        return false;
      }
      continue;
    }
    if (
      typeof newerAfter?.capacityAfter === "number" &&
      typeof newerAfter.capacityBefore === "number" &&
      newerAfter.capacityAfter !== newerAfter.capacityBefore
    ) {
      return false;
    }
  }

  const remainingConfirmed = (await countConfirmedSpots(tx, e.id)) - 1;
  return e.capacity - 1 >= 1 && remainingConfirmed <= e.capacity - 1;
}

export async function computeRemovePreview(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  actor: CurrentMember,
  row: RsvpRow | null,
  currentGuests: readonly GuestRow[],
  targetGuest: GuestRow | null,
  requestedReason?: RemoveReason,
  now: Date = clock.now(),
  options: { restoreCapacity?: boolean } = {},
): Promise<RemoveMemberPreview> {
  const policy = resolveEventBookingPolicy(e);
  const isV2 = policy === "v2";
  const isPostClose = e.status === "closed" || e.status === "completed";
  const beforeStart = e.startsAt > now;
  const payerMemberId = row ? row.memberId : (targetGuest?.hostMemberId ?? "");
  const [hostMember] = await tx
    .select({ displayName: member.displayName })
    .from(member)
    .where(eq(member.id, payerMemberId));
  const hostName = hostMember?.displayName ?? "Member";

  const targetKind = targetGuest ? "guest" : "member";
  const targetStatus = targetGuest ? targetGuest.status : (row?.status ?? "cancelled");
  const targetSeat = targetGuest ?? row;
  const historicalCorrection =
    isV2 &&
    isPostClose &&
    targetStatus === "late_cancelled" &&
    requestedReason === "admin_correction" &&
    actor.role === "admin";
  const isSimpleRemoval =
    !isV2 || !isPostClose || (targetStatus !== "confirmed" && !historicalCorrection);
  const reason: RemoveReason = isSimpleRemoval
    ? "simple"
    : requestedReason && requestedReason !== "simple"
      ? requestedReason
      : "player_cancelled";

  const affectedSeats: DisplacedSeat[] = targetGuest
    ? [
        {
          seatId: targetGuest.id,
          kind: "guest",
          displayName: formatGuestPreviewLabel(targetGuest.name, hostName),
        },
      ]
    : [
        ...(row ? [{ seatId: row.id, kind: "member" as const, displayName: hostName }] : []),
        ...(historicalCorrection ? [] : currentGuests)
          .filter((g) => isActiveStatus(g.status))
          .map((g) => ({
            seatId: g.id,
            kind: "guest" as const,
            displayName: formatGuestPreviewLabel(g.name, hostName),
          })),
      ];
  const affectedSeatIds = sortedIds(affectedSeats.map((s) => s.seatId));

  const confirmedGuestIds = historicalCorrection
    ? []
    : targetGuest
      ? targetGuest.status === "confirmed"
        ? [targetGuest.id]
        : []
      : currentGuests
          .filter((g) => isActiveStatus(g.status) && g.status === "confirmed")
          .map((g) => g.id);
  const includeMember = !targetGuest && row?.status === "confirmed";
  const confirmedRemoved = (includeMember ? 1 : 0) + confirmedGuestIds.length;

  const currentConfirmed = await countConfirmedSpots(tx, e.id);
  const remainingConfirmed = Math.max(0, currentConfirmed - confirmedRemoved);
  const cannotReduceToZero = !isSimpleRemoval && remainingConfirmed < 1;
  const canReduceHeadcount = !historicalCorrection && !isSimpleRemoval && !cannotReduceToZero;
  const canRestoreCapacity =
    reason === "admin_correction" &&
    !historicalCorrection &&
    targetGuest !== null &&
    (await isCapacityRestoreAttributableAndSafe(tx, e, targetGuest));
  const restoringCapacity = canRestoreCapacity && options.restoreCapacity === true;
  const capacityBefore = e.capacity;
  const capacityAfter =
    reason === "reduce_headcount" && !cannotReduceToZero
      ? remainingConfirmed
      : restoringCapacity
        ? e.capacity - 1
        : e.capacity;

  let reversedSek = 0;
  let retainedSek = 0;
  let reviewNeededCount = 0;
  let hasReusedCharge = false;

  if (historicalCorrection && targetSeat) {
    ({ reversedSek, retainedSek, reviewNeededCount } = await inspectLateCancellationCharge(
      tx,
      clock,
      targetSeat,
    ));
  } else if (!isSimpleRemoval) {
    const charges = await inspectSeatCharges(tx, clock, e, payerMemberId, {
      includeMember,
      guestIds: confirmedGuestIds,
    });
    hasReusedCharge = charges.hasReusedCharge;
    if (reason === "player_cancelled" && !isInMaterialChangeWindow(e, now)) {
      reversedSek = 0;
      retainedSek = charges.totalActiveSek;
      reviewNeededCount = 0;
    } else {
      reversedSek = charges.reversedSek;
      retainedSek = charges.retainedSek;
      reviewNeededCount = charges.reviewNeededCount;
    }
  }

  let withdrawnOfferCount = 0;
  if (
    !historicalCorrection &&
    isV2 &&
    e.status === "closed" &&
    beforeStart &&
    !isUnsettledTotalEvent(e)
  ) {
    const freeSpotsAfter = Math.max(0, capacityAfter - remainingConfirmed);
    if (freeSpotsAfter === 0) {
      const displaced = await loadOutstandingOfferedSeats(tx, e.id, new Set(affectedSeatIds));
      withdrawnOfferCount = displaced.length;
    }
  }

  const isAdmin = actor.role === "admin";
  return {
    policy,
    eventStatus: e.status,
    isAdmin,
    canAdminCorrect: isAdmin && !isSimpleRemoval && isPostClose,
    canRestoreCapacity,
    targetKind,
    targetStatus,
    isSimpleRemoval,
    reason,
    payerMemberId,
    payerDisplayName: hostName,
    reversedSek,
    retainedSek,
    reviewNeededCount,
    hasReusedCharge,
    currentConfirmed,
    capacityBefore,
    capacityAfter,
    canReduceHeadcount,
    cannotReduceToZero,
    affectedSeats,
    withdrawnOfferCount,
    expected: {
      reason,
      ...(historicalCorrection && targetSeat?.cancelledAt
        ? { cancelledAt: targetSeat.cancelledAt.toISOString() }
        : {}),
      reversedSek,
      retainedSek,
      reviewNeededCount,
      finalCapacity: capacityAfter,
      affectedSeatIds,
      withdrawnOfferCount,
    },
  };
}

export async function computeCapacityPreview(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  actor: CurrentMember,
  nextCapacity: number,
  now: Date = clock.now(),
  options: { lockPayers?: boolean } = {},
): Promise<CapacityPreview> {
  const policy = resolveEventBookingPolicy(e);
  const isV2 = policy === "v2";
  const beforeStart = e.startsAt > now;
  const { roster, memberById, guestById } = await loadRoster(tx, e);
  const confirmedCount = roster.confirmed.length;
  const independentGuestCount = roster.confirmed.filter(
    (c) => c.kind === "guest" && c.hostId === null,
  ).length;
  const blockedByIndependentGuests = nextCapacity < independentGuestCount;
  const requiresOverride = nextCapacity < confirmedCount;
  const bumpedSeats: BumpedSeat[] = [];

  let reversedSek = 0;
  let retainedSek = 0;
  let reviewNeededCount = 0;

  if (requiresOverride) {
    const sorted = sortConfirmedForBump(roster.confirmed);
    const excess = confirmedCount - nextCapacity;
    const memberIdsToLookup = new Set<string>();
    const chosen: Array<{
      seatId: string;
      kind: "member" | "guest";
      memberId: string;
      guestId?: string;
      guestName?: string;
    }> = [];

    for (let i = 0; i < excess; i++) {
      const target = sorted[i];
      if (!target) break;
      if (target.kind === "member") {
        const row = memberById.get(target.id);
        if (!row) continue;
        memberIdsToLookup.add(row.memberId);
        chosen.push({ seatId: row.id, kind: "member", memberId: row.memberId });
      } else {
        const g = guestById.get(target.id);
        if (!g || g.rsvpId === null) continue;
        memberIdsToLookup.add(g.hostMemberId);
        chosen.push({
          seatId: g.id,
          kind: "guest",
          memberId: g.hostMemberId,
          guestId: g.id,
          guestName: g.name,
        });
      }
    }

    const nameById = new Map<string, string>();
    if (memberIdsToLookup.size > 0) {
      const members = tx
        .select({ id: member.id, displayName: member.displayName })
        .from(member)
        .where(inArray(member.id, [...memberIdsToLookup]))
        .orderBy(asc(member.id));
      const lockPayers = options.lockPayers && e.status === "closed" && !blockedByIndependentGuests;
      const mRows = lockPayers ? await members.for("no key update") : await members;
      for (const m of mRows) nameById.set(m.id, m.displayName);
    }

    const byMember = new Map<string, { includeMember: boolean; guestIds: string[] }>();
    for (const c of chosen) {
      const hostName = nameById.get(c.memberId) ?? "Member";
      bumpedSeats.push({
        seatId: c.seatId,
        kind: c.kind,
        memberId: c.memberId,
        displayName:
          c.kind === "guest" ? formatGuestPreviewLabel(c.guestName ?? "Guest", hostName) : hostName,
      });
      const entry = byMember.get(c.memberId) ?? { includeMember: false, guestIds: [] };
      if (c.kind === "member") entry.includeMember = true;
      else if (c.guestId) entry.guestIds.push(c.guestId);
      byMember.set(c.memberId, entry);
    }

    if (isV2 && e.status === "closed") {
      const itemizedCache = new Map<
        string,
        Awaited<ReturnType<ReturnType<typeof createLedgerService>["itemize"]>>
      >();
      for (const [mId, scope] of byMember.entries()) {
        const charges = await inspectSeatCharges(tx, clock, e, mId, scope, itemizedCache);
        reversedSek += charges.reversedSek;
        retainedSek += charges.retainedSek;
        reviewNeededCount += charges.reviewNeededCount;
      }
    }
  }

  const confirmedAfter = Math.min(confirmedCount, nextCapacity);
  const freeSpotsAfter = Math.max(0, nextCapacity - confirmedAfter);

  let withdrawnOfferCount = 0;
  let offersToIssueCount = 0;
  if (isV2 && e.status === "closed" && beforeStart && !isUnsettledTotalEvent(e)) {
    if (nextCapacity < e.capacity && freeSpotsAfter === 0) {
      for (const m of memberById.values()) {
        if (m.status === "offered") withdrawnOfferCount++;
      }
      for (const g of guestById.values()) {
        if (g.status === "offered") withdrawnOfferCount++;
      }
    } else if (nextCapacity > e.capacity && freeSpotsAfter > 0) {
      const confirmedHosts = new Set(
        roster.confirmed.filter((c) => c.kind === "member").map((c) => c.id),
      );
      for (const m of memberById.values()) {
        if (m.status === "waitlisted") offersToIssueCount++;
      }
      for (const g of guestById.values()) {
        if (g.rsvpId !== null && g.status === "waitlisted" && confirmedHosts.has(g.rsvpId)) {
          offersToIssueCount++;
        }
      }
    }
  }

  const bumpedSeatIds = sortedIds(bumpedSeats.map((s) => s.seatId));

  return {
    policy,
    currentCapacity: e.capacity,
    finalCapacity: nextCapacity,
    confirmedCount,
    bumpedSeats,
    bumpedSeatCount: bumpedSeats.length,
    reversedSek,
    retainedSek,
    reviewNeededCount,
    withdrawnOfferCount,
    offersToIssueCount,
    freeSpotsAfter,
    requiresOverride,
    canOverride: actor.role === "admin",
    blockedByIndependentGuests,
    independentGuestCount,
    expected: {
      currentCapacity: e.capacity,
      finalCapacity: nextCapacity,
      bumpedSeatCount: bumpedSeats.length,
      bumpedSeatIds,
      reversedSek,
      reviewNeededCount,
      withdrawnOfferCount,
    },
  };
}

export interface StoredRemoveSnapshot {
  readonly rsvp: {
    readonly id: string;
    readonly status: RsvpStatus;
    readonly tier: number;
    readonly offerId: string | null;
    readonly firstLateCancelledAt: string | null;
    readonly guests: ReadonlyArray<{
      readonly id: string;
      readonly status: RsvpStatus;
      readonly offerId: string | null;
    }>;
  } | null;
  readonly guest?: {
    readonly id: string;
    readonly status: RsvpStatus;
    readonly offerId: string | null;
  };
  readonly capacityBefore: number;
  readonly capacityAfter: number;
  readonly reversedSek: number;
  readonly retainedSek: number;
  readonly withdrawnOfferCount: number;
}

export function toStoredRemoveSnapshot(
  view: RsvpView | null,
  meta: Omit<StoredRemoveSnapshot, "rsvp">,
): StoredRemoveSnapshot {
  return {
    rsvp: view
      ? {
          id: view.id,
          status: view.status,
          tier: view.tier,
          offerId: view.offerId ?? null,
          firstLateCancelledAt: view.firstLateCancelledAt ?? null,
          guests: view.guests.map((g) => ({
            id: g.id,
            status: g.status,
            offerId: g.offerId ?? null,
          })),
        }
      : null,
    ...meta,
  };
}

export async function hydrateRemoveActionResponse(
  tx: Tx,
  responseJson: unknown,
): Promise<Record<string, unknown>> {
  const snap = responseJson as StoredRemoveSnapshot;
  const view = snap.rsvp ? await hydrateStoredRsvpView(tx, snap.rsvp) : null;
  const hydratedGuest = snap.guest
    ? {
        id: snap.guest.id,
        status: snap.guest.status,
        ...(snap.guest.offerId ? { offerId: snap.guest.offerId } : {}),
      }
    : undefined;
  return {
    rsvp: view,
    ...(hydratedGuest ? { guest: hydratedGuest } : {}),
    capacityBefore: snap.capacityBefore,
    capacityAfter: snap.capacityAfter,
    reversedSek: snap.reversedSek,
    retainedSek: snap.retainedSek,
    withdrawnOfferCount: snap.withdrawnOfferCount,
  };
}

export interface StoredAddSnapshot {
  readonly rsvp: StoredBookingSnapshot["rsvp"];
  readonly chargedSek?: number;
  readonly capacityBefore?: number;
  readonly capacityAfter?: number;
}

export function toStoredAddSnapshot(
  view: RsvpView,
  chargedSek?: number,
  capacityBefore?: number,
  capacityAfter?: number,
): StoredAddSnapshot {
  return {
    rsvp: {
      id: view.id,
      status: view.status,
      tier: view.tier,
      offerId: view.offerId ?? null,
      firstLateCancelledAt: view.firstLateCancelledAt ?? null,
      guests: view.guests.map((g) => ({
        id: g.id,
        status: g.status,
        offerId: g.offerId ?? null,
      })),
    },
    ...(chargedSek !== undefined ? { chargedSek } : {}),
    ...(capacityBefore !== undefined ? { capacityBefore } : {}),
    ...(capacityAfter !== undefined ? { capacityAfter } : {}),
  };
}

export async function hydrateAddActionResponse(
  tx: Tx,
  responseJson: unknown,
): Promise<Record<string, unknown>> {
  const snap = responseJson as StoredAddSnapshot;
  const view = await hydrateStoredRsvpView(tx, snap.rsvp);
  return {
    rsvp: view,
    ...(snap.chargedSek !== undefined ? { chargedSek: snap.chargedSek } : {}),
    ...(snap.capacityBefore !== undefined ? { capacityBefore: snap.capacityBefore } : {}),
    ...(snap.capacityAfter !== undefined ? { capacityAfter: snap.capacityAfter } : {}),
  };
}

export interface StoredGuestAddSnapshot {
  readonly guest: {
    readonly id: string;
    readonly hostMemberId: string;
    readonly status: RsvpStatus;
  };
  readonly chargedSek: number;
  readonly capacityBefore: number;
  readonly capacityAfter: number;
}

export async function hydrateGuestAddActionResponse(
  tx: Tx,
  responseJson: unknown,
): Promise<Record<string, unknown>> {
  const snap = responseJson as StoredGuestAddSnapshot;
  const [gRow] = await tx
    .select({ status: guest.status, hostMemberId: guest.hostMemberId })
    .from(guest)
    .where(eq(guest.id, snap.guest.id));
  return {
    guest: {
      id: snap.guest.id,
      hostMemberId: gRow?.hostMemberId ?? snap.guest.hostMemberId,
      status: gRow?.status ?? snap.guest.status,
    },
    chargedSek: snap.chargedSek,
    capacityBefore: snap.capacityBefore,
    capacityAfter: snap.capacityAfter,
  };
}
