import { useCallback, useEffect, useId, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import { registerSlot, type SlotProps } from "../../routes/events/slots";
import { Button, ConfirmDialog, Skeleton, StatusChip, Stepper, type StatusTone } from "../ui";
import {
  isClosedAndEditable,
  notifyRsvpUpdated,
  RSVP_UPDATED_EVENT,
  type RsvpStatus,
  type RsvpView,
} from "./api";
import "./rsvp.css";

interface PostCloseState {
  readonly rsvp: RsvpView | null;
  readonly freeSpots: number;
  readonly waitlistCount: number;
  readonly isPastCutoff: boolean;
  readonly contactNames?: readonly string[];
}

const LABEL: Record<RsvpStatus, string> = {
  requested: "Requested",
  confirmed: "Confirmed",
  waitlisted: "Waitlisted",
  offered: "Spot Offered",
  cancelled: "Cancelled",
  late_cancelled: "Late Cancelled",
  declined: "Not Going",
};

const TONE: Record<RsvpStatus, StatusTone> = {
  requested: "info",
  confirmed: "success",
  waitlisted: "warning",
  offered: "warning",
  cancelled: "neutral",
  late_cancelled: "neutral",
  declined: "neutral",
};

function guestDisplayLabel(name: string, index: number): string {
  const num = `Guest ${String(index + 1)}`;
  const trimmed = name.trim();
  return !trimmed || trimmed === "Guest" ? num : `${num} · ${trimmed}`;
}

const ERRORS: Record<string, string> = {
  rsvp_not_closed: "RSVPs have not closed yet.",
  rsvp_cutoff_frozen: "Late RSVPs are closed for this session.",
  event_ended: "This event has already started.",
  guest_limit: "That's more guests than this event allows.",
  invalid_body: "Please check the guest names.",
  no_active_rsvp: "You don't have an active RSVP to cancel.",
  idempotency_key_in_progress: "Still saving your last change. Try again in a moment.",
};

function formatContactList(names: readonly string[] | undefined): string {
  if (!names || names.length === 0) return "a club admin";
  return new Intl.ListFormat("en", { style: "long", type: "disjunction" }).format(names);
}

const isActive = (r: RsvpView | null): r is RsvpView =>
  r !== null &&
  r.status !== "cancelled" &&
  r.status !== "late_cancelled" &&
  r.status !== "declined";

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const code = (error.body as { error?: string } | null)?.error;
    if (code && ERRORS[code]) return ERRORS[code];
  }
  return "We couldn't update your RSVP. Please try again.";
}

async function fetchPostClose(eventId: string): Promise<PostCloseState> {
  return apiFetch<PostCloseState>(`/events/${encodeURIComponent(eventId)}/rsvp/postclose`);
}

async function putLate(
  eventId: string,
  guests: readonly string[],
  key: string = newIdempotencyKey(),
): Promise<RsvpView> {
  const res = await apiFetch<{ rsvp: RsvpView }>(
    `/events/${encodeURIComponent(eventId)}/rsvp/late`,
    { method: "PUT", body: { guests }, idempotencyKey: key },
  );
  return res.rsvp;
}

async function postLateCancel(
  eventId: string,
  guestId?: string,
  key: string = newIdempotencyKey(),
): Promise<RsvpView> {
  const res = await apiFetch<{ rsvp: RsvpView }>(
    `/events/${encodeURIComponent(eventId)}/rsvp/late-cancel`,
    {
      method: "POST",
      body: guestId ? { guestId } : {},
      idempotencyKey: key,
    },
  );
  return res.rsvp;
}

type Load = "loading" | "hidden" | "error" | "ready";

function ClockLockIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  );
}

/** Post-close RSVP controls for the event page (`RsvpSlot`): late RSVP, guest edits, late cancel. */
export function PostCloseRsvpPanel({ event }: SlotProps) {
  const closed = isClosedAndEditable(event);
  const [load, setLoad] = useState<Load>(closed ? "loading" : "hidden");
  const [state, setState] = useState<PostCloseState | null>(null);
  const [names, setNames] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const headingId = useId();

  const apply = useCallback((next: PostCloseState) => {
    setState(next);
    setNames(isActive(next.rsvp) ? next.rsvp.guests.map((g) => g.name) : []);
  }, []);

  const refresh = useCallback(async () => {
    const data = await fetchPostClose(event.id);
    apply(data);
    setRefreshError(null);
  }, [apply, event.id]);

  useEffect(() => {
    if (!closed) return;
    let cancelled = false;
    fetchPostClose(event.id)
      .then((data) => {
        if (cancelled) return;
        apply(data);
        setLoad("ready");
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const status = err instanceof ApiError ? err.status : 0;
        setLoad(status === 401 || status === 403 ? "hidden" : "error");
      });
    return () => {
      cancelled = true;
    };
  }, [apply, closed, event.id]);

  useEffect(() => {
    if (!closed) return;
    const onUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ eventId?: string; sourceId?: string } | undefined>).detail;
      if ((!detail?.eventId || detail.eventId === event.id) && detail?.sourceId !== headingId) {
        setNotice(null);
        void refresh().catch(() => {});
      }
    };
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
    };
  }, [closed, event.id, headingId, refresh]);

  if (!closed || load === "hidden") return null;
  if (load === "loading") return <Skeleton lines={2} label="Loading late RSVP options" />;
  // ClaimSpotPanel renders the sole card while the member's own spot is offered.
  if (state?.rsvp?.status === "offered") return null;

  const run = async (action: () => Promise<RsvpView>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    setRefreshError(null);
    let saved: RsvpView;
    try {
      saved = await action();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
      return;
    }
    setState((prev) => (prev ? { ...prev, rsvp: saved } : prev));
    setNames(isActive(saved) ? saved.guests.map((g) => g.name) : []);
    setNotice("RSVP updated.");
    // Other panels need to reload too. This one awaits its own refresh below.
    notifyRsvpUpdated(event.id, headingId);
    try {
      await refresh();
    } catch {
      setRefreshError("Your change was saved, but we couldn't refresh live availability.");
    } finally {
      setBusy(false);
    }
  };

  const retryRefresh = async () => {
    setBusy(true);
    setRefreshError(null);
    try {
      await refresh();
    } catch {
      setRefreshError("Your change was saved, but we couldn't refresh live availability.");
    } finally {
      setBusy(false);
    }
  };

  const rsvp = state?.rsvp ?? null;
  const active = isActive(rsvp);
  const frozenForNewJoin = !active && (state?.isPastCutoff ?? false);
  const freeSpots = state?.freeSpots ?? 0;
  const waitlistCount = state?.waitlistCount ?? 0;
  const maxGuests = event.maxGuestsPerMember;
  const seatFee = event.adhocFeeMode === "total" ? (event.settledShareSek ?? 0) : event.adhocFee;
  const paidEvent = event.kind !== "member_oneoff" && seatFee > 0;
  const instantPaid = event.allocationMode === "instant";

  return (
    <section className="bcq-rsvp" aria-labelledby={headingId}>
      <div className="bcq-rsvp__head">
        <h2 id={headingId} className="bcq-rsvp__title">
          {instantPaid ? "Your RSVP" : "Late RSVP & Changes"}
        </h2>
        {rsvp ? (
          <StatusChip tone={TONE[rsvp.status]}>{LABEL[rsvp.status]}</StatusChip>
        ) : load === "ready" && frozenForNewJoin ? (
          <StatusChip tone="warning">Closed</StatusChip>
        ) : null}
      </div>

      {load === "error" ? (
        <p role="alert" className="bcq-rsvp__error">
          We couldn&apos;t load late RSVP options.
        </p>
      ) : null}

      {state && !frozenForNewJoin ? (
        <p className="bcq-rsvp__hint">
          {freeSpots > 0
            ? `${String(freeSpots)} ${freeSpots === 1 ? "spot" : "spots"} free`
            : `Event is full${waitlistCount > 0 ? ` (${String(waitlistCount)} on waitlist)` : ""}`}
        </p>
      ) : null}

      {active && rsvp.guests.length > 0 ? (
        <div className="bcq-rsvp__field">
          <span className="bcq-rsvp__label">Saved Guests</span>
          <ul className="bcq-rsvp__guests" aria-label="Your guests">
            {rsvp.guests.map((g, index) => (
              <li key={g.id}>
                <span className="bcq-rsvp__guest-label">{guestDisplayLabel(g.name, index)}</span>{" "}
                <StatusChip tone={TONE[g.status]}>{LABEL[g.status]}</StatusChip>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {load === "ready" && frozenForNewJoin ? (
        <div className="bcq-rsvp__callout">
          <span className="bcq-rsvp__callout-icon">
            <ClockLockIcon />
          </span>
          <p className="bcq-rsvp__callout-text">
            Late RSVPs are closed — contact {formatContactList(state?.contactNames)} if you&apos;d
            like to join last-minute.
          </p>
        </div>
      ) : null}

      {load === "ready" && !frozenForNewJoin ? (
        <form
          className="bcq-rsvp__form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => putLate(event.id, names));
          }}
        >
          {maxGuests > 0 ? (
            <div className="bcq-rsvp__field">
              <span className="bcq-rsvp__label" aria-hidden="true">
                Guests (max {maxGuests})
              </span>
              <Stepper
                label="guests"
                value={names.length}
                min={0}
                max={maxGuests}
                onChange={(n) => {
                  setNames((current) =>
                    n > current.length
                      ? [...current, ...Array<string>(n - current.length).fill("")]
                      : current.slice(0, n),
                  );
                }}
              />
              {names.map((name, i) => (
                <label key={i} className="bcq-rsvp__guest">
                  <span>Guest {i + 1} name</span>
                  <input
                    type="text"
                    value={name}
                    maxLength={60}
                    autoComplete="off"
                    placeholder="Guest"
                    onChange={(e) => {
                      const value = e.target.value;
                      setNames((current) => current.map((n, j) => (j === i ? value : n)));
                    }}
                  />
                </label>
              ))}
            </div>
          ) : null}

          <div className="bcq-rsvp__actions">
            {!active ? (
              <Button type="submit" block disabled={busy}>
                {freeSpots > 0 && waitlistCount === 0
                  ? instantPaid
                    ? "RSVP"
                    : "Join late"
                  : "Join waitlist"}
              </Button>
            ) : (
              <>
                {maxGuests > 0 ? (
                  <Button type="submit" block disabled={busy}>
                    Save guests
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  block
                  disabled={busy}
                  onClick={() => {
                    if (rsvp.status === "confirmed") {
                      setConfirmCancel(true);
                    } else {
                      void run(() => postLateCancel(event.id));
                    }
                  }}
                >
                  {rsvp.status === "confirmed" ? "Late cancel" : "Leave waitlist"}
                </Button>
              </>
            )}
          </div>
        </form>
      ) : null}

      <ConfirmDialog
        open={confirmCancel}
        title="Late cancel RSVP?"
        description={[
          paidEvent
            ? `Your ${String(seatFee)} kr charge stands unless your spot is refilled.`
            : "Your spot will be given to the next person.",
          rsvp && rsvp.guests.length > 0 ? "Your guests will also be cancelled." : "",
        ]
          .filter(Boolean)
          .join(" ")}
        confirmLabel="Confirm late cancel"
        destructive
        onCancel={() => {
          setConfirmCancel(false);
        }}
        onConfirm={() => {
          setConfirmCancel(false);
          void run(() => postLateCancel(event.id));
        }}
      />

      {refreshError ? (
        <div role="alert" className="bcq-rsvp__refresh-error">
          <p className="bcq-rsvp__error">{refreshError}</p>
          <Button type="button" variant="tonal" disabled={busy} onClick={() => void retryRefresh()}>
            Refresh
          </Button>
        </div>
      ) : notice ? (
        <p role="status" className="bcq-rsvp__notice">
          {notice}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="bcq-rsvp__error">
          {error}
        </p>
      ) : null}
    </section>
  );
}

registerSlot("RsvpSlot", PostCloseRsvpPanel);
