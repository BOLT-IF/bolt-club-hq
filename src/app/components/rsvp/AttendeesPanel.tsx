import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import { formatRsvpAt } from "../../routes/events/format";
import type { SlotProps } from "../../routes/events/slots";
import { AddPlayerSheet } from "../organizer/AddMemberSheet";
import { RosterRemoveSheet } from "../organizer/RosterRemoveSheet";
import {
  Button,
  ConfirmDialog,
  ErrorState,
  SearchIcon,
  Skeleton,
  SpotsBar,
  StatusChip,
  type StatusTone,
} from "../ui";
import {
  countConfirmedSpotsFromView,
  getEventAttendees,
  notifyRsvpUpdated,
  RSVP_UPDATED_EVENT,
  type EventAttendeeView,
  type EventAttendeesView,
  type IndependentGuestView,
} from "./api";
import "./rsvp.css";

const LARGE_LIST_THRESHOLD = 10;
const PREVIEW_COUNT = 8;

type ActiveTab = "confirmed" | "waiting" | "declined";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly data: EventAttendeesView };

type RemoveTarget =
  | {
      readonly kind: "member";
      readonly member: Omit<EventAttendeeView, "status"> & {
        status: EventAttendeeView["status"] | "late_cancelled";
      };
    }
  | {
      readonly kind: "guest";
      readonly hostMemberId: string;
      readonly hostDisplayName: string;
      readonly guestId: string;
      readonly label: string;
      readonly status: EventAttendeeView["status"] | "late_cancelled";
    };

const ATTENDEE_CHIP: Record<
  EventAttendeeView["status"],
  { readonly label: string; readonly tone: StatusTone }
> = {
  confirmed: { label: "Confirmed", tone: "success" },
  requested: { label: "Requested", tone: "info" },
  waitlisted: { label: "Waitlisted", tone: "warning" },
  offered: { label: "Spot Offered", tone: "warning" },
};

function hostGuestSummary(member: EventAttendeeView): string | null {
  const guests = member.guests;
  if (!guests || guests.length === 0) return null;
  const confirmed = guests.filter((g) => g.status === "confirmed").length;
  const waiting = guests.length - confirmed;
  const parts: string[] = [];
  if (confirmed > 0) {
    parts.push(`${String(confirmed)} ${confirmed === 1 ? "guest" : "guests"} confirmed`);
  }
  if (waiting > 0) {
    parts.push(
      confirmed > 0
        ? `${String(waiting)} waiting`
        : `${String(waiting)} ${waiting === 1 ? "guest" : "guests"} waiting`,
    );
  }
  return parts.join(" · ");
}

function removeDescription(target: RemoveTarget, eventTitle: string): string {
  if (target.kind === "guest") {
    if (target.status === "confirmed") {
      return `Remove ${target.label} from ${eventTitle}? ${target.hostDisplayName} keeps their spot. This releases 1 confirmed spot and reverses any charge for this guest.`;
    }
    return `Remove ${target.label} from ${eventTitle}? ${target.hostDisplayName} keeps their spot and this guest is removed from the waitlist.`;
  }
  const member = target.member;
  if (member.guests === undefined && member.guestCount > 0) {
    const guestLabel = `${String(member.guestCount)} ${member.guestCount === 1 ? "guest" : "guests"}`;
    return `Remove ${member.displayName} and ${guestLabel} from ${eventTitle}? Any event charges will be reversed.`;
  }
  const guests = member.guests ?? [];
  if (guests.length === 0) {
    return `Remove ${member.displayName} from ${eventTitle}? Any event charge will be reversed.`;
  }
  const confirmedReleased =
    (member.status === "confirmed" ? 1 : 0) + guests.filter((g) => g.status === "confirmed").length;
  const waitingRemoved = guests.filter((g) => g.status !== "confirmed").length;
  const guestLabel = `${String(guests.length)} ${guests.length === 1 ? "guest" : "guests"}`;
  if (confirmedReleased === 0 && waitingRemoved > 0) {
    return `Remove ${member.displayName} and ${guestLabel} from ${eventTitle}? This removes them from the waitlist. Any event charges will be reversed.`;
  }
  const clauses: string[] = [];
  if (confirmedReleased > 0) {
    clauses.push(
      `releases ${String(confirmedReleased)} confirmed ${confirmedReleased === 1 ? "spot" : "spots"}`,
    );
  }
  if (waitingRemoved > 0) {
    clauses.push(
      `removes ${String(waitingRemoved)} ${waitingRemoved === 1 ? "guest" : "guests"} from the waitlist`,
    );
  }
  return `Remove ${member.displayName} and ${guestLabel} from ${eventTitle}? This ${clauses.join(" and ")}. Any event charges will be reversed.`;
}

// Each seat has its own status. Organizers can remove a member or an individual guest with an id.
function rosterSeats(
  attendees: readonly EventAttendeeView[],
  independentGuests: readonly IndependentGuestView[],
  instant: boolean,
) {
  const members = attendees.map((member) => ({
    key: member.memberId,
    member,
    host: null,
    independentHost: null,
    isIndependent: false,
    guestId: null,
    displayName: member.displayName,
    status: member.status,
    requestedAt: member.requestedAt,
  }));
  const linkedGuests = attendees.flatMap((host) =>
    (host.guests ?? []).map((guest, index) => ({
      ...guest,
      key: `guest:${host.memberId}:${guest.id ?? String(index)}`,
      member: null,
      host,
      independentHost: null,
      isIndependent: false,
      guestId: guest.id ?? null,
      displayName: `Guest ${String(index + 1)} of ${host.displayName}`,
    })),
  );
  const indepGuests = independentGuests.map((guest, index) => ({
    key: `indep:${guest.id ?? `${guest.hostMemberId}:${String(index)}`}`,
    member: null,
    host: null,
    independentHost: { memberId: guest.hostMemberId, displayName: guest.hostDisplayName },
    isIndependent: true,
    guestId: guest.id ?? null,
    displayName: `Guest of ${guest.hostDisplayName}`,
    status: guest.status,
    requestedAt: guest.requestedAt,
  }));
  const guests = [...linkedGuests, ...indepGuests];
  const byTime = (a: { requestedAt: string }, b: { requestedAt: string }) =>
    a.requestedAt.localeCompare(b.requestedAt);
  return instant ? [...members, ...guests].sort(byTime) : [...members, ...guests.sort(byTime)];
}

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

/**
 * Adaptive 3-segment attendee roster (`AttendeesSlot`):
 * - Dynamic segments (only shown when > 1 bucket exists): Confirmed, Waitlist/Requested
 *   (covers requested, waitlisted, offered), and Not Going (declined + cancelled).
 * - Scales smoothly from 4-player sessions to 35+ club sessions: rosters over 10 rows
 *   automatically gain a rank-preserving inline search filter and "Show all N" progressive
 *   disclosure so Organizer Tools stays within one short scroll.
 * - Shows compact Stockholm RSVP timestamps on every row.
 * - Organizers (`viewer.canManage`) on editable events get inline `+ Add` and `×` remove controls.
 */
export function AttendeesPanel({ event, viewer }: SlotProps) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [tabChoice, setTabChoice] = useState<ActiveTab | null>(null);
  const [prevTab, setPrevTab] = useState<ActiveTab>("confirmed");
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null);
  const [removing, setRemoving] = useState(false);
  const [rosterNotice, setRosterNotice] = useState<string | null>(null);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const removeKeyRef = useRef(newIdempotencyKey());
  const reqRef = useRef<{ seq: number; ctrl: AbortController | null }>({ seq: 0, ctrl: null });
  const tabRefs = useRef<Partial<Record<ActiveTab, HTMLButtonElement | null>>>({});

  const canManageRoster =
    viewer.canManage &&
    !event.readOnly &&
    event.status !== "cancelled" &&
    event.status !== "completed";

  const load = useCallback(() => {
    reqRef.current.ctrl?.abort();
    const seq = reqRef.current.seq + 1;
    const ctrl = new AbortController();
    reqRef.current = { seq, ctrl };
    getEventAttendees(event.id, ctrl.signal)
      .then((data) => {
        if (reqRef.current.seq !== seq) return;
        setState({ kind: "ready", data });
      })
      .catch(() => {
        if (reqRef.current.seq !== seq || ctrl.signal.aborted) return;
        setState({ kind: "error" });
      });
  }, [event.id]);

  useEffect(() => {
    if (!viewer.canSeeAttendees || event.status === "cancelled") return;
    load();
    return () => {
      reqRef.current.ctrl?.abort();
      reqRef.current.seq += 1;
      reqRef.current.ctrl = null;
    };
  }, [viewer.canSeeAttendees, event.status, load]);

  useEffect(() => {
    if (!viewer.canSeeAttendees || event.status === "cancelled") return;
    const onUpdate = (e: Event) => {
      const detail = (e as CustomEvent<{ eventId?: string } | undefined>).detail;
      if (!detail?.eventId || detail.eventId === event.id) {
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
  const independentGuests = useMemo(() => readyData?.independentGuests ?? [], [readyData]);
  const declined = useMemo(() => readyData?.declined ?? [], [readyData]);
  const caps = readyData?.organizerCapabilities;
  const canAdd = caps ? caps.canAdd : canManageRoster;
  const canRemove = caps ? caps.canRemove || caps.canAdminCorrect : canManageRoster;

  const seats = useMemo(
    () => rosterSeats(attendees, independentGuests, event.allocationMode === "instant"),
    [attendees, independentGuests, event.allocationMode],
  );

  const confirmedRows = useMemo(
    () =>
      seats.filter((a) => a.status === "confirmed").map((row, index) => ({ row, rank: index + 1 })),
    [seats],
  );

  const waitingRows = useMemo(() => {
    const waiting = seats.filter((a) => a.status !== "confirmed");
    const sorted = [...waiting].sort((a, b) => {
      const aOff = a.status === "offered" ? 0 : 1;
      const bOff = b.status === "offered" ? 0 : 1;
      if (aOff !== bOff) return aOff - bOff;
      return a.requestedAt.localeCompare(b.requestedAt);
    });
    return sorted.map((row) => ({ row, rank: null as number | null }));
  }, [seats]);

  const hasWaitlistStatus = useMemo(
    () => waitingRows.some((e) => e.row.status === "waitlisted" || e.row.status === "offered"),
    [waitingRows],
  );
  const waitingLabel = hasWaitlistStatus ? "Waitlist" : "Requested";

  const availableTabs = useMemo(() => {
    const tabs: Array<{ readonly id: ActiveTab; readonly label: string }> = [];
    if (confirmedRows.length > 0 || (waitingRows.length === 0 && declined.length === 0)) {
      tabs.push({ id: "confirmed", label: `Confirmed (${String(confirmedRows.length)})` });
    }
    if (waitingRows.length > 0) {
      tabs.push({ id: "waiting", label: `${waitingLabel} (${String(waitingRows.length)})` });
    }
    if (declined.length > 0) {
      tabs.push({ id: "declined", label: `Not Going (${String(declined.length)})` });
    }
    return tabs;
  }, [confirmedRows.length, waitingRows.length, declined.length, waitingLabel]);

  const activeTab: ActiveTab = useMemo(() => {
    if (tabChoice && availableTabs.some((t) => t.id === tabChoice)) return tabChoice;
    return availableTabs[0]?.id ?? "confirmed";
  }, [availableTabs, tabChoice]);

  if (prevTab !== activeTab) {
    setPrevTab(activeTab);
    setFilter("");
    setExpanded(false);
  }

  const normalizedFilter = filter.trim().toLowerCase();

  const filteredConfirmed = useMemo(() => {
    if (!normalizedFilter) return confirmedRows;
    return confirmedRows.filter((e) => e.row.displayName.toLowerCase().includes(normalizedFilter));
  }, [confirmedRows, normalizedFilter]);

  const filteredWaiting = useMemo(() => {
    if (!normalizedFilter) return waitingRows;
    return waitingRows.filter((e) => e.row.displayName.toLowerCase().includes(normalizedFilter));
  }, [waitingRows, normalizedFilter]);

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
  const confirmedSpots = countConfirmedSpotsFromView(data);
  const hasIncompleteGuestData = attendees.some((a) => a.guestCount > 0 && a.guests === undefined);

  const showTabs = availableTabs.length > 1;
  const activeCount =
    activeTab === "confirmed"
      ? confirmedRows.length
      : activeTab === "waiting"
        ? waitingRows.length
        : declined.length;
  const isLargeActiveList = activeCount > LARGE_LIST_THRESHOLD;
  const isFiltering = normalizedFilter.length > 0;

  const activeEntries = activeTab === "confirmed" ? filteredConfirmed : filteredWaiting;
  const visibleEntries =
    isLargeActiveList && !expanded && !isFiltering
      ? activeEntries.slice(0, PREVIEW_COUNT)
      : activeEntries;
  const visibleDeclined =
    isLargeActiveList && !expanded && !isFiltering
      ? filteredDeclined.slice(0, PREVIEW_COUNT)
      : filteredDeclined;

  const hiddenCount =
    activeTab === "declined"
      ? filteredDeclined.length - visibleDeclined.length
      : activeEntries.length - visibleEntries.length;

  const handleTabSwitch = (next: ActiveTab) => {
    setTabChoice(next);
    setFilter("");
    setExpanded(false);
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget || removing) return;
    const target = removeTarget;
    setRemoving(true);
    setRosterError(null);
    setRosterNotice(null);
    try {
      const body =
        target.kind === "guest"
          ? { memberId: target.hostMemberId, guestId: target.guestId }
          : { memberId: target.member.memberId };
      await apiFetch(`/events/${encodeURIComponent(event.id)}/roster/remove`, {
        method: "POST",
        body,
        idempotencyKey: removeKeyRef.current,
      });
      removeKeyRef.current = newIdempotencyKey();
      setRosterNotice(
        `Removed ${target.kind === "guest" ? target.label : target.member.displayName}.`,
      );
      setRemoveTarget(null);
      notifyRsvpUpdated(event.id);
    } catch (err) {
      setRemoveTarget(null);
      const code = err instanceof ApiError ? (err.body as { error?: string } | null)?.error : null;
      setRosterError(
        code === "event_read_only"
          ? "This event can no longer be modified."
          : target.kind === "guest"
            ? "Could not remove guest. Please try again."
            : "Could not remove member. Please try again.",
      );
    } finally {
      setRemoving(false);
    }
  };

  const searchPlaceholder =
    activeTab === "confirmed"
      ? `Find among ${String(confirmedRows.length)} confirmed…`
      : activeTab === "waiting"
        ? `Find among ${String(waitingRows.length)} ${waitingLabel.toLowerCase()}…`
        : `Find among ${String(declined.length)} not going…`;
  const ListTag = activeTab === "confirmed" ? "ol" : "ul";

  return (
    <section className="bcq-rsvp bcq-attendees" aria-labelledby="attendees-heading">
      <div className="bcq-rsvp__head">
        <div className="bcq-attendees__title-group">
          <h2 id="attendees-heading" className="bcq-rsvp__title">
            Attendees
          </h2>
          <StatusChip tone="neutral">
            <span className="bcq-attendees__count">
              {hasIncompleteGuestData
                ? `— / ${String(capacity)}`
                : `${String(confirmedSpots)} / ${String(capacity)}`}
            </span>
          </StatusChip>
        </div>
        {canAdd ? (
          <button
            type="button"
            className="bcq-attendees__add-btn"
            disabled={hasIncompleteGuestData}
            onClick={() => {
              setRosterError(null);
              setRosterNotice(null);
              setAddOpen(true);
            }}
          >
            <UserPlusIcon />
            <span>Add Player</span>
          </button>
        ) : null}
      </div>

      {hasIncompleteGuestData ? (
        <div className="bcq-rsvp__refresh-error" role="status">
          <p className="bcq-rsvp__hint">Exact seat availability is temporarily unavailable.</p>
          <Button type="button" variant="tonal" onClick={load}>
            Refresh
          </Button>
        </div>
      ) : capacity > 0 ? (
        <SpotsBar taken={confirmedSpots} total={capacity} />
      ) : null}

      {showTabs ? (
        <div
          className={
            availableTabs.length === 3
              ? "bcq-attendees__tabs bcq-attendees__tabs--3"
              : "bcq-attendees__tabs"
          }
          role="tablist"
          aria-label="Roster filter"
        >
          {availableTabs.map((tab, index) => (
            <button
              key={tab.id}
              id={`attendees-tab-${tab.id}`}
              ref={(el) => {
                tabRefs.current[tab.id] = el;
              }}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls="attendees-tabpanel"
              tabIndex={activeTab === tab.id ? 0 : -1}
              className={
                activeTab === tab.id
                  ? "bcq-attendees__tab bcq-attendees__tab--active"
                  : "bcq-attendees__tab"
              }
              onClick={() => {
                handleTabSwitch(tab.id);
              }}
              onKeyDown={(e) => {
                if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                e.preventDefault();
                const step = e.key === "ArrowRight" ? 1 : -1;
                const next =
                  availableTabs[(index + step + availableTabs.length) % availableTabs.length];
                if (!next) return;
                handleTabSwitch(next.id);
                tabRefs.current[next.id]?.focus();
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}

      <div
        id={showTabs ? "attendees-tabpanel" : undefined}
        role={showTabs ? "tabpanel" : undefined}
        aria-labelledby={showTabs ? `attendees-tab-${activeTab}` : undefined}
        className="bcq-rsvp__field"
      >
        {isLargeActiveList || isFiltering ? (
          <div className="bcq-attendees__search">
            <span className="bcq-attendees__search-icon">
              <SearchIcon size={15} />
            </span>
            <input
              type="search"
              aria-label="Filter attendees"
              className="bcq-attendees__search-input"
              placeholder={searchPlaceholder}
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

        {activeTab !== "declined" ? (
          activeCount === 0 ? (
            <p className="bcq-rsvp__hint">
              {declined.length > 0 ? "No one is going yet." : "No one has RSVP'd yet."}
            </p>
          ) : visibleEntries.length === 0 ? (
            <p className="bcq-rsvp__hint">No matching players found</p>
          ) : (
            <>
              <ListTag
                className="bcq-attendees__list"
                aria-label={activeTab === "confirmed" ? "Confirmed attendees" : waitingLabel}
              >
                {visibleEntries.map(({ row, rank }) => {
                  const timestamp = formatRsvpAt(row.requestedAt);
                  const guestSummary = row.member ? hostGuestSummary(row.member) : null;
                  const chip = ATTENDEE_CHIP[row.status];
                  const rowRemoveTarget: RemoveTarget | null = !canRemove
                    ? null
                    : row.member
                      ? { kind: "member", member: row.member }
                      : row.guestId !== null && row.host
                        ? {
                            kind: "guest",
                            hostMemberId: row.host.memberId,
                            hostDisplayName: row.host.displayName,
                            guestId: row.guestId,
                            label: row.displayName,
                            status: row.status,
                          }
                        : row.guestId !== null && row.independentHost
                          ? {
                              kind: "guest",
                              hostMemberId: row.independentHost.memberId,
                              hostDisplayName: row.independentHost.displayName,
                              guestId: row.guestId,
                              label: row.displayName,
                              status: row.status,
                            }
                          : null;
                  return (
                    <li key={row.key} className="bcq-attendees__item">
                      <div className="bcq-attendees__left">
                        {rank !== null ? <span className="bcq-attendees__rank">{rank}</span> : null}
                        <div className="bcq-attendees__name-wrap">
                          <span
                            className={
                              row.member ? "bcq-attendees__name" : "bcq-attendees__guest-name"
                            }
                          >
                            {row.displayName}
                          </span>
                          {timestamp || guestSummary || row.isIndependent ? (
                            <span className="bcq-attendees__meta">
                              {timestamp ? (
                                <time dateTime={row.requestedAt}>{timestamp}</time>
                              ) : null}
                              {timestamp && guestSummary ? " · " : null}
                              {guestSummary}
                              {row.isIndependent ? (
                                <>
                                  {timestamp || guestSummary ? " · " : null}
                                  <span className="bcq-chip bcq-chip--neutral bcq-attendees__indep-chip">
                                    Independent
                                  </span>
                                </>
                              ) : null}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="bcq-attendees__right">
                        <StatusChip tone={chip.tone}>{chip.label}</StatusChip>
                        {rowRemoveTarget ? (
                          <button
                            type="button"
                            className="bcq-attendees__remove-btn"
                            aria-label={`Remove ${row.displayName}`}
                            onClick={() => {
                              setRosterError(null);
                              setRosterNotice(null);
                              setRemoveTarget(rowRemoveTarget);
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
              </ListTag>
              {isLargeActiveList && !isFiltering ? (
                <button
                  type="button"
                  className="bcq-attendees__toggle"
                  onClick={() => {
                    setExpanded((v) => !v);
                  }}
                >
                  {hiddenCount > 0 ? `Show all ${String(activeCount)}` : "Show fewer"}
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
                    const chipLabel =
                      row.status === "late_cancelled"
                        ? "Late Cancelled"
                        : row.status === "cancelled"
                          ? "Cancelled"
                          : "Not Going";
                    const chipTone: StatusTone =
                      row.status === "late_cancelled" ? "warning" : "neutral";
                    return (
                      <li key={row.guestId ?? row.memberId} className="bcq-attendees__item">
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
                        <StatusChip tone={chipTone}>{chipLabel}</StatusChip>
                        {row.status === "late_cancelled" &&
                        caps?.canAdminCorrect &&
                        event.bookingPolicy === "v2" ? (
                          <Button
                            variant="tonal"
                            type="button"
                            aria-label={`Correct cancellation for ${row.displayName}`}
                            onClick={() => {
                              setRemoveTarget(
                                row.guestId
                                  ? {
                                      kind: "guest",
                                      guestId: row.guestId,
                                      hostMemberId: row.memberId,
                                      hostDisplayName: row.displayName,
                                      label: row.displayName,
                                      status: "late_cancelled",
                                    }
                                  : {
                                      kind: "member",
                                      member: {
                                        memberId: row.memberId,
                                        displayName: row.displayName,
                                        status: "late_cancelled",
                                        guestCount: 0,
                                        guests: [],
                                        requestedAt: row.respondedAt ?? "",
                                      },
                                    },
                              );
                            }}
                          >
                            Correct
                          </Button>
                        ) : null}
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
      </div>

      {canAdd || canRemove ? (
        <>
          {canAdd && addOpen ? (
            <AddPlayerSheet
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
          {canRemove ? (
            event.bookingPolicy === "v2" ? (
              removeTarget ? (
                <RosterRemoveSheet
                  key={
                    removeTarget.kind === "guest"
                      ? `${removeTarget.hostMemberId}:${removeTarget.guestId}`
                      : removeTarget.member.memberId
                  }
                  open
                  event={event}
                  closedTerm={Boolean(caps?.closedTerm)}
                  target={
                    removeTarget.kind === "guest"
                      ? {
                          memberId: removeTarget.hostMemberId,
                          guestId: removeTarget.guestId,
                          label: removeTarget.label,
                          status: removeTarget.status,
                        }
                      : {
                          memberId: removeTarget.member.memberId,
                          label: removeTarget.member.displayName,
                          status: removeTarget.member.status,
                        }
                  }
                  onClose={() => {
                    setRemoveTarget(null);
                  }}
                  onRemoved={(label) => {
                    const status =
                      removeTarget.kind === "guest"
                        ? removeTarget.status
                        : removeTarget.member.status;
                    setRosterNotice(
                      status === "late_cancelled"
                        ? `Corrected the cancellation for ${label}.`
                        : `Removed ${label}.`,
                    );
                  }}
                />
              ) : null
            ) : (
              <ConfirmDialog
                open={removeTarget !== null}
                title={removeTarget?.kind === "guest" ? "Remove guest" : "Remove member"}
                description={removeTarget ? removeDescription(removeTarget, event.title) : ""}
                confirmLabel="Confirm Remove"
                destructive
                onCancel={() => {
                  setRemoveTarget(null);
                }}
                onConfirm={() => void handleConfirmRemove()}
              />
            )
          ) : null}
        </>
      ) : null}
    </section>
  );
}
