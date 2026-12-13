import { useEffect, useMemo, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import type { EventDetail } from "../../api/events";
import { notifyRsvpUpdated, type EventAttendeeView } from "../rsvp/api";
import { BottomSheet, StatusChip } from "../ui";

interface MemberOption {
  readonly id: string;
  readonly displayName: string;
  readonly status: string;
}

export interface AddMemberSheetProps {
  readonly open: boolean;
  readonly event: EventDetail;
  readonly attendees: readonly EventAttendeeView[];
  readonly confirmedSpots: number;
  readonly capacity: number;
  readonly onClose: () => void;
  readonly onAdded?: (displayName: string) => void;
}

function SearchIcon() {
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
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}

function PlusIcon() {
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
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </svg>
  );
}

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const code = (err.body as { error?: string } | null)?.error;
    if (code === "event_full") return "Event is full. Increase capacity or remove someone first.";
    if (code === "member_inactive") return "Only active members can be added.";
    if (code === "not_eligible") return "That member is not eligible for this event.";
    if (code === "event_read_only") return "This event can no longer be modified.";
  }
  return "Could not add member. Please try again.";
}

export function AddMemberSheet({
  open,
  event,
  attendees,
  confirmedSpots,
  capacity,
  onClose,
  onAdded,
}: AddMemberSheetProps) {
  const [members, setMembers] = useState<readonly MemberOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [query, setQuery] = useState("");
  const [addingId, setAddingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keyRef = useRef(newIdempotencyKey());

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    apiFetch<{ members: MemberOption[] }>("/members", { signal: ctrl.signal })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        const active = res.members
          .filter((m) => m.status === "active")
          .sort((a, b) => a.displayName.localeCompare(b.displayName));
        setMembers(active);
        setLoadError(false);
        setLoading(false);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setLoadError(true);
          setLoading(false);
        }
      });
    return () => {
      ctrl.abort();
    };
  }, [open]);

  const isFull = confirmedSpots >= capacity;
  const confirmedIds = useMemo(
    () => new Set(attendees.filter((a) => a.status === "confirmed").map((a) => a.memberId)),
    [attendees],
  );
  const waitingStatusById = useMemo(() => {
    const map = new Map<string, EventAttendeeView["status"]>();
    for (const a of attendees) {
      if (a.status !== "confirmed") map.set(a.memberId, a.status);
    }
    return map;
  }, [attendees]);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return members
      .filter((m) => !confirmedIds.has(m.id))
      .filter((m) => !q || m.displayName.toLowerCase().includes(q))
      .sort((a, b) => {
        const aWait = waitingStatusById.has(a.id) ? 0 : 1;
        const bWait = waitingStatusById.has(b.id) ? 0 : 1;
        if (aWait !== bWait) return aWait - bWait;
        return a.displayName.localeCompare(b.displayName);
      });
  }, [members, confirmedIds, waitingStatusById, query]);

  const handleAdd = async (m: MemberOption) => {
    if (addingId || isFull) return;
    setAddingId(m.id);
    setError(null);
    try {
      await apiFetch(`/events/${encodeURIComponent(event.id)}/roster/add`, {
        method: "POST",
        body: { memberId: m.id },
        idempotencyKey: keyRef.current,
      });
      keyRef.current = newIdempotencyKey();
      notifyRsvpUpdated(event.id);
      onAdded?.(m.displayName);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAddingId(null);
    }
  };

  return (
    <BottomSheet open={open} title="Add Member" onClose={onClose}>
      <div className="bcq-add-sheet">
        {isFull ? (
          <div className="bcq-rsvp__callout" role="status">
            <p className="bcq-rsvp__callout-text">
              Event is full ({confirmedSpots} / {capacity}). Increase capacity or remove someone
              before adding a member.
            </p>
          </div>
        ) : (
          <>
            <div className="bcq-add-sheet__search">
              <span className="bcq-add-sheet__search-icon">
                <SearchIcon />
              </span>
              <input
                type="search"
                aria-label="Search members"
                className="bcq-add-sheet__input"
                placeholder="Search active members…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                }}
              />
            </div>

            {error ? (
              <p role="alert" className="bcq-rsvp__error">
                {error}
              </p>
            ) : null}

            {loading ? (
              <p className="bcq-rsvp__hint">Loading active members…</p>
            ) : loadError ? (
              <p role="alert" className="bcq-rsvp__error">
                Couldn&apos;t load member list. Please try again.
              </p>
            ) : candidates.length === 0 ? (
              <p className="bcq-rsvp__hint">
                {query.trim()
                  ? "No matching members found"
                  : "All active members are already confirmed"}
              </p>
            ) : (
              <ul className="bcq-add-sheet__list" aria-label="Eligible members">
                {candidates.map((m) => {
                  const waitStatus = waitingStatusById.get(m.id);
                  const waitLabel =
                    waitStatus === "offered"
                      ? "Offered"
                      : waitStatus === "waitlisted"
                        ? "Waitlisted"
                        : waitStatus === "requested"
                          ? "Requested"
                          : null;
                  const busyThis = addingId === m.id;
                  return (
                    <li key={m.id} className="bcq-add-sheet__item">
                      <button
                        type="button"
                        className="bcq-add-sheet__row"
                        disabled={addingId !== null}
                        onClick={() => void handleAdd(m)}
                      >
                        <span className="bcq-add-sheet__name">{m.displayName}</span>
                        <span className="bcq-add-sheet__right">
                          {waitLabel ? (
                            <StatusChip tone={waitStatus === "offered" ? "warning" : "neutral"}>
                              {waitLabel}
                            </StatusChip>
                          ) : null}
                          <span className="bcq-add-sheet__plus">
                            {busyThis ? "Adding…" : <PlusIcon />}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </BottomSheet>
  );
}
