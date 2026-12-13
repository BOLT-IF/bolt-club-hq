import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import { formatRsvpAt } from "../../routes/events/format";
import type { SlotProps } from "../../routes/events/slots";
import { AddMemberSheet } from "../organizer/AddMemberSheet";
import { ConfirmDialog, ErrorState, Skeleton, SpotsBar, StatusChip } from "../ui";
import {
  getEventAttendees,
  notifyRsvpUpdated,
  RSVP_UPDATED_EVENT,
  type EventAttendeeView,
  type EventAttendeesView,
} from "./api";
import "./rsvp.css";

const LARGE_LIST_THRESHOLD = 10;
const PREVIEW_COUNT = 8;

type ActiveTab = "going" | "declined";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly data: EventAttendeesView };

function UserPlusIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <line x1="19" x2="19" y1="8" y2="14" />
      <line x1="22" x2="16" y1="11" y2="11" />
    </svg>
  );
}

function RemoveIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}

/**
 * Adaptive attendee roster (`AttendeesSlot`):
 * - Scales smoothly from small sessions (4–10) to large club sessions (25–35+):
 *   segmented tabs separate Going vs Not Going when declined responses exist;
 *   rosters over 10 rows automatically gain an inline quick filter and progressive
 *   disclosure ("Show all N") so Organizer Tools stays within one short scroll.
 * - Shows a compact Stockholm RSVP timestamp on every row.
 * - Organizers (`viewer.canManage`) on editable events get inline `+ Add` and `×` remove controls.
 */
export function AttendeesPanel({ event, viewer }: SlotProps) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [tabChoice, setTabChoice] = useState<ActiveTab | null>(null);
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<EventAttendeeView | null>(null);
  const [removing, setRemoving] = useState(false);
  const [rosterNotice, setRosterNotice] = useState<string | null>(null);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const removeKeyRef = useRef(newIdempotencyKey());

  const canManageRoster =
    viewer.canManage &&
    !event.readOnly &&
    event.status !== "cancelled" &&
    event.status !== "completed";

  const load = useCallback(
    (signal?: AbortSignal) => {
      getEventAttendees(event.id, signal)
        .then((data) => {
          setState({ kind: "ready", data });
        })
        .catch(() => {
          if (!signal?.aborted) setState({ kind: "error" });
        });
    },
    [event.id],
  );

  useEffect(() => {
    if (!viewer.canSeeAttendees || event.status === "cancelled") return;
    const ctrl = new AbortController();
    load(ctrl.signal);
    return () => {
      ctrl.abort();
    };
  }, [viewer.canSeeAttendees, event.status, load]);

  useEffect(() => {
    if (!viewer.canSeeAttendees || event.status === "cancelled") return;
    const onUpdate = (e: Event) => {
      const detail = (e as CustomEvent<{ eventId?: string }>).detail;
      if (!detail.eventId || detail.eventId === event.id) {
        load();
      }
    };
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdate);
    return () => {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdate);
    };
  }, [viewer.canSeeAttendees, event.status, event.id, load]);

  const readyData = state.kind === "ready" ? state.data : null;
  const attendees = useMemo(() => readyData?.attendees ?? [], [readyData]);
  const declined = useMemo(() => readyData?.declined ?? [], [readyData]);

  const activeTab: ActiveTab = useMemo(() => {
    if (declined.length === 0) return "going";
    if (tabChoice) return tabChoice;
    return attendees.length === 0 ? "declined" : "going";
  }, [attendees.length, declined.length, tabChoice]);

  const rankedAttendees = useMemo(
    () =>
      attendees.map((row, index) => ({
        row,
        rank: index + 1,
        isSplit:
          index > 0 && attendees[index - 1]?.status === "confirmed" && row.status === "requested",
      })),
    [attendees],
  );

  const normalizedFilter = filter.trim().toLowerCase();

  const filteredGoing = useMemo(() => {
    if (!normalizedFilter) return rankedAttendees;
    return rankedAttendees.filter((entry) =>
      entry.row.displayName.toLowerCase().includes(normalizedFilter),
    );
  }, [rankedAttendees, normalizedFilter]);

  const filteredDeclined = useMemo(() => {
    if (!normalizedFilter) return declined;
    return declined.filter((row) => row.displayName.toLowerCase().includes(normalizedFilter));
  }, [declined, normalizedFilter]);

  if (!viewer.canSeeAttendees || event.status === "cancelled") return null;

  if (state.kind === "loading") {
    return (
      <section className="bcq-rsvp bcq-attendees" aria-label="Attendees">
        <Skeleton label="Loading attendees" lines={3} />
      </section>
    );
  }

  if (state.kind === "error") {
    return (
      <section className="bcq-rsvp bcq-attendees" aria-label="Attendees">
        <ErrorState
          onRetry={() => {
            setState({ kind: "loading" });
            load();
          }}
        >
          Couldn&apos;t load attendees.
        </ErrorState>
      </section>
    );
  }

  const { data } = state;
  const capacity = data.capacity || event.capacity;
  const confirmedSpots = attendees
    .filter((a) => a.status === "confirmed")
    .reduce((sum, a) => sum + 1 + a.guestCount, 0);

  const showTabs = declined.length > 0;
  const activeCount = activeTab === "going" ? attendees.length : declined.length;
  const isLargeActiveList = activeCount > LARGE_LIST_THRESHOLD;
  const isFiltering = normalizedFilter.length > 0;

  const visibleGoing =
    isLargeActiveList && !expanded && !isFiltering
      ? filteredGoing.slice(0, PREVIEW_COUNT)
      : filteredGoing;
  const visibleDeclined =
    isLargeActiveList && !expanded && !isFiltering
      ? filteredDeclined.slice(0, PREVIEW_COUNT)
      : filteredDeclined;

  const hiddenCount =
    activeTab === "going"
      ? filteredGoing.length - visibleGoing.length
      : filteredDeclined.length - visibleDeclined.length;

  const handleTabSwitch = (next: ActiveTab) => {
    setTabChoice(next);
    setFilter("");
    setExpanded(false);
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget || removing) return;
    setRemoving(true);
    setRosterError(null);
    setRosterNotice(null);
    try {
      await apiFetch(`/events/${encodeURIComponent(event.id)}/roster/remove`, {
        method: "POST",
        body: { memberId: removeTarget.memberId },
        idempotencyKey: removeKeyRef.current,
      });
      removeKeyRef.current = newIdempotencyKey();
      setRosterNotice(`Removed ${removeTarget.displayName}.`);
      setRemoveTarget(null);
      notifyRsvpUpdated(event.id);
    } catch (err) {
      setRemoveTarget(null);
      const code = err instanceof ApiError ? (err.body as { error?: string } | null)?.error : null;
      setRosterError(
        code === "event_read_only"
          ? "This event can no longer be modified."
          : "Could not remove member. Please try again.",
      );
    } finally {
      setRemoving(false);
    }
  };

  return (
    <section className="bcq-rsvp bcq-attendees" aria-labelledby="attendees-heading">
      <div className="bcq-rsvp__head">
        <div className="bcq-attendees__title-group">
          <h2 id="attendees-heading" className="bcq-rsvp__title">
            Attendees
          </h2>
          <StatusChip tone="neutral">
            <span className="bcq-attendees__count">
              {confirmedSpots} / {capacity}
            </span>
          </StatusChip>
        </div>
        {canManageRoster ? (
          <button
            type="button"
            className="bcq-attendees__add-btn"
            onClick={() => {
              setRosterError(null);
              setRosterNotice(null);
              setAddOpen(true);
            }}
          >
            <UserPlusIcon />
            <span>Add</span>
          </button>
        ) : null}
      </div>

      {capacity > 0 ? <SpotsBar taken={confirmedSpots} total={capacity} /> : null}

      {showTabs ? (
        <div className="bcq-attendees__tabs" role="tablist" aria-label="Roster filter">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "going"}
            className={
              activeTab === "going"
                ? "bcq-attendees__tab bcq-attendees__tab--active"
                : "bcq-attendees__tab"
            }
            onClick={() => {
              handleTabSwitch("going");
            }}
          >
            Going ({attendees.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "declined"}
            className={
              activeTab === "declined"
                ? "bcq-attendees__tab bcq-attendees__tab--active"
                : "bcq-attendees__tab"
            }
            onClick={() => {
              handleTabSwitch("declined");
            }}
          >
            Not Going ({declined.length})
          </button>
        </div>
      ) : null}

      {isLargeActiveList ? (
        <div className="bcq-attendees__search">
          <span className="bcq-attendees__search-icon">
            <SearchIcon />
          </span>
          <input
            type="search"
            aria-label="Filter attendees"
            className="bcq-attendees__search-input"
            placeholder={
              activeTab === "going"
                ? `Find among ${String(attendees.length)} going…`
                : `Find among ${String(declined.length)} not going…`
            }
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
            }}
          />
        </div>
      ) : null}

      {rosterError ? (
        <p role="alert" className="bcq-rsvp__error">
          {rosterError}
        </p>
      ) : null}
      {rosterNotice ? (
        <p role="status" className="bcq-attendees__notice">
          {rosterNotice}
        </p>
      ) : null}

      {activeTab === "going" ? (
        attendees.length === 0 ? (
          <p className="bcq-rsvp__hint">
            {declined.length > 0 ? "No one is going yet." : "No one has RSVP'd yet."}
          </p>
        ) : visibleGoing.length === 0 ? (
          <p className="bcq-rsvp__hint">No matching players found</p>
        ) : (
          <>
            <ol className="bcq-attendees__list" aria-label="Attendees">
              {visibleGoing.map(({ row, rank, isSplit }) => {
                const timestamp = formatRsvpAt(row.requestedAt);
                const itemClass =
                  isSplit && !isFiltering
                    ? "bcq-attendees__item bcq-attendees__item--split"
                    : "bcq-attendees__item";
                return (
                  <li key={row.memberId} className={itemClass}>
                    <div className="bcq-attendees__left">
                      <span className="bcq-attendees__rank">{rank}</span>
                      <div className="bcq-attendees__name-wrap">
                        <span className="bcq-attendees__name">{row.displayName}</span>
                        {timestamp || row.guestCount > 0 ? (
                          <span className="bcq-attendees__meta">
                            {timestamp ? <time dateTime={row.requestedAt}>{timestamp}</time> : null}
                            {timestamp && row.guestCount > 0 ? " · " : null}
                            {row.guestCount > 0 ? (
                              <span className="bcq-attendees__guests-inline">
                                +{row.guestCount} {row.guestCount === 1 ? "guest" : "guests"}
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="bcq-attendees__right">
                      <StatusChip tone={row.status === "confirmed" ? "success" : "neutral"}>
                        {row.status === "confirmed" ? "Confirmed" : "Requested"}
                      </StatusChip>
                      {canManageRoster ? (
                        <button
                          type="button"
                          className="bcq-attendees__remove-btn"
                          aria-label={`Remove ${row.displayName}`}
                          onClick={() => {
                            setRosterError(null);
                            setRosterNotice(null);
                            setRemoveTarget(row);
                          }}
                          disabled={removing}
                        >
                          <span className="bcq-attendees__remove-circle">
                            <RemoveIcon />
                          </span>
                        </button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
            {isLargeActiveList && !isFiltering ? (
              <button
                type="button"
                className="bcq-attendees__toggle"
                onClick={() => {
                  setExpanded((v) => !v);
                }}
              >
                {hiddenCount > 0 ? `Show all ${String(attendees.length)}` : "Show fewer"}
              </button>
            ) : null}
          </>
        )
      ) : (
        <>
          {attendees.length === 0 ? <p className="bcq-rsvp__hint">No one is going yet.</p> : null}
          {visibleDeclined.length === 0 ? (
            <p className="bcq-rsvp__hint">No matching players found</p>
          ) : (
            <>
              <ul className="bcq-attendees__list" aria-label="Not Going">
                {visibleDeclined.map((row) => {
                  const timestamp = formatRsvpAt(row.respondedAt);
                  return (
                    <li key={row.memberId} className="bcq-attendees__item">
                      <div className="bcq-attendees__name-wrap">
                        <span className="bcq-attendees__name bcq-attendees__name--declined">
                          {row.displayName}
                        </span>
                        {timestamp ? (
                          <span className="bcq-attendees__meta">
                            <time dateTime={row.respondedAt}>{timestamp}</time>
                          </span>
                        ) : null}
                      </div>
                      <StatusChip tone="neutral">Not Going</StatusChip>
                    </li>
                  );
                })}
              </ul>
              {isLargeActiveList && !isFiltering ? (
                <button
                  type="button"
                  className="bcq-attendees__toggle"
                  onClick={() => {
                    setExpanded((v) => !v);
                  }}
                >
                  {hiddenCount > 0 ? `Show all ${String(declined.length)}` : "Show fewer"}
                </button>
              ) : null}
            </>
          )}
        </>
      )}

      {canManageRoster ? (
        <>
          {addOpen ? (
            <AddMemberSheet
              open
              event={event}
              attendees={attendees}
              confirmedSpots={confirmedSpots}
              capacity={capacity}
              onClose={() => {
                setAddOpen(false);
              }}
              onAdded={(name) => {
                setRosterNotice(`Added ${name}.`);
              }}
            />
          ) : null}
          <ConfirmDialog
            open={removeTarget !== null}
            title="Remove member"
            description={
              removeTarget
                ? `Remove ${removeTarget.displayName} from ${event.title}? Any event charge will be reversed.`
                : ""
            }
            confirmLabel="Confirm Remove"
            destructive
            onCancel={() => {
              setRemoveTarget(null);
            }}
            onConfirm={() => void handleConfirmRemove()}
          />
        </>
      ) : null}
    </section>
  );
}
