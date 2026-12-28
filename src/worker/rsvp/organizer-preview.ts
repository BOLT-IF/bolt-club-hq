import { and, asc, eq, inArray, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { MiddlewareHandler } from "hono";

import { guest, ledgerEntry, member, rsvp } from "../../../db/schema";
import type { Candidate } from "../../domain/allocation";
import { waiverCoverSek } from "../../domain/ledger";
import type { Clock } from "../core/clock";
import type { Tx } from "../core/db/client";
import { idempotent } from "../core/idempotency";
import type { CurrentMember, PrepaidPort } from "../core/ports";
import { createLedgerService } from "../ledger/service";
import type { AppEnv } from "../types";
import { findBookingAction, type BookingActionKind } from "./contracts";
import { isInMaterialChangeWindow } from "./eventchange";
import {
  type EventRow,
  type GuestRow,
  type RsvpRow,
  type RsvpStatus,
  type RsvpView,
} from "./model";
import { buildBookingActionKey, computeSeatFeeSek, countEligibleQueue } from "./offers";
import { resolveEventBookingPolicy } from "./policy";
import { isUnsettledTotalEvent } from "./refill";
import { loadRoster } from "./roster";

export type RemoveReason = "simple" | "player_cancelled" | "reduce_headcount" | "admin_correction";

export interface DisplacedSeat {
  readonly seatId: string;
  readonly kind: "member" | "guest";
  readonly displayName: string;
}

export interface AddMemberExpected {
  readonly chargeSek: number;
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
  readonly beforeStart: boolean;
  readonly requiresWaiterClaim: boolean;
  readonly eligibleQueueCount: number;
  readonly requiresOverride: boolean;
  readonly displacedOfferCount: number;
  readonly displacedSeats: readonly DisplacedSeat[];
  readonly expected: {
    readonly chargeSek: number;
    readonly finalCapacity: number;
    readonly displacedOfferCount: number;
    readonly displacedSeatIds: string[];
    readonly currentConfirmed: number;
  };
}

export interface RemoveMemberExpected {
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

/** Reverse priority order for capacity bumps: guests -> non-prepaid -> prepaid, latest first. */
export function sortConfirmedForBump(confirmed: readonly Candidate[]): Candidate[] {
  return [...confirmed].sort((a, b) => {
    if (a.tier !== b.tier) return b.tier - a.tier;
    if (a.requestedAt !== b.requestedAt) return b.requestedAt - a.requestedAt;
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  });
}

/**
 * Recovers a committed `booking_action` row when an HTTP idempotency claim was left with
 * `responseBody = null` (e.g. Worker terminated between commit and claim release under
 * `SKIP_IDEMPOTENCY_STORE_HEADER`). Leaves `409 idempotency_key_in_progress` intact when no
 * committed action exists yet.
 */
export function withBookingActionRecovery<P>(
  route: string,
  options: {
    parse: (body: unknown) => P | null;
    actionOf: (parsed: P) => BookingActionKind;
    hydrate: (tx: Tx, responseJson: unknown) => Promise<Record<string, unknown>>;
  },
): MiddlewareHandler<AppEnv> {
  const guard = idempotent(route, { cacheClientErrors: false });
  return async (c, next) => {
    const response = await guard(c, next);
    if (!response || response.status !== 409) return response;
    const conflict = await response.clone().json<{ error?: string }>();
    if (conflict.error !== "idempotency_key_in_progress") return response;

    const eventId = c.req.param("id");
    if (!eventId) return response;
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = options.parse(raw);
    if (!parsed) return response;
    const key = await buildBookingActionKey(c, eventId, options.actionOf(parsed), parsed);
    if (!key) return response;
    const found = await c.var.db.transaction(async (tx) => {
      const hit = await findBookingAction(tx, key);
      if (hit === "miss" || hit.kind === "mismatch") return null;
      return {
        statusCode: hit.statusCode,
        body: await options.hydrate(tx, hit.responseJson),
      };
    });
    if (!found) return response;
    c.header("Idempotent-Replayed", "true");
    return c.json(found.body, found.statusCode as 200);
  };
}

export function parseAddExpected(value: unknown): AddMemberExpected | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const allowed = new Set([
    "chargeSek",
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
  if (obj.displacedSeatIds !== undefined && !isStringArray(obj.displacedSeatIds)) return null;
  if (obj.currentConfirmed !== undefined && !isSafeNonNegInt(obj.currentConfirmed)) return null;
  return {
    chargeSek: obj.chargeSek,
    finalCapacity: obj.finalCapacity,
    displacedOfferCount: obj.displacedOfferCount,
    ...(obj.displacedSeatIds !== undefined
      ? { displacedSeatIds: sortedIds(obj.displacedSeatIds) }
      : {}),
    ...(obj.currentConfirmed !== undefined ? { currentConfirmed: obj.currentConfirmed } : {}),
  };
}

export function parseRemoveExpected(value: unknown): RemoveMemberExpected | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const allowed = new Set([
    "reason",
    "reversedSek",
    "retainedSek",
    "reviewNeededCount",
    "finalCapacity",
    "affectedSeatIds",
    "withdrawnOfferCount",
  ]);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (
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
  if (
    expected.currentConfirmed !== undefined &&
    expected.currentConfirmed !== live.currentConfirmed
  ) {
    return false;
  }
  if (
    expected.displacedSeatIds !== undefined &&
    !sameIds(expected.displacedSeatIds, live.displacedSeatIds)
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
    .innerJoin(rsvp, eq(rsvp.id, guest.rsvpId))
    .where(and(eq(rsvp.eventId, eventId), eq(guest.status, "confirmed")));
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
  if (resolveEventBookingPolicy(e) !== "v2") return zero;

  const reusedIds = new Set<string>();
  const reversibleCandidateIds: string[] = [];

  if (seatScope.includeMember) {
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
  if (gIds.length > 0) {
    const guestRows = await tx
      .select({ activeChargeEntryId: guest.activeChargeEntryId })
      .from(guest)
      .innerJoin(rsvp, eq(guest.rsvpId, rsvp.id))
      .where(and(eq(rsvp.eventId, e.id), eq(rsvp.memberId, memberId), inArray(guest.id, gIds)));
    for (const g of guestRows) {
      if (g.activeChargeEntryId) reversibleCandidateIds.push(g.activeChargeEntryId);
    }
  }

  const allIds = [...new Set([...reusedIds, ...reversibleCandidateIds])];
  if (allIds.length === 0) return zero;

  const reversal = alias(ledgerEntry, "reversal");
  const unreversed = await tx
    .select({ id: ledgerEntry.id, amountSek: ledgerEntry.amountSek })
    .from(ledgerEntry)
    .where(
      and(
        inArray(ledgerEntry.id, allIds),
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
    .innerJoin(rsvp, eq(rsvp.id, guest.rsvpId))
    .innerJoin(member, eq(member.id, rsvp.memberId))
    .where(and(eq(rsvp.eventId, eventId), eq(guest.status, "offered")));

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
): Promise<AddMemberPreview> {
  const policy = resolveEventBookingPolicy(e);
  const isV2 = policy === "v2";
  const beforeStart = e.startsAt > now;
  const alreadyConfirmed = existing?.status === "confirmed";
  const currentConfirmed = await countConfirmedSpots(tx, e.id);
  const isFull = !alreadyConfirmed && currentConfirmed >= e.capacity;
  const finalConfirmed = alreadyConfirmed ? currentConfirmed : currentConfirmed + 1;
  const finalCapacity = e.capacity;

  let chargeSek = 0;
  let coveredByPass = false;
  let hasRetainedCharge = false;
  if (e.status === "closed" && !alreadyConfirmed) {
    const fee = await computeSeatFeeSek(tx, e, target.id, null, prepaid);
    chargeSek = fee.feeSek ?? 0;
    coveredByPass = fee.coveredByPass;
    hasRetainedCharge = fee.hasRetainedCharge;
  }

  const requiresWaiterClaim =
    isV2 &&
    e.status === "closed" &&
    beforeStart &&
    (existing?.status === "waitlisted" || existing?.status === "offered");

  let eligibleQueueCount = 0;
  if (isV2 && e.status === "closed" && beforeStart) {
    const { roster } = await loadRoster(tx, e);
    eligibleQueueCount = countEligibleQueue(roster);
  }

  const requiresOverride =
    isV2 &&
    e.status === "closed" &&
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
    beforeStart,
    requiresWaiterClaim,
    eligibleQueueCount,
    requiresOverride,
    displacedOfferCount: displacedSeats.length,
    displacedSeats,
    expected: {
      chargeSek,
      finalCapacity,
      displacedOfferCount: displacedSeats.length,
      displacedSeatIds,
      currentConfirmed,
    },
  };
}

export async function computeRemovePreview(
  tx: Tx,
  clock: Clock,
  e: EventRow,
  actor: CurrentMember,
  row: RsvpRow,
  currentGuests: readonly GuestRow[],
  targetGuest: GuestRow | null,
  requestedReason?: RemoveReason,
  now: Date = clock.now(),
): Promise<RemoveMemberPreview> {
  const policy = resolveEventBookingPolicy(e);
  const isV2 = policy === "v2";
  const beforeStart = e.startsAt > now;
  const [hostMember] = await tx
    .select({ displayName: member.displayName })
    .from(member)
    .where(eq(member.id, row.memberId));
  const hostName = hostMember?.displayName ?? "Member";

  const targetKind = targetGuest ? "guest" : "member";
  const targetStatus = targetGuest ? targetGuest.status : row.status;
  const isSimpleRemoval = !isV2 || e.status === "scheduled" || targetStatus !== "confirmed";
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
        { seatId: row.id, kind: "member", displayName: hostName },
        ...currentGuests
          .filter((g) => isActiveStatus(g.status))
          .map((g) => ({
            seatId: g.id,
            kind: "guest" as const,
            displayName: formatGuestPreviewLabel(g.name, hostName),
          })),
      ];
  const affectedSeatIds = sortedIds(affectedSeats.map((s) => s.seatId));

  const confirmedGuestIds = targetGuest
    ? targetGuest.status === "confirmed"
      ? [targetGuest.id]
      : []
    : currentGuests
        .filter((g) => isActiveStatus(g.status) && g.status === "confirmed")
        .map((g) => g.id);
  const includeMember = !targetGuest && row.status === "confirmed";
  const confirmedRemoved = (includeMember ? 1 : 0) + confirmedGuestIds.length;

  const currentConfirmed = await countConfirmedSpots(tx, e.id);
  const remainingConfirmed = Math.max(0, currentConfirmed - confirmedRemoved);
  const cannotReduceToZero = !isSimpleRemoval && remainingConfirmed < 1;
  const canReduceHeadcount = !isSimpleRemoval && !cannotReduceToZero;
  const capacityBefore = e.capacity;
  const capacityAfter =
    reason === "reduce_headcount" && !cannotReduceToZero ? remainingConfirmed : e.capacity;

  let reversedSek = 0;
  let retainedSek = 0;
  let reviewNeededCount = 0;
  let hasReusedCharge = false;

  if (!isSimpleRemoval) {
    const charges = await inspectSeatCharges(tx, clock, e, row.memberId, {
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
  if (isV2 && e.status === "closed" && beforeStart && !isUnsettledTotalEvent(e)) {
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
    canAdminCorrect: isAdmin && !isSimpleRemoval && e.status === "closed",
    targetKind,
    targetStatus,
    isSimpleRemoval,
    reason,
    payerMemberId: row.memberId,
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
): Promise<CapacityPreview> {
  const policy = resolveEventBookingPolicy(e);
  const isV2 = policy === "v2";
  const beforeStart = e.startsAt > now;
  const { roster, memberById, guestById } = await loadRoster(tx, e);
  const confirmedCount = roster.confirmed.length;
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
        if (!g) continue;
        const host = memberById.get(g.rsvpId);
        if (!host) continue;
        memberIdsToLookup.add(host.memberId);
        chosen.push({
          seatId: g.id,
          kind: "guest",
          memberId: host.memberId,
          guestId: g.id,
          guestName: g.name,
        });
      }
    }

    const nameById = new Map<string, string>();
    if (memberIdsToLookup.size > 0) {
      const mRows = await tx
        .select({ id: member.id, displayName: member.displayName })
        .from(member)
        .where(inArray(member.id, [...memberIdsToLookup]));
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
        if (g.status === "waitlisted" && confirmedHosts.has(g.rsvpId)) offersToIssueCount++;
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
  };
  readonly capacityBefore: number;
  readonly capacityAfter: number;
  readonly reversedSek: number;
  readonly retainedSek: number;
  readonly withdrawnOfferCount: number;
}

export function toStoredRemoveSnapshot(
  view: RsvpView,
  meta: Omit<StoredRemoveSnapshot, "rsvp">,
): StoredRemoveSnapshot {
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
    ...meta,
  };
}

export async function hydrateRemoveActionResponse(
  tx: Tx,
  responseJson: unknown,
): Promise<Record<string, unknown>> {
  const snap = responseJson as StoredRemoveSnapshot;
  const guestIds = snap.rsvp.guests.map((g) => g.id);
  const nameById = new Map<string, string>();
  if (guestIds.length > 0) {
    const rows = await tx
      .select({ id: guest.id, name: guest.name })
      .from(guest)
      .where(inArray(guest.id, guestIds));
    for (const row of rows) nameById.set(row.id, row.name);
  }
  const view: RsvpView = {
    id: snap.rsvp.id,
    status: snap.rsvp.status,
    tier: snap.rsvp.tier,
    ...(snap.rsvp.offerId ? { offerId: snap.rsvp.offerId } : {}),
    ...(snap.rsvp.firstLateCancelledAt
      ? { firstLateCancelledAt: snap.rsvp.firstLateCancelledAt }
      : {}),
    guests: snap.rsvp.guests.map((g) => ({
      id: g.id,
      name: nameById.get(g.id) ?? "Guest",
      status: g.status,
      ...(g.offerId ? { offerId: g.offerId } : {}),
    })),
  };
  return {
    rsvp: view,
    capacityBefore: snap.capacityBefore,
    capacityAfter: snap.capacityAfter,
    reversedSek: snap.reversedSek,
    retainedSek: snap.retainedSek,
    withdrawnOfferCount: snap.withdrawnOfferCount,
  };
}
