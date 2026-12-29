import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { listEventsWithMeta, type EventDetail } from "../../api/events";
import {
  Button,
  ChevronRightIcon,
  EmptyState,
  ErrorState,
  Skeleton,
  StatusChip,
  type StatusTone,
} from "../../components/ui";
import { cx } from "../../lib/cx";
import { navigate } from "../../lib/navigate";
import { formatWhen } from "./format";
import { filterByPassSeries, groupUpcomingEvents, type EventGroup } from "./grouping";
import "./events.css";

type FilterMode = "all" | "passes";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | {
      readonly kind: "ready";
      readonly events: EventDetail[];
      readonly myPassSeriesIds: string[];
      readonly now: Date;
    };

function resolveNow(iso: string | null): Date {
  if (iso) {
    const parsed = new Date(iso);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function eventStatusChip(
  event: EventDetail,
): { readonly tone: StatusTone; readonly label: string } | null {
  if (event.status === "cancelled") {
    return { tone: "danger", label: "Cancelled" };
  }
  switch (event.myRsvpStatus) {
    case "confirmed":
      return { tone: "success", label: "Confirmed" };
    case "requested":
      return { tone: "info", label: "Requested" };
    case "waitlisted":
      return { tone: "warning", label: "Waitlisted" };
    case "offered":
      return { tone: "warning", label: "Spot Offered" };
    case "declined":
      return { tone: "neutral", label: "Declined" };
    default:
      return null;
  }
}

function ChevronDownIcon({ open }: { readonly open: boolean }) {
  return (
    <span
      className={cx("bcq-events-later__chevron", open && "bcq-events-later__chevron--open")}
      aria-hidden="true"
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </span>
  );
}

function EventGroupSection({ group }: { readonly group: EventGroup }) {
  const headingId = `events-group-${group.key}`;
  return (
    <section className="bcq-events-group" aria-labelledby={headingId}>
      <h2 id={headingId} className="bcq-events-group__label">
        {group.label}
      </h2>
      <ul className="bcq-events">
        {group.events.map((e) => {
          const chip = eventStatusChip(e);
          return (
            <li key={e.id}>
              <a
                className="bcq-events__item"
                href={`/events/${e.slug}`}
                onClick={(click) => {
                  if (click.metaKey || click.ctrlKey || click.shiftKey || click.button !== 0)
                    return;
                  click.preventDefault();
                  navigate(`/events/${e.slug}`);
                }}
              >
                <span className="bcq-events__main">
                  <span className="bcq-events__top">
                    <span className="bcq-events__title">{e.title}</span>
                    {chip ? (
                      <span className="bcq-events__badge">
                        <StatusChip tone={chip.tone}>{chip.label}</StatusChip>
                      </span>
                    ) : null}
                  </span>
                  <span className="bcq-events__meta">
                    {formatWhen(e.startsAt, e.endsAt)}
                    {e.location ? ` · ${e.location}` : ""}
                  </span>
                </span>
                <span className="bcq-events__chevron" aria-hidden="true">
                  <ChevronRightIcon />
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function EventListPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState<FilterMode>("all");
  const [showLater, setShowLater] = useState(false);
  const [notice, setNotice] = useState<string | null>(() => {
    try {
      const raw = window.sessionStorage.getItem("bcq:events-notice");
      if (!raw) return null;
      window.sessionStorage.removeItem("bcq:events-notice");
      const parsed = JSON.parse(raw) as {
        message?: unknown;
        eventTitle?: unknown;
        reason?: unknown;
      } | null;
      if (parsed?.reason === "revoked" && typeof parsed.message === "string") {
        return parsed.message;
      }
      const title =
        typeof parsed?.eventTitle === "string" && parsed.eventTitle.trim().length > 0
          ? parsed.eventTitle.trim()
          : null;
      if (title) {
        return `You cancelled your booking for ${title} and no longer have access to that invite-only event.`;
      }
      return typeof parsed?.message === "string" ? parsed.message : null;
    } catch {
      return null;
    }
  });

  const allRadioRef = useRef<HTMLButtonElement>(null);
  const passesRadioRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let cancelled = false;
    listEventsWithMeta("upcoming")
      .then((res) => {
        if (!cancelled) {
          setState({
            kind: "ready",
            events: res.events,
            myPassSeriesIds: res.myPassSeriesIds,
            now: resolveNow(res.now),
          });
        }
      })
      .catch(() => {
        if (!cancelled) setState({ kind: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const retry = useCallback(() => {
    setState({ kind: "loading" });
    setAttempt((n) => n + 1);
  }, []);

  const view = useMemo(() => {
    if (state.kind !== "ready" || state.events.length === 0) return null;
    const passSet = new Set(state.myPassSeriesIds);
    const passEvents = filterByPassSeries(state.events, passSet);
    const showFilter =
      state.myPassSeriesIds.length > 0 &&
      passEvents.length > 0 &&
      passEvents.length < state.events.length;
    const activeFilter: FilterMode = showFilter ? filter : "all";
    const visibleEvents = activeFilter === "passes" ? passEvents : state.events;
    const grouped = groupUpcomingEvents(visibleEvents, state.now);
    return { showFilter, activeFilter, grouped };
  }, [state, filter]);

  const onFilterKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (
        event.key !== "ArrowLeft" &&
        event.key !== "ArrowRight" &&
        event.key !== "ArrowUp" &&
        event.key !== "ArrowDown"
      ) {
        return;
      }
      event.preventDefault();
      const next: FilterMode = filter === "all" ? "passes" : "all";
      setFilter(next);
      (next === "all" ? allRadioRef : passesRadioRef).current?.focus();
    },
    [filter],
  );

  return (
    <section aria-labelledby="events-title">
      <div className="bcq-events__head">
        <h1 id="events-title" className="bcq-page__title">
          Events
        </h1>
        <a
          className="bcq-btn bcq-btn--tonal"
          href="/events/new"
          onClick={(click) => {
            if (click.metaKey || click.ctrlKey || click.shiftKey || click.button !== 0) return;
            click.preventDefault();
            navigate("/events/new");
          }}
        >
          New Event
        </a>
      </div>
      {notice ? (
        <div className="bcq-events-notice" role="status">
          <p className="bcq-events-notice__text">{notice}</p>
          <div className="bcq-events-notice__actions">
            <a
              className="bcq-chevron-link"
              href="/history"
              onClick={(click) => {
                if (click.metaKey || click.ctrlKey || click.shiftKey || click.button !== 0) return;
                click.preventDefault();
                navigate("/history");
              }}
            >
              <span>Attendance History</span>
              <ChevronRightIcon />
            </a>
            <Button
              type="button"
              variant="tonal"
              className="bcq-btn--compact"
              onClick={() => {
                setNotice(null);
              }}
            >
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
      {state.kind === "loading" ? <Skeleton label="Loading events" /> : null}
      {state.kind === "error" ? (
        <ErrorState onRetry={retry}>We couldn&apos;t load the events.</ErrorState>
      ) : null}
      {state.kind === "ready" && state.events.length === 0 ? (
        <EmptyState title="No Upcoming Events">New sessions will show up here.</EmptyState>
      ) : null}
      {view ? (
        <>
          {view.showFilter ? (
            <div
              className="bcq-segmented bcq-events__filter"
              role="radiogroup"
              aria-label="Filter events"
            >
              <button
                ref={allRadioRef}
                type="button"
                role="radio"
                aria-checked={view.activeFilter === "all"}
                tabIndex={view.activeFilter === "all" ? 0 : -1}
                className="bcq-segmented__btn"
                onClick={() => {
                  setFilter("all");
                }}
                onKeyDown={onFilterKeyDown}
              >
                All
              </button>
              <button
                ref={passesRadioRef}
                type="button"
                role="radio"
                aria-checked={view.activeFilter === "passes"}
                tabIndex={view.activeFilter === "passes" ? 0 : -1}
                className="bcq-segmented__btn"
                onClick={() => {
                  setFilter("passes");
                }}
                onKeyDown={onFilterKeyDown}
              >
                My Passes
              </button>
            </div>
          ) : null}
          <div className="bcq-events-sections">
            {view.grouped.visibleGroups.map((group) => (
              <EventGroupSection key={group.key} group={group} />
            ))}
            {view.grouped.laterCount > 0 ? (
              <div className="bcq-events-later">
                <button
                  type="button"
                  className="bcq-btn bcq-btn--tonal bcq-btn--block bcq-events-later__toggle"
                  aria-expanded={showLater}
                  onClick={() => {
                    setShowLater((open) => !open);
                  }}
                >
                  <span>
                    {showLater ? "Hide Later" : "Show Later"} ({view.grouped.laterCount})
                  </span>
                  <ChevronDownIcon open={showLater} />
                </button>
                {showLater ? (
                  <div className="bcq-events-sections">
                    {view.grouped.laterGroups.map((group) => (
                      <EventGroupSection key={group.key} group={group} />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
