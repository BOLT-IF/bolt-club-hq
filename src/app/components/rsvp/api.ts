import { apiFetch, newIdempotencyKey } from "../../api/client";
import type { EventDetail } from "../../api/events";

export const RSVP_UPDATED_EVENT = "bcq:rsvp-updated";

export function isClosedAndEditable(e: EventDetail): boolean {
  if (
    e.readOnly ||
    e.status === "cancelled" ||
    e.status === "completed" ||
    new Date(e.startsAt).getTime() <= Date.now()
  ) {
    return false;
  }
  return e.status === "closed" || new Date(e.rsvpCloseAt).getTime() <= Date.now();
}

export function notifyRsvpUpdated(eventId: string, sourceId?: string): void {
  window.dispatchEvent(new CustomEvent(RSVP_UPDATED_EVENT, { detail: { eventId, sourceId } }));
}

export type RsvpStatus =
  | "requested"
  | "confirmed"
  | "waitlisted"
  | "offered"
  | "cancelled"
  | "late_cancelled"
  | "declined";

export interface RsvpView {
  readonly id: string;
  readonly status: RsvpStatus;
  readonly tier: number;
  readonly guests: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly status: RsvpStatus;
  }>;
}

const path = (eventId: string) => `/events/${encodeURIComponent(eventId)}/rsvp`;

export async function getMyRsvp(eventId: string, signal?: AbortSignal): Promise<RsvpView | null> {
  return (await apiFetch<{ rsvp: RsvpView | null }>(path(eventId), signal ? { signal } : {})).rsvp;
}

export interface EventAttendeeView {
  readonly memberId: string;
  readonly displayName: string;
  readonly status: "confirmed" | "requested" | "waitlisted" | "offered";
  readonly guestCount: number;
  /** Older API responses only have guestCount, which does not establish a guest's status. */
  readonly guests?: ReadonlyArray<{
    readonly id?: string;
    readonly status: EventAttendeeView["status"];
    readonly requestedAt: string;
  }>;
  readonly requestedAt: string;
}

export interface DeclinedMemberView {
  readonly memberId: string;
  readonly displayName: string;
  readonly status?: "declined" | "cancelled";
  readonly respondedAt?: string;
}

export interface EventAttendeesView {
  readonly eventId: string;
  readonly capacity: number;
  readonly attendees: readonly EventAttendeeView[];
  readonly declined: readonly DeclinedMemberView[];
}

export async function getEventAttendees(
  eventId: string,
  signal?: AbortSignal,
): Promise<EventAttendeesView> {
  const res = await apiFetch<Partial<EventAttendeesView>>(
    `/events/${encodeURIComponent(eventId)}/attendees`,
    signal ? { signal } : {},
  );
  return {
    eventId: res.eventId ?? eventId,
    capacity: res.capacity ?? 0,
    attendees: Array.isArray(res.attendees) ? res.attendees : [],
    declined: Array.isArray(res.declined) ? res.declined : [],
  };
}

/** `key` is created once per user action, so a retry of the same tap replays instead of repeating. */
export async function putRsvp(
  eventId: string,
  guests: readonly string[],
  key: string = newIdempotencyKey(),
): Promise<RsvpView> {
  const res = await apiFetch<{ rsvp: RsvpView }>(path(eventId), {
    method: "PUT",
    body: { guests },
    idempotencyKey: key,
  });
  notifyRsvpUpdated(eventId);
  return res.rsvp;
}

export async function cancelRsvp(
  eventId: string,
  key: string = newIdempotencyKey(),
): Promise<RsvpView> {
  const res = await apiFetch<{ rsvp: RsvpView }>(path(eventId), {
    method: "DELETE",
    idempotencyKey: key,
  });
  notifyRsvpUpdated(eventId);
  return res.rsvp;
}

export async function declineRsvp(
  eventId: string,
  key: string = newIdempotencyKey(),
): Promise<RsvpView> {
  const res = await apiFetch<{ rsvp: RsvpView }>(`${path(eventId)}/decline`, {
    method: "POST",
    idempotencyKey: key,
  });
  notifyRsvpUpdated(eventId);
  return res.rsvp;
}

export type RosterRemoveReason =
  "simple" | "player_cancelled" | "reduce_headcount" | "admin_correction";

export interface RosterSeatInfo {
  readonly seatId: string;
  readonly kind: "member" | "guest";
  readonly displayName: string;
}

export interface AddMemberExpected {
  readonly chargeSek: number;
  readonly finalCapacity: number;
  readonly displacedOfferCount: number;
  readonly displacedSeatIds: readonly string[];
  readonly currentConfirmed: number;
}

export interface AddMemberPreview {
  readonly policy: "v2" | "legacy";
  readonly eventStatus: EventDetail["status"];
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
  readonly displacedSeats: readonly RosterSeatInfo[];
  readonly expected: AddMemberExpected;
}

export interface RemoveMemberExpected {
  readonly reason: RosterRemoveReason;
  readonly reversedSek: number;
  readonly retainedSek: number;
  readonly reviewNeededCount: number;
  readonly finalCapacity: number;
  readonly affectedSeatIds: readonly string[];
  readonly withdrawnOfferCount: number;
}

export interface RemoveMemberPreview {
  readonly policy: "v2" | "legacy";
  readonly eventStatus: EventDetail["status"];
  readonly isAdmin: boolean;
  readonly canAdminCorrect: boolean;
  readonly targetKind: "member" | "guest";
  readonly targetStatus: RsvpStatus;
  readonly isSimpleRemoval: boolean;
  readonly reason: RosterRemoveReason;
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
  readonly affectedSeats: readonly RosterSeatInfo[];
  readonly withdrawnOfferCount: number;
  readonly expected: RemoveMemberExpected;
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
  readonly bumpedSeats: ReadonlyArray<RosterSeatInfo & { readonly memberId: string }>;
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

export async function previewRosterAdd(
  eventId: string,
  memberId: string,
): Promise<AddMemberPreview> {
  const res = await apiFetch<{ preview: AddMemberPreview }>(
    `/events/${encodeURIComponent(eventId)}/roster/add/preview`,
    { method: "POST", body: { memberId } },
  );
  return res.preview;
}

export async function previewRosterRemove(
  eventId: string,
  input: { memberId: string; guestId?: string; reason?: RosterRemoveReason },
): Promise<RemoveMemberPreview> {
  const res = await apiFetch<{ preview: RemoveMemberPreview }>(
    `/events/${encodeURIComponent(eventId)}/roster/remove/preview`,
    { method: "POST", body: input },
  );
  return res.preview;
}

export async function previewCapacityChange(
  eventId: string,
  capacity: number,
): Promise<CapacityPreview> {
  const res = await apiFetch<{ preview: CapacityPreview }>(
    `/events/${encodeURIComponent(eventId)}/capacity/preview`,
    { method: "POST", body: { capacity } },
  );
  return res.preview;
}
