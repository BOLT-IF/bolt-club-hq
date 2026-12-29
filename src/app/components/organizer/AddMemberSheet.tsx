import { useEffect, useMemo, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import type { EventDetail } from "../../api/events";
import {
  notifyRsvpUpdated,
  previewRosterAdd,
  type AddMemberPreview,
  type EventAttendeeView,
} from "../rsvp/api";
import { BottomSheet, Button, StatusChip } from "../ui";
import "./roster.css";

interface MemberOption {
  readonly id: string;
  readonly displayName: string;
  readonly rosterName?: string | null;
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
    if (code === "refresh_required") {
      return "Please refresh the app to load the latest booking rules.";
    }
    if (code === "waiter_must_claim") {
      return "This player is waiting and must claim their own spot before start.";
    }
    if (code === "override_required") {
      return "Confirm overriding the waitlist before adding this player.";
    }
    if (code === "event_full") return "Event is full. Increase capacity or remove someone first.";
    if (code === "member_inactive") return "Only active members can be added.";
    if (code === "not_eligible") return "That member is not eligible for this event.";
    if (code === "event_read_only") return "This event can no longer be modified.";
    if (code === "event_not_settled") return "This split-cost event has no settled share yet.";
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
  const [seriesEligibleIds, setSeriesEligibleIds] = useState<ReadonlySet<string> | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [query, setQuery] = useState("");
  const [addingId, setAddingId] = useState<string | null>(null);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<AddMemberPreview | null>(null);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const keyRef = useRef(newIdempotencyKey());

  const isRestrictedSeries = Boolean(event.seriesId) && event.seriesAccessMode === "restricted";
  const isV2Preview =
    event.bookingPolicy === "v2" &&
    (event.status === "closed" ||
      (event.status === "scheduled" && new Date(event.rsvpCloseAt).getTime() <= nowMs));
  const requiresPreview = isV2Preview || isRestrictedSeries;
  const beforeStart = new Date(event.startsAt).getTime() > nowMs;

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const invitationsPromise =
      isRestrictedSeries && event.seriesId
        ? apiFetch<{
            invited?: Array<{ memberId: string }>;
            automaticAccess?: {
              passHolders?: Array<{ memberId: string }>;
              captains?: Array<{ memberId: string }>;
            };
          }>(`/series/${encodeURIComponent(event.seriesId)}/invitations`, { signal: ctrl.signal })
            .then((inv) => {
              const ids = new Set<string>();
              for (const r of inv.invited ?? []) ids.add(r.memberId);
              for (const p of inv.automaticAccess?.passHolders ?? []) ids.add(p.memberId);
              for (const c of inv.automaticAccess?.captains ?? []) ids.add(c.memberId);
              return ids;
            })
            .catch(() => null)
        : Promise.resolve(null);

    // GET /members already returns active members only ({ id, displayName, rosterName }).
    Promise.all([
      apiFetch<{ members: MemberOption[] }>("/members", { signal: ctrl.signal }),
      invitationsPromise,
    ])
      .then(([res, eligibleIds]) => {
        if (ctrl.signal.aborted) return;
        setNowMs(Date.now());
        const sorted = [...res.members].sort((a, b) => a.displayName.localeCompare(b.displayName));
        setMembers(sorted);
        setSeriesEligibleIds(eligibleIds);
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
  }, [open, isRestrictedSeries, event.seriesId]);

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

  const handleSelect = async (m: MemberOption) => {
    if (addingId || previewingId || isFull) return;
    setError(null);
    setStaleNotice(null);
    if (!requiresPreview) {
      setAddingId(m.id);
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
      return;
    }

    setPreviewingId(m.id);
    try {
      const next = await previewRosterAdd(
        event.id,
        m.id,
        isRestrictedSeries ? { singleEventAccess: true } : {},
      );
      keyRef.current = newIdempotencyKey();
      setPreview(next);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPreviewingId(null);
    }
  };

  const handleConfirmPreview = async () => {
    if (!preview || addingId || preview.isFull || preview.requiresWaiterClaim) return;
    setAddingId(preview.memberId);
    setError(null);
    setStaleNotice(null);
    try {
      await apiFetch(`/events/${encodeURIComponent(event.id)}/roster/add`, {
        method: "POST",
        body: {
          memberId: preview.memberId,
          ...(preview.singleEventAccess ? { singleEventAccess: true } : {}),
          ...(preview.requiresOverride ? { overrideQueue: true } : {}),
          ...(preview.policy === "v2" && preview.eventStatus === "closed"
            ? { expected: preview.expected }
            : {}),
        },
        idempotencyKey: keyRef.current,
      });
      keyRef.current = newIdempotencyKey();
      notifyRsvpUpdated(event.id);
      onAdded?.(preview.memberDisplayName);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { error?: string; preview?: AddMemberPreview } | null;
        if (body?.error === "stale_action" && body.preview) {
          keyRef.current = newIdempotencyKey();
          setPreview(body.preview);
          setStaleNotice("The roster changed. Review the updated consequences before confirming.");
          return;
        }
        if (body?.error === "override_required" && body.preview) {
          keyRef.current = newIdempotencyKey();
          setPreview(body.preview);
          setStaleNotice("A waiting list is active. Confirm displacing the queue to proceed.");
          return;
        }
      }
      setError(errorMessage(err));
    } finally {
      setAddingId(null);
    }
  };

  const footer = preview ? (
    <div className="bcq-roster-footer">
      <Button
        variant="tonal"
        block
        disabled={addingId !== null}
        onClick={() => {
          setPreview(null);
          setError(null);
          setStaleNotice(null);
        }}
      >
        Back
      </Button>
      <Button
        variant="primary"
        block
        disabled={addingId !== null || preview.isFull || preview.requiresWaiterClaim}
        onClick={() => void handleConfirmPreview()}
      >
        {addingId
          ? "Adding…"
          : preview.singleEventAccess
            ? preview.displacedOfferCount > 0 || preview.requiresOverride
              ? "Override & Add"
              : "Add for This Event Only"
            : preview.displacedOfferCount > 0
              ? "Add & Displace"
              : preview.requiresOverride
                ? "Add Ahead of Queue"
                : "Add Member"}
      </Button>
    </div>
  ) : undefined;

  return (
    <BottomSheet open={open} title="Add Member" onClose={onClose} footer={footer}>
      <div className="bcq-add-sheet">
        {preview ? (
          <div className="bcq-roster-preview">
            {staleNotice ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="alert">
                <p className="bcq-roster-card__title">{staleNotice}</p>
              </div>
            ) : null}
            {error ? (
              <p role="alert" className="bcq-rsvp__error">
                {error}
              </p>
            ) : null}
            <div className="bcq-roster-card">
              <dl className="bcq-roster-kv">
                <div className="bcq-roster-kv__row">
                  <dt>Player</dt>
                  <dd>{preview.memberDisplayName}</dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Payer</dt>
                  <dd>{preview.payerDisplayName}</dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Charge</dt>
                  <dd>
                    {preview.chargeSek} kr
                    {preview.coveredByPass
                      ? " (Pass)"
                      : preview.hasRetainedCharge
                        ? " (Retained)"
                        : ""}
                  </dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Capacity</dt>
                  <dd>
                    {preview.currentConfirmed} / {preview.currentCapacity} →{" "}
                    {preview.finalConfirmed} / {preview.finalCapacity}
                  </dd>
                </div>
              </dl>
            </div>

            {preview.singleEventAccess ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">Single-Event Access</p>
                <p className="bcq-rsvp__hint">
                  Not on Invited Players — grants access to this date only, not other dates or
                  season passes.
                  {preview.eventStatus === "scheduled" && event.allocationMode === "tiered"
                    ? " Because RSVPs are still open, this adds a tiered request that confirms when RSVPs close."
                    : ""}
                </p>
              </div>
            ) : null}

            {preview.isFull ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">
                  Event is full ({preview.currentConfirmed} / {preview.currentCapacity}). Increase
                  capacity or remove someone first.
                </p>
              </div>
            ) : null}

            {preview.requiresWaiterClaim ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">
                  This player is waiting and must claim their own spot before start.
                </p>
              </div>
            ) : null}

            {preview.requiresOverride ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">Waitlist Override</p>
                {preview.displacedSeats.length > 0 ? (
                  <>
                    <p className="bcq-rsvp__hint">
                      Adding this player fills the remaining spot and withdraws{" "}
                      {preview.displacedOfferCount}{" "}
                      {preview.displacedOfferCount === 1 ? "offer" : "offers"}:
                    </p>
                    <ul className="bcq-roster-list">
                      {preview.displacedSeats.map((s) => (
                        <li key={s.seatId}>{s.displayName}</li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="bcq-rsvp__hint">
                    This player is being added ahead of {preview.eligibleQueueCount} waiting{" "}
                    {preview.eligibleQueueCount === 1 ? "seat" : "seats"}. Open offers stay active
                    while spots remain.
                  </p>
                )}
              </div>
            ) : null}
          </div>
        ) : isFull ? (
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
                  const waiterBlocked =
                    isV2Preview &&
                    beforeStart &&
                    (waitStatus === "waitlisted" || waitStatus === "offered");
                  const waitLabel =
                    waitStatus === "offered"
                      ? "Offered"
                      : waitStatus === "waitlisted"
                        ? "Waitlisted"
                        : waitStatus === "requested"
                          ? "Requested"
                          : null;
                  const busyThis = addingId === m.id || previewingId === m.id;
                  const isSingleEventOnly =
                    isRestrictedSeries &&
                    seriesEligibleIds !== null &&
                    !seriesEligibleIds.has(m.id) &&
                    !waitStatus;
                  return (
                    <li key={m.id} className="bcq-add-sheet__item">
                      <button
                        type="button"
                        className="bcq-add-sheet__row"
                        disabled={addingId !== null || previewingId !== null || waiterBlocked}
                        onClick={() => void handleSelect(m)}
                      >
                        <span className="bcq-roster-member-wrap">
                          <span className="bcq-add-sheet__name">{m.displayName}</span>
                          {waiterBlocked ? (
                            <span className="bcq-roster-meta-cue">Must claim own spot</span>
                          ) : null}
                        </span>
                        <span className="bcq-add-sheet__right">
                          {isSingleEventOnly ? (
                            <StatusChip tone="info">This Event Only</StatusChip>
                          ) : null}
                          {waitLabel ? (
                            <StatusChip tone={waitStatus === "offered" ? "warning" : "neutral"}>
                              {waitLabel}
                            </StatusChip>
                          ) : null}
                          {waiterBlocked ? null : (
                            <span className="bcq-add-sheet__plus">
                              {busyThis ? "Loading…" : <PlusIcon />}
                            </span>
                          )}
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
