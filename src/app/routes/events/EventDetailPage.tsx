import { useEffect, useState } from "react";

import { ApiError } from "../../api/client";
import { getEventBySlug, type EventWithViewer } from "../../api/events";
import { Button, EmptyState, ErrorState, Skeleton, StatusChip } from "../../components/ui";
import { navigate } from "../../lib/navigate";
import { useRouteParams } from "../registry";
import { formatWhen } from "./format";
import { Slot } from "./slots";
import "./events.css";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "blocked" }
  | { readonly kind: "not_eligible" }
  | { readonly kind: "error" }
  | ({ readonly kind: "ready" } & EventWithViewer);

function CalendarMetaIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect width="18" height="18" x="3" y="4" rx="2" ry="2" />
      <line x1="16" x2="16" y1="2" y2="6" />
      <line x1="8" x2="8" y1="2" y2="6" />
      <line x1="3" x2="21" y1="10" y2="10" />
    </svg>
  );
}

function MapPinMetaIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function FeeMetaIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect width="20" height="14" x="2" y="5" rx="2" />
      <line x1="2" x2="22" y1="10" y2="10" />
    </svg>
  );
}

export function EventDetailPage() {
  const { slug = "" } = useRouteParams();
  const [state, setState] = useState<State>({ kind: "loading" });
  // #207: a retry affordance on the error state (was a dead end offline).
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    getEventBySlug(slug)
      .then((data) => {
        if (!cancelled) setState({ kind: "ready", ...data });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const status = error instanceof ApiError ? error.status : 0;
        const code =
          error instanceof ApiError && typeof error.body === "object" && error.body !== null
            ? (error.body as { error?: unknown }).error
            : null;
        setState({
          kind:
            status === 404
              ? "missing"
              : status === 403 && code === "not_eligible"
                ? "not_eligible"
                : status === 403
                  ? "blocked"
                  : "error",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [slug, attempt]);

  if (state.kind === "loading") return <Skeleton label="Loading event" />;
  if (state.kind === "missing") {
    return (
      <EmptyState title="We couldn't find that event">The link may be old or mistyped.</EmptyState>
    );
  }
  if (state.kind === "not_eligible") {
    return (
      <EmptyState
        title="This Event Is Invite-Only"
        action={
          <Button
            type="button"
            variant="tonal"
            onClick={() => {
              navigate("/events");
            }}
          >
            Back to Events
          </Button>
        }
      >
        You aren&apos;t on the Invited Players list for this event. Contact a series captain or club
        admin if you need access.
      </EmptyState>
    );
  }
  if (state.kind === "blocked") {
    const joinPath = `/join/event/${encodeURIComponent(slug)}`;
    return (
      <EmptyState
        title="Events are for approved members"
        action={
          <a
            className="bcq-btn bcq-btn--secondary"
            href={joinPath}
            onClick={(click) => {
              if (click.metaKey || click.ctrlKey || click.shiftKey || click.button !== 0) return;
              click.preventDefault();
              navigate(joinPath);
            }}
          >
            Request to join
          </a>
        }
      >
        You can see this event once an admin approves your membership.
      </EmptyState>
    );
  }
  if (state.kind === "error")
    return (
      <ErrorState
        onRetry={() => {
          setAttempt((n) => n + 1);
        }}
      >
        We couldn&apos;t load this event.
      </ErrorState>
    );

  const { event, viewer } = state;
  const formatText =
    event.format.length > 0
      ? event.format.charAt(0).toUpperCase() + event.format.slice(1)
      : event.format;

  return (
    <article aria-labelledby="event-title" className="bcq-event">
      <header className="bcq-event-hero">
        <div className="bcq-event-hero__top">
          <div className="bcq-event__chips">
            <StatusChip tone="neutral">{formatText}</StatusChip>
            {event.seriesAccessMode === "restricted" ? (
              <StatusChip tone="info">Invite-Only</StatusChip>
            ) : null}
            {event.kind === "member_oneoff" ? (
              <StatusChip tone="neutral">Member-Organized</StatusChip>
            ) : null}
            {event.audienceLabel ? (
              <StatusChip tone="info">Invited: {event.audienceLabel}</StatusChip>
            ) : null}
            {event.status === "cancelled" ? <StatusChip tone="danger">Cancelled</StatusChip> : null}
            {event.readOnly && event.status !== "cancelled" ? (
              <StatusChip tone="neutral">Past Event</StatusChip>
            ) : null}
          </div>
          <Slot name="ShareSlot" event={event} viewer={viewer} />
        </div>

        <h1 id="event-title" className="bcq-event-hero__title">
          {event.title}
        </h1>

        <ul className="bcq-event-hero__meta" aria-label="Event details">
          <li className="bcq-event-hero__meta-row">
            <span className="bcq-event-hero__meta-icon bcq-event-hero__meta-icon--amber">
              <CalendarMetaIcon />
            </span>
            <span className="bcq-event-hero__meta-primary">
              {formatWhen(event.startsAt, event.endsAt)}
            </span>
          </li>
          {event.location ? (
            <li className="bcq-event-hero__meta-row">
              <span className="bcq-event-hero__meta-icon">
                <MapPinMetaIcon />
              </span>
              <span className="bcq-event-hero__meta-text">{event.location}</span>
            </li>
          ) : null}
          {event.adhocFee > 0 ? (
            <li className="bcq-event-hero__meta-row">
              <span className="bcq-event-hero__meta-icon">
                <FeeMetaIcon />
              </span>
              <div className="bcq-event-hero__meta-stack">
                {event.adhocFeeMode === "total" ? (
                  event.settledShareSek !== null && event.settledShareSek !== undefined ? (
                    <>
                      <span className="bcq-event-hero__meta-primary bcq-tabular-nums">
                        Each attendee pays {String(event.settledShareSek)} kr
                      </span>
                      <span className="bcq-event-hero__meta-sub bcq-tabular-nums">
                        {event.kind === "member_oneoff"
                          ? `${String(event.adhocFee)} kr total · Settled outside the app`
                          : `${String(event.adhocFee)} kr total · Billed via BOLT HQ`}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="bcq-event-hero__meta-primary bcq-tabular-nums">
                        Cost: {String(event.adhocFee)} kr total, split among attendees
                      </span>
                      <span className="bcq-event-hero__meta-sub">
                        {event.status === "cancelled"
                          ? event.kind === "member_oneoff"
                            ? "Event cancelled · Settled outside the app"
                            : "Event cancelled"
                          : event.status === "closed" || event.status === "completed"
                            ? event.kind === "member_oneoff"
                              ? "No attendees confirmed · Settled outside the app"
                              : "No attendees confirmed — no charges"
                            : event.kind === "member_oneoff"
                              ? "Settled outside the app"
                              : "Billed via BOLT HQ when RSVPs close"}
                      </span>
                    </>
                  )
                ) : (
                  <>
                    <span className="bcq-event-hero__meta-primary bcq-tabular-nums">
                      {event.kind === "member_oneoff"
                        ? `${String(event.adhocFee)} kr`
                        : `${String(event.adhocFee)} kr drop-in`}
                    </span>
                    <span className="bcq-event-hero__meta-sub">
                      {event.kind === "member_oneoff"
                        ? "Settled directly with organizer"
                        : "Drop-in price · Billed via BOLT HQ"}
                    </span>
                  </>
                )}
              </div>
            </li>
          ) : null}
        </ul>
      </header>

      <Slot name="RsvpSlot" event={event} viewer={viewer} />
      {viewer.canSeeAttendees ? <Slot name="AttendeesSlot" event={event} viewer={viewer} /> : null}
      {viewer.canManage ? <Slot name="OrganizerToolsSlot" event={event} viewer={viewer} /> : null}
    </article>
  );
}
