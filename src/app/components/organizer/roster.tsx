import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import type { SlotProps } from "../../routes/events/slots";
import {
  getEventAttendees,
  notifyRsvpUpdated,
  RSVP_UPDATED_EVENT,
  type EventAttendeeView,
  type EventAttendeesView,
} from "../rsvp/api";
import { Button, ConfirmDialog, ErrorState, Skeleton, StatusChip } from "../ui";
import "./roster.css";

interface MemberOption {
  readonly id: string;
  readonly displayName: string;
  readonly status: string;
}

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | {
      readonly kind: "ready";
      readonly attendees: EventAttendeesView;
      readonly members: readonly MemberOption[];
    };

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "event_full")
      return "Event is full. Increase capacity or remove someone first.";
    if (err.code === "member_inactive") return "Only active members can be added.";
    if (err.code === "not_eligible") return "That member is not eligible for this event.";
    if (err.code === "event_read_only") return "This event can no longer be modified.";
  }
  return "Could not update the roster. Please try again.";
}

function UserPlusIcon() {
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
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

export function OrganizerRosterPanel({ event, viewer }: SlotProps) {
  const canEdit =
    viewer.canManage &&
    !event.readOnly &&
    event.status !== "cancelled" &&
    event.status !== "completed";

  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [selectedId, setSelectedId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<EventAttendeeView | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const addKeyRef = useRef(newIdempotencyKey());
  const removeKeyRef = useRef(newIdempotencyKey());

  const retry = useCallback(() => {
    setState({ kind: "loading" });
    setReloadKey((k) => k + 1);
  }, []);

  useEffect(() => {
    if (!canEdit) return;
    const ctrl = new AbortController();
    Promise.all([
      getEventAttendees(event.id, ctrl.signal),
      apiFetch<{ members: MemberOption[] }>("/members", { signal: ctrl.signal }),
    ])
      .then(([attendees, memberRes]) => {
        if (ctrl.signal.aborted) return;
        const activeMembers = memberRes.members
          .filter((m) => m.status === "active")
          .sort((a, b) => a.displayName.localeCompare(b.displayName));
        setState({ kind: "ready", attendees, members: activeMembers });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setState({ kind: "error" });
      });
    return () => {
      ctrl.abort();
    };
  }, [canEdit, event.id, reloadKey]);

  useEffect(() => {
    if (!canEdit) return;
    const onUpdate = (e: Event) => {
      const detail = (e as CustomEvent<{ eventId?: string }>).detail;
      if (!detail.eventId || detail.eventId === event.id) {
        setReloadKey((k) => k + 1);
      }
    };
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdate);
    return () => {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdate);
    };
  }, [canEdit, event.id]);

  if (!canEdit) return null;
  if (state.kind === "loading") return <Skeleton label="Loading roster controls" />;
  if (state.kind === "error") {
    return <ErrorState onRetry={retry}>Could not load roster controls.</ErrorState>;
  }

  const { attendees, members } = state;
  const capacity = attendees.capacity || event.capacity;
  const confirmedSpots = attendees.attendees
    .filter((a) => a.status === "confirmed")
    .reduce((sum, a) => sum + 1 + a.guestCount, 0);
  const isFull = confirmedSpots >= capacity;

  const confirmedIds = new Set(
    attendees.attendees.filter((a) => a.status === "confirmed").map((a) => a.memberId),
  );
  const requestedIds = new Set(
    attendees.attendees.filter((a) => a.status === "requested").map((a) => a.memberId),
  );
  const addableMembers = members.filter((m) => !confirmedIds.has(m.id));
  const effectiveSelectedId = addableMembers.some((m) => m.id === selectedId) ? selectedId : "";

  const handleAdd = async () => {
    if (!effectiveSelectedId || busy || isFull) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/events/${encodeURIComponent(event.id)}/roster/add`, {
        method: "POST",
        body: { memberId: effectiveSelectedId },
        idempotencyKey: addKeyRef.current,
      });
      addKeyRef.current = newIdempotencyKey();
      const added = addableMembers.find((m) => m.id === effectiveSelectedId);
      setSelectedId("");
      setNotice(added ? `Added ${added.displayName}.` : "Member added.");
      notifyRsvpUpdated(event.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/events/${encodeURIComponent(event.id)}/roster/remove`, {
        method: "POST",
        body: { memberId: removeTarget.memberId },
        idempotencyKey: removeKeyRef.current,
      });
      removeKeyRef.current = newIdempotencyKey();
      setNotice(`Removed ${removeTarget.displayName}.`);
      setRemoveTarget(null);
      notifyRsvpUpdated(event.id);
    } catch (err) {
      setRemoveTarget(null);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="organizer-roster-heading" className="bcq-roster">
      <div className="bcq-roster__head">
        <h2 id="organizer-roster-heading" className="bcq-roster__title">
          Manage Roster
        </h2>
        <StatusChip tone="neutral">
          <span className="bcq-roster__count">
            {confirmedSpots} / {capacity}
          </span>
        </StatusChip>
      </div>

      <div className="bcq-roster__add">
        <label className="bcq-roster__label" htmlFor="bcq-roster-select">
          Add Member
        </label>
        <div className="bcq-roster__controls">
          <select
            id="bcq-roster-select"
            aria-label="Member to add"
            className="bcq-roster__select"
            value={effectiveSelectedId}
            onChange={(e) => {
              setSelectedId(e.target.value);
            }}
            disabled={busy || isFull || addableMembers.length === 0}
          >
            <option value="">
              {addableMembers.length === 0 ? "All active members confirmed" : "Select a member…"}
            </option>
            {addableMembers.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
                {requestedIds.has(m.id) ? " (Requested)" : ""}
              </option>
            ))}
          </select>
          <Button
            variant={effectiveSelectedId ? "primary" : "secondary"}
            onClick={() => void handleAdd()}
            disabled={busy || isFull || !effectiveSelectedId}
          >
            <UserPlusIcon />
            <span>Add</span>
          </Button>
        </div>
        {isFull ? (
          <p className="bcq-roster__hint">
            Event is full ({confirmedSpots} / {capacity}). Increase capacity or remove someone to
            add a member.
          </p>
        ) : null}
      </div>

      {error ? (
        <p className="bcq-roster__error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="bcq-roster__notice" role="status">
          {notice}
        </p>
      ) : null}

      {attendees.attendees.length > 0 ? (
        <ul className="bcq-roster__list" aria-label="Active roster">
          {attendees.attendees.map((row) => (
            <li key={row.memberId} className="bcq-roster__item">
              <div className="bcq-roster__member">
                <span className="bcq-roster__name">{row.displayName}</span>
                {row.guestCount > 0 ? (
                  <span className="bcq-roster__guests">
                    +{row.guestCount} {row.guestCount === 1 ? "guest" : "guests"}
                  </span>
                ) : null}
              </div>
              <div className="bcq-roster__actions">
                <StatusChip tone={row.status === "confirmed" ? "success" : "neutral"}>
                  {row.status === "confirmed" ? "Confirmed" : "Requested"}
                </StatusChip>
                <button
                  type="button"
                  className="bcq-roster__remove-btn"
                  aria-label={`Remove ${row.displayName}`}
                  onClick={() => {
                    setRemoveTarget(row);
                  }}
                  disabled={busy}
                >
                  <span className="bcq-roster__remove-circle">
                    <RemoveIcon />
                  </span>
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <ConfirmDialog
        open={removeTarget !== null}
        title="Remove member"
        body={
          removeTarget
            ? `Remove ${removeTarget.displayName} from ${event.title}? Any event charge will be reversed.`
            : ""
        }
        confirmLabel="Confirm Remove"
        tone="danger"
        busy={busy}
        onCancel={() => {
          setRemoveTarget(null);
        }}
        onConfirm={() => void handleConfirmRemove()}
      />
    </section>
  );
}
