import { useEffect, useId, useMemo, useRef, useState } from "react";

import { ApiError, apiFetch, isFinalRefusal, newIdempotencyKey } from "../../api/client";
import type { EventDetail } from "../../api/events";
import {
  addRosterGuest,
  notifyRsvpUpdated,
  previewRosterAdd,
  previewRosterAddGuest,
  type AddGuestPreview,
  type AddMemberPreview,
  type EventAttendeeView,
} from "../rsvp/api";
import { BottomSheet, Button, SearchIcon, StatusChip } from "../ui";
import "./roster.css";

interface MemberOption {
  readonly id: string;
  readonly displayName: string;
}

export interface AddMemberSheetProps {
  readonly open: boolean;
  readonly event: EventDetail;
  readonly attendees: readonly EventAttendeeView[];
  readonly confirmedSpots: number;
  readonly capacity: number;
  readonly attendeesLoading?: boolean;
  readonly attendeesError?: string | null;
  readonly onRetryAttendees?: () => void;
  readonly onClose: () => void;
  readonly onAdded?: (displayName: string) => void;
}

export type AddPlayerSheetProps = AddMemberSheetProps;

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

function CheckIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function isNetworkOrUncertainError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  if (err.status >= 500) return true;
  const code = (err.body as { error?: string } | null)?.error;
  return code === "idempotency_key_in_progress";
}

function errorMessage(err: unknown, fallback = "Could not add player. Please try again."): string {
  if (isNetworkOrUncertainError(err)) {
    return "Connection lost. Tap again to check and finish without double-charging.";
  }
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
    if (code === "rsvp_not_closed") return "Guests can only be added after RSVPs close.";
  }
  return fallback;
}

function WaitlistOverrideCard({
  subject,
  displacedOfferCount,
  displacedSeats,
  eligibleQueueCount,
}: {
  readonly subject: "player" | "guest";
  readonly displacedOfferCount: number;
  readonly displacedSeats: ReadonlyArray<{ readonly seatId: string; readonly displayName: string }>;
  readonly eligibleQueueCount: number;
}) {
  return (
    <div className="bcq-roster-card bcq-roster-card--amber" role="status">
      <p className="bcq-roster-card__title">Waitlist Override</p>
      {displacedSeats.length > 0 ? (
        <>
          <p className="bcq-rsvp__hint">
            Adding this {subject} fills the remaining spot and withdraws {displacedOfferCount}{" "}
            {displacedOfferCount === 1 ? "offer" : "offers"}:
          </p>
          <ul className="bcq-roster-list">
            {displacedSeats.map((s) => (
              <li key={s.seatId}>{s.displayName}</li>
            ))}
          </ul>
        </>
      ) : (
        <p className="bcq-rsvp__hint">
          This {subject} is being added ahead of {eligibleQueueCount} waiting{" "}
          {eligibleQueueCount === 1 ? "seat" : "seats"}. Open offers stay active while spots remain.
        </p>
      )}
    </div>
  );
}

export function AddPlayerSheet({
  open,
  event,
  attendees,
  confirmedSpots,
  capacity,
  attendeesLoading = false,
  attendeesError = null,
  onRetryAttendees,
  onClose,
  onAdded,
}: AddPlayerSheetProps) {
  const [members, setMembers] = useState<readonly MemberOption[]>([]);
  const [seriesEligibleIds, setSeriesEligibleIds] = useState<ReadonlySet<string> | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const [mode, setMode] = useState<"member" | "guest">("member");
  const [query, setQuery] = useState("");
  const [addingId, setAddingId] = useState<string | null>(null);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [memberPreview, setMemberPreview] = useState<AddMemberPreview | null>(null);

  const [guestName, setGuestName] = useState("");
  const [payerQuery, setPayerQuery] = useState("");
  const [selectedPayerId, setSelectedPayerId] = useState<string | null>(null);
  const [payerAgreed, setPayerAgreed] = useState(false);
  const [previewingGuest, setPreviewingGuest] = useState(false);
  const [addingGuest, setAddingGuest] = useState(false);
  const [guestPreview, setGuestPreview] = useState<AddGuestPreview | null>(null);

  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const keyRef = useRef(newIdempotencyKey());

  const guestNameId = useId();
  const guestNameHintId = useId();
  const switchLabelId = useId();
  const switchSubId = useId();

  const isPostClose = !(
    event.status === "scheduled" && new Date(event.rsvpCloseAt).getTime() > nowMs
  );
  const effectiveMode: "member" | "guest" = isPostClose ? mode : "member";
  const isRestrictedSeries = Boolean(event.seriesId) && event.seriesAccessMode === "restricted";
  const isV2Preview = event.bookingPolicy === "v2" && isPostClose;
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
  const requiresPreview = isV2Preview || isRestrictedSeries || (isPostClose && isFull);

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

  const memberCandidates = useMemo(() => {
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

  const payerCandidates = useMemo(() => {
    const q = payerQuery.trim().toLowerCase();
    return members
      .filter((m) => !q || m.displayName.toLowerCase().includes(q))
      .sort((a, b) => {
        const aPlaying = confirmedIds.has(a.id) ? 0 : 1;
        const bPlaying = confirmedIds.has(b.id) ? 0 : 1;
        if (aPlaying !== bPlaying) return aPlaying - bPlaying;
        return a.displayName.localeCompare(b.displayName);
      });
  }, [members, confirmedIds, payerQuery]);

  const selectedPayer = useMemo(
    () => members.find((m) => m.id === selectedPayerId) ?? null,
    [members, selectedPayerId],
  );

  const busyAny = addingId !== null || previewingId !== null || previewingGuest || addingGuest;
  const effectiveLoading = loading || attendeesLoading;
  const effectiveAttendeesError = !attendeesLoading ? attendeesError : null;

  const handleSelectMember = async (m: MemberOption) => {
    if (busyAny) return;
    if (!isPostClose && isFull) return;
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
        if (isFinalRefusal(err)) keyRef.current = newIdempotencyKey();
        setError(errorMessage(err, "Could not add member. Please try again."));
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
      setMemberPreview(next);
    } catch (err) {
      setError(errorMessage(err, "Could not add member. Please try again."));
    } finally {
      setPreviewingId(null);
    }
  };

  const handleConfirmMemberPreview = async () => {
    if (!memberPreview || busyAny || memberPreview.requiresWaiterClaim) return;
    if (memberPreview.isFull && !memberPreview.requiresCapacityBump) return;
    setAddingId(memberPreview.memberId);
    setError(null);
    setStaleNotice(null);
    try {
      await apiFetch(`/events/${encodeURIComponent(event.id)}/roster/add`, {
        method: "POST",
        body: {
          memberId: memberPreview.memberId,
          ...(memberPreview.singleEventAccess ? { singleEventAccess: true } : {}),
          ...(memberPreview.requiresOverride ? { overrideQueue: true } : {}),
          ...(memberPreview.requiresCapacityBump ? { bumpCapacity: true } : {}),
          ...(memberPreview.policy === "v2" || memberPreview.requiresCapacityBump
            ? { expected: memberPreview.expected }
            : {}),
        },
        idempotencyKey: keyRef.current,
      });
      keyRef.current = newIdempotencyKey();
      notifyRsvpUpdated(event.id);
      onAdded?.(memberPreview.memberDisplayName);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { error?: string; preview?: AddMemberPreview } | null;
        if ((body?.error === "stale_action" || body?.error === "event_full") && body.preview) {
          keyRef.current = newIdempotencyKey();
          setMemberPreview(body.preview);
          setStaleNotice(
            "The roster changed while you were reviewing. Confirm the updated capacity and fee below.",
          );
          return;
        }
        if (body?.error === "override_required" && body.preview) {
          keyRef.current = newIdempotencyKey();
          setMemberPreview(body.preview);
          setStaleNotice("A waiting list is active. Confirm displacing the queue to proceed.");
          return;
        }
      }
      if (isFinalRefusal(err)) {
        keyRef.current = newIdempotencyKey();
      }
      setError(errorMessage(err, "Could not add member. Please try again."));
    } finally {
      setAddingId(null);
    }
  };

  const trimmedGuestName = guestName.trim();
  const canReviewGuest =
    trimmedGuestName.length >= 1 &&
    trimmedGuestName.length <= 80 &&
    selectedPayerId !== null &&
    payerAgreed &&
    !busyAny;

  const handleReviewGuest = async () => {
    const hostMemberId = selectedPayerId;
    if (
      !hostMemberId ||
      trimmedGuestName.length < 1 ||
      trimmedGuestName.length > 80 ||
      !payerAgreed ||
      busyAny
    ) {
      return;
    }
    setPreviewingGuest(true);
    setError(null);
    setStaleNotice(null);
    try {
      const next = await previewRosterAddGuest(event.id, {
        hostMemberId,
        guestName: trimmedGuestName,
      });
      keyRef.current = newIdempotencyKey();
      setGuestPreview(next);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const code = (err.body as { error?: string } | null)?.error;
        if (code === "member_inactive") {
          setSelectedPayerId(null);
          setError("That payer is no longer active. Pick another payer.");
          return;
        }
      }
      setError(errorMessage(err, "Could not preview guest. Please try again."));
    } finally {
      setPreviewingGuest(false);
    }
  };

  const handleConfirmGuestPreview = async () => {
    if (!guestPreview || busyAny) return;
    setAddingGuest(true);
    setError(null);
    setStaleNotice(null);
    try {
      await addRosterGuest(
        event.id,
        {
          hostMemberId: guestPreview.payerMemberId,
          guestName: guestPreview.guestName,
          ...(guestPreview.requiresCapacityBump ? { bumpCapacity: true } : {}),
          ...(guestPreview.requiresOverride ? { overrideQueue: true } : {}),
          expected: guestPreview.expected,
        },
        keyRef.current,
      );
      keyRef.current = newIdempotencyKey();
      onAdded?.(guestPreview.guestName);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { error?: string; preview?: AddGuestPreview } | null;
        if ((body?.error === "stale_action" || body?.error === "event_full") && body.preview) {
          keyRef.current = newIdempotencyKey();
          setGuestPreview(body.preview);
          setStaleNotice(
            "The roster changed while you were reviewing. Confirm the updated capacity and fee below.",
          );
          return;
        }
        if (body?.error === "override_required" && body.preview) {
          keyRef.current = newIdempotencyKey();
          setGuestPreview(body.preview);
          setStaleNotice("A waiting list is active. Confirm displacing the queue to proceed.");
          return;
        }
        if (body?.error === "member_inactive") {
          keyRef.current = newIdempotencyKey();
          setGuestPreview(null);
          setSelectedPayerId(null);
          setError("That payer is no longer active. Pick another payer.");
          return;
        }
      }
      if (isFinalRefusal(err)) {
        keyRef.current = newIdempotencyKey();
      }
      setError(errorMessage(err, "Could not add guest. Please try again."));
    } finally {
      setAddingGuest(false);
    }
  };

  const memberConfirmLabel = addingId
    ? "Adding…"
    : memberPreview?.singleEventAccess
      ? memberPreview.displacedOfferCount > 0 || memberPreview.requiresOverride
        ? "Override & Add"
        : "Add for Event"
      : memberPreview?.requiresCapacityBump
        ? `Raise to ${String(memberPreview.finalCapacity)} & Add`
        : (memberPreview?.displacedOfferCount ?? 0) > 0
          ? "Add & Displace"
          : memberPreview?.requiresOverride
            ? "Add Ahead of Queue"
            : "Add Member";

  const guestConfirmLabel = addingGuest
    ? "Adding…"
    : guestPreview?.requiresCapacityBump
      ? `Raise to ${String(guestPreview.finalCapacity)} & Add`
      : guestPreview?.requiresOverride || (guestPreview?.displacedOfferCount ?? 0) > 0
        ? "Override & Add"
        : "Add Guest";

  const footer = memberPreview ? (
    <div className="bcq-roster-footer">
      <Button
        variant="tonal"
        block
        disabled={busyAny}
        onClick={() => {
          setMemberPreview(null);
          setError(null);
          setStaleNotice(null);
        }}
      >
        Back
      </Button>
      <Button
        variant="primary"
        block
        disabled={
          busyAny ||
          (memberPreview.isFull && !memberPreview.requiresCapacityBump) ||
          memberPreview.requiresWaiterClaim
        }
        onClick={() => void handleConfirmMemberPreview()}
      >
        {memberConfirmLabel}
      </Button>
    </div>
  ) : guestPreview ? (
    <div className="bcq-roster-footer">
      <Button
        variant="tonal"
        block
        disabled={busyAny}
        onClick={() => {
          setGuestPreview(null);
          setError(null);
          setStaleNotice(null);
        }}
      >
        Back
      </Button>
      <Button
        variant="primary"
        block
        disabled={busyAny}
        onClick={() => void handleConfirmGuestPreview()}
      >
        {guestConfirmLabel}
      </Button>
    </div>
  ) : effectiveMode === "guest" ? (
    <div className="bcq-roster-footer">
      <Button variant="tonal" block disabled={busyAny} onClick={onClose}>
        Back
      </Button>
      <Button
        variant="primary"
        block
        disabled={!canReviewGuest}
        onClick={() => void handleReviewGuest()}
      >
        {previewingGuest ? "Reviewing…" : "Review & Add"}
      </Button>
    </div>
  ) : (
    <Button variant="tonal" block disabled={busyAny} onClick={onClose}>
      Back
    </Button>
  );

  const switchMode = (next: "member" | "guest") => {
    setMode(next);
    setError(null);
    setStaleNotice(null);
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = effectiveMode === "member" ? "guest" : "member";
    switchMode(next);
  };

  return (
    <BottomSheet
      open={open}
      title="Add Player"
      onClose={() => {
        if (!busyAny) onClose();
      }}
      footer={footer}
    >
      <div className="bcq-add-sheet">
        {isPostClose && !memberPreview && !guestPreview ? (
          <div className="bcq-add-tabs" role="tablist" aria-label="Player Type">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "member"}
              className={
                effectiveMode === "member" ? "bcq-add-tab bcq-add-tab--active" : "bcq-add-tab"
              }
              disabled={busyAny}
              onClick={() => {
                switchMode("member");
              }}
              onKeyDown={handleTabKeyDown}
            >
              Member
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "guest"}
              className={
                effectiveMode === "guest" ? "bcq-add-tab bcq-add-tab--active" : "bcq-add-tab"
              }
              disabled={busyAny}
              onClick={() => {
                switchMode("guest");
              }}
              onKeyDown={handleTabKeyDown}
            >
              Guest
            </button>
          </div>
        ) : null}

        {memberPreview ? (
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
            {memberPreview.closedTerm ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">Closed Term</p>
                <p className="bcq-rsvp__hint">
                  This event belongs to a closed term. Confirming will update the roster and ledger
                  for a closed term.
                </p>
              </div>
            ) : null}
            <div className="bcq-roster-card">
              <dl className="bcq-roster-kv">
                <div className="bcq-roster-kv__row">
                  <dt>Player</dt>
                  <dd>{memberPreview.memberDisplayName}</dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Payer</dt>
                  <dd>{memberPreview.payerDisplayName}</dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Charge</dt>
                  <dd>
                    {memberPreview.chargeSek} kr
                    {memberPreview.coveredByPass
                      ? " (Pass)"
                      : memberPreview.hasRetainedCharge
                        ? " (Retained)"
                        : ""}
                  </dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Capacity</dt>
                  <dd>
                    {memberPreview.currentConfirmed}/{memberPreview.currentCapacity} →{" "}
                    {memberPreview.finalConfirmed}/{memberPreview.finalCapacity}
                  </dd>
                </div>
              </dl>
            </div>

            {memberPreview.singleEventAccess ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">This Event Only</p>
                <p className="bcq-rsvp__hint">
                  Not on Invited Players — grants access to this date only, not other dates or
                  season passes.
                  {memberPreview.eventStatus === "scheduled" && event.allocationMode === "tiered"
                    ? " Because RSVPs are still open, this adds a tiered request that confirms when RSVPs close."
                    : ""}
                </p>
              </div>
            ) : null}

            {memberPreview.requiresCapacityBump ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">
                  Event is full ({memberPreview.currentConfirmed}/{memberPreview.currentCapacity}).
                  Confirming raises capacity to {memberPreview.finalCapacity}.
                </p>
              </div>
            ) : memberPreview.isFull ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">
                  Event is full ({memberPreview.currentConfirmed}/{memberPreview.currentCapacity}).
                  Increase capacity or remove someone first.
                </p>
              </div>
            ) : null}

            {memberPreview.requiresWaiterClaim ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">
                  This player is waiting and must claim their own spot before start.
                </p>
              </div>
            ) : null}

            {memberPreview.requiresOverride ? (
              <WaitlistOverrideCard
                subject="player"
                displacedOfferCount={memberPreview.displacedOfferCount}
                displacedSeats={memberPreview.displacedSeats}
                eligibleQueueCount={memberPreview.eligibleQueueCount}
              />
            ) : null}
          </div>
        ) : guestPreview ? (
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
            {guestPreview.closedTerm ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">Closed Term</p>
                <p className="bcq-rsvp__hint">
                  This event belongs to a closed term. Confirming will update the roster and ledger
                  for a closed term.
                </p>
              </div>
            ) : null}

            <div className="bcq-roster-card">
              <p className="bcq-roster-target">
                {guestPreview.guestName} · Guest of {guestPreview.payerDisplayName}
              </p>
              <p className="bcq-roster-charge-line">
                {guestPreview.chargeSek === 0
                  ? "No charge (free event)."
                  : `${guestPreview.payerDisplayName} will be charged ${String(guestPreview.chargeSek)} kr now.`}
              </p>
              <dl className="bcq-roster-kv">
                <div className="bcq-roster-kv__row">
                  <dt>Capacity</dt>
                  <dd>
                    {guestPreview.currentConfirmed}/{guestPreview.currentCapacity} →{" "}
                    {guestPreview.finalConfirmed}/{guestPreview.finalCapacity}
                  </dd>
                </div>
              </dl>
            </div>

            {guestPreview.requiresOverride || guestPreview.displacedOfferCount > 0 ? (
              <WaitlistOverrideCard
                subject="guest"
                displacedOfferCount={guestPreview.displacedOfferCount}
                displacedSeats={guestPreview.displacedSeats}
                eligibleQueueCount={guestPreview.eligibleQueueCount}
              />
            ) : null}
          </div>
        ) : effectiveMode === "guest" ? (
          <div className="bcq-add-guest-form">
            {error ? (
              <p role="alert" className="bcq-rsvp__error">
                {error}
              </p>
            ) : null}

            <div className="bcq-add-field">
              <label htmlFor={guestNameId} className="bcq-add-field__label">
                Guest Name
              </label>
              <input
                id={guestNameId}
                type="text"
                maxLength={80}
                aria-describedby={guestNameHintId}
                className="bcq-add-field__input"
                placeholder="First name"
                value={guestName}
                disabled={busyAny}
                onChange={(e) => {
                  setGuestName(e.target.value);
                  setError(null);
                }}
              />
              <p id={guestNameHintId} className="bcq-add-field__hint">
                This first name will be shown on the event roster.
              </p>
            </div>

            <div className="bcq-add-field">
              <span className="bcq-add-field__label">Payer</span>
              {selectedPayer ? (
                <p className="bcq-add-field__hint" data-selected-payer="true">
                  Selected payer: <strong>{selectedPayer.displayName}</strong>
                </p>
              ) : null}
              <div className="bcq-add-sheet__search">
                <span className="bcq-add-sheet__search-icon">
                  <SearchIcon size={16} />
                </span>
                <input
                  type="search"
                  aria-label="Search payers"
                  className="bcq-add-sheet__input"
                  placeholder="Search active members…"
                  value={payerQuery}
                  onChange={(e) => {
                    setPayerQuery(e.target.value);
                  }}
                />
              </div>

              {effectiveAttendeesError ? (
                <div className="bcq-roster-card bcq-roster-card--amber" role="alert">
                  <p className="bcq-roster-card__title">{effectiveAttendeesError}</p>
                  {onRetryAttendees ? (
                    <Button variant="tonal" onClick={onRetryAttendees}>
                      Retry
                    </Button>
                  ) : null}
                </div>
              ) : effectiveLoading ? (
                <p className="bcq-rsvp__hint">
                  {attendeesLoading ? "Loading roster…" : "Loading active members…"}
                </p>
              ) : loadError ? (
                <p role="alert" className="bcq-rsvp__error">
                  Couldn&apos;t load member list. Please try again.
                </p>
              ) : payerCandidates.length === 0 ? (
                <p className="bcq-rsvp__hint">No matching members found</p>
              ) : (
                <ul className="bcq-add-sheet__list bcq-add-payer-list" aria-label="Payers">
                  {payerCandidates.map((m) => {
                    const isPlaying = confirmedIds.has(m.id);
                    const isSelected = selectedPayerId === m.id;
                    return (
                      <li key={m.id} className="bcq-add-sheet__item">
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          className={
                            isSelected
                              ? "bcq-add-sheet__row bcq-add-sheet__row--selected"
                              : "bcq-add-sheet__row"
                          }
                          disabled={busyAny}
                          onClick={() => {
                            setSelectedPayerId(m.id);
                            setError(null);
                          }}
                        >
                          <span className="bcq-roster-member-wrap">
                            <span className="bcq-add-sheet__name">{m.displayName}</span>
                            {!isPlaying ? (
                              <span className="bcq-roster-meta-cue">Not playing</span>
                            ) : null}
                          </span>
                          <span className="bcq-add-sheet__right">
                            {isSelected ? (
                              <span className="bcq-add-sheet__selected">
                                <CheckIcon />
                              </span>
                            ) : null}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="bcq-add-switch-card">
              <label className="bcq-add-switch-row">
                <span className="bcq-add-switch-row__text">
                  <span id={switchLabelId} className="bcq-add-switch-row__label">
                    Payer Agreed to Cover Fee
                  </span>
                  <span id={switchSubId} className="bcq-add-switch-row__sub">
                    Only add a guest after the named payer has agreed to cover the fee.
                  </span>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={payerAgreed}
                  aria-labelledby={switchLabelId}
                  aria-describedby={switchSubId}
                  className="bcq-switch"
                  checked={payerAgreed}
                  disabled={busyAny}
                  onChange={(e) => {
                    setPayerAgreed(e.target.checked);
                    setError(null);
                  }}
                />
              </label>
            </div>
          </div>
        ) : !isPostClose && isFull ? (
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
                <SearchIcon size={16} />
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

            {effectiveAttendeesError ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="alert">
                <p className="bcq-roster-card__title">{effectiveAttendeesError}</p>
                {onRetryAttendees ? (
                  <Button variant="tonal" onClick={onRetryAttendees}>
                    Retry
                  </Button>
                ) : null}
              </div>
            ) : effectiveLoading ? (
              <p className="bcq-rsvp__hint">
                {attendeesLoading ? "Loading roster…" : "Loading active members…"}
              </p>
            ) : loadError ? (
              <p role="alert" className="bcq-rsvp__error">
                Couldn&apos;t load member list. Please try again.
              </p>
            ) : memberCandidates.length === 0 ? (
              <p className="bcq-rsvp__hint">
                {query.trim()
                  ? "No matching members found"
                  : "All active members are already confirmed"}
              </p>
            ) : (
              <ul className="bcq-add-sheet__list" aria-label="Eligible members">
                {memberCandidates.map((m) => {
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
                        disabled={busyAny || waiterBlocked}
                        onClick={() => void handleSelectMember(m)}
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

export { AddPlayerSheet as AddMemberSheet };
