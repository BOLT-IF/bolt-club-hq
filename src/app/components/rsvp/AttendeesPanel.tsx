import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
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

/**
 * Member-visible attendee list (`AttendeesSlot`): confirmed first, then requested, in order of
 * saying yes. Organizers (`viewer.canManage`) on editable events get inline Add Member and Remove
 * controls directly inside this unified roster card.
 */
export function AttendeesPanel({ event, viewer }: SlotProps) {
  const [state, setState] = useState<State>({ kind: "loading" });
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
  const { attendees, declined } = data;
  const capacity = data.capacity || event.capacity;
  const confirmedSpots = attendees
    .filter((a) => a.status === "confirmed")
    .reduce((sum, a) => sum + 1 + a.guestCount, 0);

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

      {attendees.length === 0 ? (
        <p className="bcq-rsvp__hint">
          {declined.length > 0 ? "No one is going yet." : "No one has RSVP'd yet."}
        </p>
      ) : (
        <ol className="bcq-attendees__list" aria-label="Attendees">
          {attendees.map((row, index) => {
            const isFirstRequestedAfterConfirmed =
              index > 0 &&
              attendees[index - 1]?.status === "confirmed" &&
              row.status === "requested";
            const itemClass = isFirstRequestedAfterConfirmed
              ? "bcq-attendees__item bcq-attendees__item--split"
              : "bcq-attendees__item";
            return (
              <li key={row.memberId} className={itemClass}>
                <div className="bcq-attendees__left">
                  <span className="bcq-attendees__rank">{index + 1}</span>
                  <div className="bcq-attendees__name-wrap">
                    <span className="bcq-attendees__name">{row.displayName}</span>
                    {row.guestCount > 0 ? (
                      <span className="bcq-attendees__guests">
                        +{row.guestCount} {row.guestCount === 1 ? "guest" : "guests"}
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
      )}

      {declined.length > 0 ? (
        <div className="bcq-attendees__declined">
          <h3 className="bcq-attendees__subhead">Not Going ({declined.length})</h3>
          <ul className="bcq-attendees__list" aria-label="Not Going">
            {declined.map((row) => (
              <li key={row.memberId} className="bcq-attendees__item">
                <span className="bcq-attendees__name bcq-attendees__name--declined">
                  {row.displayName}
                </span>
                <StatusChip tone="neutral">Not Going</StatusChip>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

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
            busy={removing}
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
