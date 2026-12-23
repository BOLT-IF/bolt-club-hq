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
