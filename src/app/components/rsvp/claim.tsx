import { useCallback, useEffect, useId, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import { registerSlot, type SlotProps } from "../../routes/events/slots";
import { Button, StatusChip, type StatusTone } from "../ui";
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

const isActiveStatus = (s: RsvpStatus): boolean =>
  s !== "cancelled" && s !== "late_cancelled" && s !== "declined";

function guestDisplayLabel(name: string, index: number): string {
  const num = `Guest ${String(index + 1)}`;
  const trimmed = name.trim();
  return !trimmed || trimmed.toLowerCase() === "guest" ? num : `${num} · ${trimmed}`;
}

const ERRORS: Record<string, string> = {
  no_seat: "Someone else claimed that spot just before you.",
  not_offered: "This spot is no longer offered.",
  host_not_confirmed: "You must be confirmed before claiming a spot for your guest.",
  event_ended: "This event has already started.",
  rsvp_not_closed: "RSVPs have not closed yet.",
  idempotency_key_in_progress: "Still claiming your spot. Try again in a moment.",
};

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const code = (error.body as { error?: string } | null)?.error;
    if (code && ERRORS[code]) return ERRORS[code];
  }
  return "We couldn't claim that spot. Please try again.";
}

async function claimSpotRequest(
  eventId: string,
  guestId?: string,
  key: string = newIdempotencyKey(),
): Promise<RsvpView> {
  const res = await apiFetch<{ rsvp: RsvpView }>(`/events/${encodeURIComponent(eventId)}/claim`, {
    method: "POST",
    body: guestId ? { guestId } : {},
    idempotencyKey: key,
  });
  return res.rsvp;
}

/**
 * Claim-a-spot card for the event page (`RsvpSlot`).
 * Renders only when the member or one of their guests has an `offered` spot.
 */
export function ClaimSpotPanel({ event }: SlotProps) {
  const closed = isClosedAndEditable(event);
  const [rsvp, setRsvp] = useState<RsvpView | null>(null);
  const [busy, setBusy] = useState(false);
  const [claimedMessage, setClaimedMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const headingId = useId();
  const reqSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    const data = await apiFetch<PostCloseState>(
      `/events/${encodeURIComponent(event.id)}/rsvp/postclose`,
    );
    if (reqSeqRef.current === seq) setRsvp(data.rsvp);
  }, [event.id]);

  useEffect(() => {
    if (!closed) return;
    const seq = ++reqSeqRef.current;
    apiFetch<PostCloseState>(`/events/${encodeURIComponent(event.id)}/rsvp/postclose`)
      .then((data) => {
        if (reqSeqRef.current === seq) setRsvp(data.rsvp);
      })
      .catch(() => {
        if (reqSeqRef.current === seq) setRsvp(null);
      });
    return () => {
      reqSeqRef.current += 1;
    };
  }, [closed, event.id]);

  useEffect(() => {
    if (!closed) return;
    const onUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ eventId?: string; sourceId?: string } | undefined>).detail;
      if ((!detail?.eventId || detail.eventId === event.id) && detail?.sourceId !== headingId) {
        setClaimedMessage(null);
        setError(null);
        void load().catch(() => {});
      }
    };
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
    };
  }, [closed, event.id, headingId, load]);

  if (!closed) return null;

  const memberOffered = rsvp?.status === "offered";
  const offeredGuests =
    rsvp?.guests
      .map((guest, index) => ({ guest, index }))
      .filter(({ guest }) => guest.status === "offered") ?? [];
  const nameCounts = new Map<string, number>();
  for (const g of rsvp?.guests ?? []) {
    const key = g.name.trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  const offeredLabel = (name: string, index: number): string => {
    const trimmed = name.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || lower === "guest" || (nameCounts.get(lower) ?? 0) > 1) {
      return guestDisplayLabel(name, index);
    }
    return trimmed;
  };
  const otherActiveGuests = memberOffered
    ? rsvp.guests
        .map((guest, index) => ({ guest, index }))
        .filter(({ guest }) => guest.status !== "offered" && isActiveStatus(guest.status))
    : [];
  if (!memberOffered && offeredGuests.length === 0 && !claimedMessage) return null;

  const seatFee = event.adhocFeeMode === "total" ? (event.settledShareSek ?? 0) : event.adhocFee;
  const paidEvent = event.kind !== "member_oneoff" && seatFee > 0;

  const handleClaim = async (guestId?: string, guestName?: string) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await claimSpotRequest(event.id, guestId);
      reqSeqRef.current += 1;
      setRsvp(updated);
      notifyRsvpUpdated(event.id, headingId);
      setClaimedMessage(
        guestName ? `Spot claimed for ${guestName}.` : "Spot claimed! You're confirmed.",
      );
    } catch (err) {
      setError(errorText(err));
      await load().catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="bcq-rsvp" aria-labelledby={headingId}>
      <h2 id={headingId} className="bcq-rsvp__title">
        Claim Offered Spot
      </h2>

      {claimedMessage ? (
        <div className="bcq-rsvp__status" role="status">
          <StatusChip tone="success">{claimedMessage}</StatusChip>
        </div>
      ) : null}

      {memberOffered ? (
        <div className="bcq-rsvp__actions">
          <p className="bcq-rsvp__hint">
            A spot is available — first to claim gets it.
            {paidEvent && rsvp.tier !== 1
              ? ` Your balance will be charged ${String(seatFee)} kr.`
              : ""}
          </p>
          <Button type="button" block disabled={busy} onClick={() => void handleClaim()}>
            Claim spot
          </Button>
        </div>
      ) : null}

      {offeredGuests.map(({ guest: g, index }) => {
        const label = offeredLabel(g.name, index);
        return (
          <div key={g.id} className="bcq-rsvp__actions">
            <p className="bcq-rsvp__hint">
              A spot is available for your guest {label} — first to claim gets it.
              {paidEvent ? ` Your balance will be charged ${String(seatFee)} kr.` : ""}
            </p>
            <Button
              type="button"
              block
              disabled={busy}
              onClick={() => void handleClaim(g.id, label)}
            >
              Claim spot for {label}
            </Button>
          </div>
        );
      })}

      {otherActiveGuests.length > 0 ? (
        <div className="bcq-rsvp__field">
          <span className="bcq-rsvp__label">Saved Guests</span>
          <ul className="bcq-rsvp__guests" aria-label="Your guests">
            {otherActiveGuests.map(({ guest, index }) => (
              <li key={guest.id}>
                <span className="bcq-rsvp__guest-label">
                  {guestDisplayLabel(guest.name, index)}
                </span>{" "}
                <StatusChip tone={TONE[guest.status]}>{LABEL[guest.status]}</StatusChip>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="bcq-rsvp__error">
          {error}
        </p>
      ) : null}
    </section>
  );
}

registerSlot("RsvpSlot", ClaimSpotPanel);
