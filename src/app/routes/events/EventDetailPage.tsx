import { useEffect, useState } from "react";

import { ApiError } from "../../api/client";
import { getEventBySlug, type EventWithViewer } from "../../api/events";
import { EmptyState, ErrorState, Skeleton, StatusChip } from "../../components/ui";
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
      <EmptyState title="This event is invite-only">
        You aren&apos;t in the invited group for this event. Ask the organizer if you should be
        added.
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
      <header className="bcq-event__header">
        <h1 id="event-title" className="bcq-page__title">
          {event.title}
        </h1>
        <p className="bcq-event__when">
          {formatWhen(event.startsAt, event.endsAt)}
          {event.location ? (
            <>
              {" · "}
              <span className="bcq-event__location">{event.location}</span>
            </>
          ) : null}
        </p>
        {event.adhocFee > 0 ? (
          <p className="bcq-event__fee">
            {event.kind === "member_oneoff"
              ? `${String(event.adhocFee)} kr · Settled Directly With Organizer (Not Billed by BOLT IF)`
              : `${String(event.adhocFee)} kr · Billed via BOLT HQ`}
          </p>
        ) : null}
        <div className="bcq-event__header-actions">
          <div className="bcq-event__chips">
            <StatusChip>{formatText}</StatusChip>
            {event.kind === "member_oneoff" ? (
              <StatusChip tone="neutral">Member-Organized</StatusChip>
            ) : null}
            {event.audienceLabel ? (
              <StatusChip tone="info">Invited: {event.audienceLabel}</StatusChip>
            ) : null}
            {event.status === "cancelled" ? <StatusChip tone="danger">Cancelled</StatusChip> : null}
            {event.readOnly && event.status !== "cancelled" ? (
              <StatusChip>Past Event</StatusChip>
            ) : null}
          </div>
          <Slot name="ShareSlot" event={event} viewer={viewer} />
        </div>
      </header>

      <Slot name="RsvpSlot" event={event} viewer={viewer} />
      {viewer.canManage ? <Slot name="OrganizerToolsSlot" event={event} viewer={viewer} /> : null}
      {viewer.canSeeAttendees ? <Slot name="AttendeesSlot" event={event} viewer={viewer} /> : null}
    </article>
  );
}
