import { useCallback, useEffect, useRef, useState } from "react";

import type { SlotProps } from "../../routes/events/slots";
import { ErrorState, Skeleton, StatusChip } from "../ui";
import { getEventAttendees, RSVP_UPDATED_EVENT, type EventAttendeesView } from "./api";
import "./rsvp.css";

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly data: EventAttendeesView };

/** Member-visible attendee list (`AttendeesSlot`): confirmed first, then requested, in order of saying yes. */
export function AttendeesPanel({ event, viewer }: SlotProps) {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const { signal } = controller;

    getEventAttendees(event.id, signal)
      .then((data) => {
        if (!signal.aborted) setState({ kind: "ready", data });
      })
      .catch(() => {
        if (!signal.aborted) setState({ kind: "error" });
      });
  }, [event.id]);

  useEffect(() => {
    if (!viewer.canSeeAttendees || event.status === "cancelled") return;
    load();
    return () => {
      controllerRef.current?.abort();
    };
  }, [viewer.canSeeAttendees, event.status, load]);

  useEffect(() => {
    if (!viewer.canSeeAttendees || event.status === "cancelled") return;
    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ eventId?: string } | undefined>).detail;
      if (!detail?.eventId || detail.eventId === event.id) {
        load();
      }
    };
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
    };
  }, [viewer.canSeeAttendees, event.status, event.id, load]);

  if (!viewer.canSeeAttendees || event.status === "cancelled") return null;

  if (state.kind === "loading") {
    return (
      <section className="bcq-rsvp bcq-attendees" aria-label="Attendees">
        <Skeleton lines={3} />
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

  return (
    <section className="bcq-rsvp bcq-attendees" aria-labelledby="attendees-heading">
      <div className="bcq-rsvp__head">
        <h2 id="attendees-heading" className="bcq-rsvp__title">
          Attendees
        </h2>
        <StatusChip tone="neutral">
          <span className="bcq-attendees__count">
            {confirmedSpots} / {capacity}
          </span>
        </StatusChip>
      </div>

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
                <StatusChip tone={row.status === "confirmed" ? "success" : "neutral"}>
                  {row.status === "confirmed" ? "Confirmed" : "Requested"}
                </StatusChip>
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
    </section>
  );
}
