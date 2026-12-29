import { apiFetch } from "./client";

export type AdhocFeeMode = "per_person" | "total";
export type BookingPolicy = "legacy" | "v2";

export type MyRsvpStatus =
  | "requested"
  | "confirmed"
  | "waitlisted"
  | "offered"
  | "cancelled"
  | "late_cancelled"
  | "declined";

export interface EventDetail {
  readonly id: string;
  readonly slug: string;
  readonly seriesId: string | null;
  readonly seriesAccessMode?: "open" | "restricted" | null;
  readonly kind: "series" | "member_oneoff" | "admin_oneoff";
  readonly title: string;
  readonly format: string;
  /** ISO 8601, UTC. */
  readonly startsAt: string;
  readonly endsAt: string;
  readonly location: string | null;
  readonly capacity: number;
  readonly adhocFee: number;
  readonly adhocFeeMode?: AdhocFeeMode;
  readonly settledShareSek?: number | null;
  readonly bookingPolicy?: BookingPolicy;
  readonly maxGuestsPerMember: number;
  readonly rsvpCloseAt: string;
  readonly allocationMode: "tiered" | "instant";
  readonly audienceKind?: "all" | "series" | "members";
  readonly audienceLabel?: string | null;
  readonly status: "scheduled" | "closed" | "cancelled" | "completed";
  /** Past events cannot be edited. */
  readonly readOnly: boolean;
  readonly myRsvpStatus?: MyRsvpStatus | null;
}

export interface EventListResponse {
  readonly events: EventDetail[];
  readonly myPassSeriesIds: string[];
  readonly now: string | null;
}

export interface EventViewer {
  readonly canManage: boolean;
  readonly canSeeAttendees: boolean;
  readonly eventOnlyAccess?: boolean;
}

export interface EventWithViewer {
  readonly event: EventDetail;
  readonly viewer: EventViewer;
}

export async function listEventsWithMeta(
  scope: "upcoming" | "past" = "upcoming",
): Promise<EventListResponse> {
  const path = scope === "past" ? "/events?scope=past" : "/events";
  const res = await apiFetch<{
    events: EventDetail[];
    myPassSeriesIds?: string[];
    now?: string | null;
  }>(path);
  return {
    events: res.events,
    myPassSeriesIds: res.myPassSeriesIds ?? [],
    now: res.now ?? null,
  };
}

export async function listEvents(scope: "upcoming" | "past" = "upcoming"): Promise<EventDetail[]> {
  return (await listEventsWithMeta(scope)).events;
}

export function getEventBySlug(slug: string, signal?: AbortSignal): Promise<EventWithViewer> {
  return apiFetch<EventWithViewer>(
    `/events/by-slug/${encodeURIComponent(slug)}`,
    signal ? { signal } : {},
  );
}

export function updateEvent(
  id: string,
  patch: { title?: string; location?: string | null },
): Promise<EventWithViewer> {
  return apiFetch<EventWithViewer>(`/events/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: patch,
  });
}
