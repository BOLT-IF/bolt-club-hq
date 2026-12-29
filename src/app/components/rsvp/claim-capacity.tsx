import { useId, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import type { SlotProps } from "../../routes/events/slots";
import { Button, ConfirmDialog } from "../ui";
import { notifyRsvpUpdated, previewCapacityChange, type CapacityPreview } from "./api";
import "../organizer/roster.css";
import "./rsvp.css";

interface CapacityResponse {
  readonly capacity: number;
  readonly waitlistedCount: number;
  readonly promotedCount: number;
  readonly offeredCount: number;
  readonly withdrawnOfferCount?: number;
}

const ERRORS: Record<string, string> = {
  refresh_required: "Please refresh the app to load the latest booking rules.",
  forbidden: "You don't have permission to change capacity for this event.",
  admin_required: "Only an admin can override confirmed spots.",
  event_read_only: "This event has already ended or been cancelled.",
  invalid_body: "Capacity must be a whole number of at least 1.",
  idempotency_key_in_progress: "Still updating capacity. Try again in a moment.",
  independent_guest_blocks_reduction: "Remove independent guests before reducing capacity further.",
};

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const body = error.body as { error?: string; independentGuestCount?: unknown } | null;
    const code = body?.error;
    if (
      code === "independent_guest_blocks_reduction" &&
      typeof body?.independentGuestCount === "number"
    ) {
      return `Remove independent guests before reducing capacity below ${String(body.independentGuestCount)}.`;
    }
    if (code && ERRORS[code]) return ERRORS[code];
  }
  return "We couldn't update the capacity. Please try again.";
}

/**
 * Organizer/admin capacity control for the event page (`OrganizerToolsSlot`).
 * Renders v2 previews inline (never nesting a second BottomSheet inside OrganizerToolsHub).
 */
export function CapacityPanel({ event, viewer }: SlotProps) {
  const [currentCapacity, setCurrentCapacity] = useState(event.capacity);
  const [draft, setDraft] = useState(String(event.capacity));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<CapacityPreview | null>(null);
  const [overridePrompt, setOverridePrompt] = useState<{
    capacity: number;
    confirmedCount: number;
  } | null>(null);
  const keyRef = useRef(newIdempotencyKey());
  const headingId = useId();
  const inputId = useId();
  const isV2 = event.bookingPolicy === "v2";

  if (!viewer.canManage || event.readOnly) return null;

  const submitLegacy = async (capacity: number, override: boolean) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await apiFetch<CapacityResponse>(
        `/events/${encodeURIComponent(event.id)}/capacity`,
        {
          method: "PATCH",
          body: override ? { capacity, override: true } : { capacity },
          idempotencyKey: newIdempotencyKey(),
        },
      );
      setCurrentCapacity(res.capacity);
      setDraft(String(res.capacity));
      notifyRsvpUpdated(event.id);
      const notes: string[] = [`Capacity updated to ${String(res.capacity)} spots.`];
      if (res.waitlistedCount > 0) {
        notes.push(`${String(res.waitlistedCount)} moved to waitlist.`);
      }
      if (res.promotedCount > 0) {
        notes.push(`${String(res.promotedCount)} promoted from waitlist.`);
      }
      if (res.offeredCount > 0) {
        notes.push(`${String(res.offeredCount)} offered a spot.`);
      }
      setMessage(notes.join(" "));
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { error?: string; confirmedCount?: number } | null;
        if (body?.error === "capacity_below_confirmed") {
          setOverridePrompt({
            capacity,
            confirmedCount: body.confirmedCount ?? capacity + 1,
          });
          return;
        }
      }
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const loadV2Preview = async (capacity: number) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    setStaleNotice(null);
    try {
      const next = await previewCapacityChange(event.id, capacity);
      keyRef.current = newIdempotencyKey();
      setPreview(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmV2 = async () => {
    if (!preview || busy) return;
    if (preview.blockedByIndependentGuests) return;
    if (preview.requiresOverride && !preview.canOverride) return;
    setBusy(true);
    setError(null);
    setStaleNotice(null);
    try {
      const res = await apiFetch<CapacityResponse>(
        `/events/${encodeURIComponent(event.id)}/capacity`,
        {
          method: "PATCH",
          body: {
            capacity: preview.finalCapacity,
            ...(preview.requiresOverride ? { override: true } : {}),
            expected: preview.expected,
          },
          idempotencyKey: keyRef.current,
        },
      );
      keyRef.current = newIdempotencyKey();
      setPreview(null);
      setCurrentCapacity(res.capacity);
      setDraft(String(res.capacity));
      notifyRsvpUpdated(event.id);
      const notes: string[] = [`Capacity updated to ${String(res.capacity)} spots.`];
      if (res.waitlistedCount > 0) {
        notes.push(`${String(res.waitlistedCount)} moved to waitlist.`);
      }
      if (res.offeredCount > 0) {
        notes.push(`${String(res.offeredCount)} offered a spot.`);
      }
      if ((res.withdrawnOfferCount ?? 0) > 0) {
        notes.push(`${String(res.withdrawnOfferCount)} offers withdrawn.`);
      }
      setMessage(notes.join(" "));
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { error?: string; preview?: CapacityPreview } | null;
        if (body?.error === "stale_action" && body.preview) {
          keyRef.current = newIdempotencyKey();
          setPreview(body.preview);
          setStaleNotice(
            "The roster changed. Review the updated capacity impact before confirming.",
          );
          return;
        }
      }
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="bcq-rsvp" aria-labelledby={headingId}>
      <h2 id={headingId} className="bcq-rsvp__title">
        Event Capacity
      </h2>
      <p className="bcq-rsvp__hint">Current capacity: {currentCapacity} spots</p>

      <form
        className="bcq-rsvp__form"
        onSubmit={(e) => {
          e.preventDefault();
          const parsed = Number(draft);
          if (!Number.isSafeInteger(parsed) || parsed < 1) {
            setError(ERRORS.invalid_body ?? "Capacity must be a whole number of at least 1.");
            return;
          }
          if (isV2) {
            void loadV2Preview(parsed);
          } else {
            void submitLegacy(parsed, false);
          }
        }}
      >
        <label htmlFor={inputId} className="bcq-rsvp__guest">
          <span>New Capacity</span>
          <input
            id={inputId}
            type="number"
            inputMode="numeric"
            min={1}
            step={1}
            value={draft}
            disabled={busy}
            onChange={(e) => {
              setDraft(e.target.value);
              if (preview) setPreview(null);
            }}
          />
        </label>
        <div className="bcq-rsvp__actions">
          <Button type="submit" variant="tonal" block disabled={busy}>
            {isV2 ? "Preview Change" : "Update Capacity"}
          </Button>
        </div>
      </form>

      {isV2 && preview ? (
        <div className="bcq-roster-preview">
          {staleNotice ? (
            <div className="bcq-roster-card bcq-roster-card--amber" role="alert">
              <p className="bcq-roster-card__title">{staleNotice}</p>
            </div>
          ) : null}
          <div className="bcq-roster-card">
            <p className="bcq-roster-card__title">Capacity Preview</p>
            <dl className="bcq-roster-kv">
              <div className="bcq-roster-kv__row">
                <dt>Capacity</dt>
                <dd>
                  {preview.currentCapacity} → {preview.finalCapacity}
                </dd>
              </div>
              <div className="bcq-roster-kv__row">
                <dt>Free Spots After</dt>
                <dd>{preview.freeSpotsAfter}</dd>
              </div>
              <div className="bcq-roster-kv__row">
                <dt>Reversed</dt>
                <dd>{preview.reversedSek} kr</dd>
              </div>
              <div className="bcq-roster-kv__row">
                <dt>Retained</dt>
                <dd>{preview.retainedSek} kr</dd>
              </div>
              {preview.withdrawnOfferCount > 0 ? (
                <div className="bcq-roster-kv__row">
                  <dt>Offers Withdrawn</dt>
                  <dd>{preview.withdrawnOfferCount}</dd>
                </div>
              ) : null}
              {preview.offersToIssueCount > 0 ? (
                <div className="bcq-roster-kv__row">
                  <dt>Offers To Issue</dt>
                  <dd>{preview.offersToIssueCount}</dd>
                </div>
              ) : null}
            </dl>
            {!preview.blockedByIndependentGuests && preview.bumpedSeats.length > 0 ? (
              <>
                <p className="bcq-rsvp__hint">Moved to waitlist:</p>
                <ul className="bcq-roster-list">
                  {preview.bumpedSeats.map((s) => (
                    <li key={s.seatId}>{s.displayName}</li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>

          {preview.reviewNeededCount > 0 ? (
            <div className="bcq-roster-card bcq-roster-card--amber" role="status">
              <p className="bcq-roster-card__title">
                Partially waived charge requires admin review and will not be auto-reversed.
              </p>
            </div>
          ) : null}

          {preview.blockedByIndependentGuests ? (
            <div className="bcq-roster-card bcq-roster-card--amber" role="alert">
              <p className="bcq-roster-card__title">
                Remove independent guests from Attendees before reducing capacity below{" "}
                {preview.independentGuestCount ?? 1}.
              </p>
            </div>
          ) : null}

          {preview.requiresOverride && !preview.canOverride ? (
            <div className="bcq-roster-card bcq-roster-card--amber" role="alert">
              <p className="bcq-roster-card__title">Only an admin can override confirmed spots.</p>
            </div>
          ) : null}

          <div className="bcq-roster-footer">
            <Button
              variant="tonal"
              block
              disabled={busy}
              onClick={() => {
                setPreview(null);
                setStaleNotice(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant={preview.requiresOverride ? "destructive-solid" : "primary"}
              block
              disabled={
                busy ||
                Boolean(preview.blockedByIndependentGuests) ||
                (preview.requiresOverride && !preview.canOverride)
              }
              onClick={() => void confirmV2()}
            >
              {busy ? "Saving…" : preview.requiresOverride ? "Override" : "Confirm Capacity"}
            </Button>
          </div>
        </div>
      ) : null}

      {!isV2 ? (
        <ConfirmDialog
          open={overridePrompt !== null}
          title="Lower capacity below confirmed?"
          description={
            overridePrompt
              ? `There are ${String(overridePrompt.confirmedCount)} confirmed spots. Lowering capacity to ${String(overridePrompt.capacity)} will move the latest confirmed members to the waitlist and notify them. Only admins can override.`
              : ""
          }
          confirmLabel="Override and lower"
          destructive
          onCancel={() => {
            setOverridePrompt(null);
          }}
          onConfirm={() => {
            const pending = overridePrompt;
            setOverridePrompt(null);
            if (pending) void submitLegacy(pending.capacity, true);
          }}
        />
      ) : null}

      {message ? <p className="bcq-rsvp__hint">{message}</p> : null}
      {error ? (
        <p role="alert" className="bcq-rsvp__error">
          {error}
        </p>
      ) : null}
    </section>
  );
}
