import { useEffect, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../api/client";
import type { EventDetail } from "../../api/events";
import {
  notifyRsvpUpdated,
  previewRosterRemove,
  type RemoveMemberPreview,
  type RosterRemoveReason,
} from "../rsvp/api";
import { BottomSheet, Button } from "../ui";
import "./roster.css";

export interface RosterRemoveTarget {
  readonly memberId: string;
  readonly guestId?: string;
  readonly label: string;
  readonly status: "confirmed" | "requested" | "waitlisted" | "offered" | "late_cancelled";
}

export interface RosterRemoveSheetProps {
  readonly open: boolean;
  readonly event: EventDetail;
  readonly target: RosterRemoveTarget | null;
  readonly closedTerm?: boolean;
  readonly onClose: () => void;
  readonly onRemoved: (label: string) => void;
}

function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const code = (err.body as { error?: string } | null)?.error;
    if (code === "refresh_required") {
      return "Please refresh the app to load the latest booking rules.";
    }
    if (code === "admin_required") return "Only an admin can apply a correction.";
    if (code === "note_required") return "Enter a correction note before applying.";
    if (code === "cannot_reduce_to_zero") {
      return "Cannot remove the last remaining confirmed seat.";
    }
    if (code === "event_read_only") return "This event can no longer be modified.";
  }
  return "Could not remove seat. Please try again.";
}

export function RosterRemoveSheet({
  open,
  event,
  target,
  closedTerm,
  onClose,
  onRemoved,
}: RosterRemoveSheetProps) {
  const [nowMs] = useState(() => Date.now());
  const completedOrEnded =
    event.status === "completed" || new Date(event.endsAt).getTime() <= nowMs;
  const correctionOnly = completedOrEnded || target?.status === "late_cancelled";
  const [reason, setReason] = useState<RosterRemoveReason>(
    correctionOnly ? "admin_correction" : "player_cancelled",
  );
  const [note, setNote] = useState("");
  const [previewState, setPreviewState] = useState<{
    readonly targetKey: string;
    readonly preview: RemoveMemberPreview;
  } | null>(null);
  const [restoreState, setRestoreState] = useState<{
    readonly targetKey: string;
    readonly enabled: boolean;
  } | null>(null);
  const [loading, setLoading] = useState(open && target !== null);
  const [submitting, setSubmitting] = useState(false);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keyRef = useRef(newIdempotencyKey());
  const seqRef = useRef(0);
  const targetMemberId = target?.memberId ?? null;
  const targetGuestId = target?.guestId;
  const targetKey = targetMemberId ? `${event.id}:${targetMemberId}:${targetGuestId ?? ""}` : null;
  const preview = targetKey && previewState?.targetKey === targetKey ? previewState.preview : null;
  const restoreCapacity =
    targetKey && restoreState?.targetKey === targetKey ? restoreState.enabled : false;
  const restoreLabelId = `${targetGuestId ?? targetMemberId ?? "remove"}-restore-label`;
  const restoreSubId = `${targetGuestId ?? targetMemberId ?? "remove"}-restore-sub`;

  const loadPreview = async (nextReason?: RosterRemoveReason, nextRestoreCapacity?: boolean) => {
    if (!targetMemberId || !targetKey) return;
    const prevRestoreCapacity = restoreCapacity;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    setStaleNotice(null);
    const shouldSendRestore =
      nextReason === "admin_correction" && nextRestoreCapacity !== undefined;
    try {
      const next = await previewRosterRemove(event.id, {
        memberId: targetMemberId,
        ...(targetGuestId !== undefined ? { guestId: targetGuestId } : {}),
        ...(nextReason !== undefined ? { reason: nextReason } : {}),
        ...(shouldSendRestore ? { restoreCapacity: nextRestoreCapacity } : {}),
      });
      if (seqRef.current !== seq) return;
      keyRef.current = newIdempotencyKey();
      setPreviewState({ targetKey, preview: next });
      setReason(next.reason);
      if (!next.canRestoreCapacity) {
        setRestoreState({ targetKey, enabled: false });
      }
    } catch (err) {
      if (seqRef.current !== seq) return;
      if (shouldSendRestore) {
        setRestoreState({ targetKey, enabled: prevRestoreCapacity });
      }
      setError(errorText(err));
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open || !targetMemberId || !targetKey) return;
    const ref = seqRef;
    const seq = ++ref.current;
    previewRosterRemove(event.id, {
      memberId: targetMemberId,
      ...(targetGuestId !== undefined ? { guestId: targetGuestId } : {}),
      ...(correctionOnly ? { reason: "admin_correction" as const } : {}),
    })
      .then((next) => {
        if (ref.current !== seq) return;
        keyRef.current = newIdempotencyKey();
        setPreviewState({ targetKey, preview: next });
        setReason(next.reason);
        setRestoreState({ targetKey, enabled: false });
        setError(null);
        setStaleNotice(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (ref.current !== seq) return;
        setError(errorText(err));
        setLoading(false);
      });
    return () => {
      ref.current++;
    };
  }, [open, event.id, targetMemberId, targetGuestId, targetKey, correctionOnly]);

  const selectReason = (next: RosterRemoveReason) => {
    if (submitting || next === reason || !targetKey) return;
    setReason(next);
    if (next !== "admin_correction") setRestoreState({ targetKey, enabled: false });
    void loadPreview(next, next === "admin_correction" ? false : undefined);
  };

  const toggleRestoreCapacity = (next: boolean) => {
    if (submitting || !targetKey) return;
    setRestoreState({ targetKey, enabled: next });
    void loadPreview("admin_correction", next);
  };

  const handleConfirm = async () => {
    if (!target || !preview || submitting) return;
    const isCorrection = preview.reason === "admin_correction";
    if (isCorrection && note.trim() === "") {
      setError("Enter a correction note before applying.");
      return;
    }
    if (preview.reason === "reduce_headcount" && preview.cannotReduceToZero) return;

    setSubmitting(true);
    setError(null);
    setStaleNotice(null);
    try {
      await apiFetch(`/events/${encodeURIComponent(event.id)}/roster/remove`, {
        method: "POST",
        body: {
          memberId: target.memberId,
          ...(target.guestId !== undefined ? { guestId: target.guestId } : {}),
          reason: preview.reason,
          ...(isCorrection ? { note: note.trim() } : {}),
          ...(isCorrection && preview.canRestoreCapacity && restoreCapacity
            ? { restoreCapacity: true }
            : {}),
          expected: preview.expected,
        },
        idempotencyKey: keyRef.current,
      });
      keyRef.current = newIdempotencyKey();
      notifyRsvpUpdated(event.id);
      onRemoved(target.label);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { error?: string; preview?: RemoveMemberPreview | null } | null;
        if (body?.error === "stale_action") {
          keyRef.current = newIdempotencyKey();
          if (body.preview && targetKey) {
            setPreviewState({ targetKey, preview: body.preview });
            setReason(body.preview.reason);
            if (!body.preview.canRestoreCapacity) {
              setRestoreState({ targetKey, enabled: false });
            }
          }
          setStaleNotice("The roster changed. Review the updated details before confirming.");
          return;
        }
      }
      setError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const isCorrection = preview?.reason === "admin_correction";
  const noteMissing = isCorrection && note.trim() === "";
  const confirmDisabled =
    !preview ||
    loading ||
    submitting ||
    noteMissing ||
    (preview.reason === "reduce_headcount" && preview.cannotReduceToZero);

  const confirmLabel = submitting
    ? "Saving…"
    : preview?.isSimpleRemoval
      ? "Confirm Remove"
      : preview?.reason === "reduce_headcount"
        ? "Reduce"
        : isCorrection
          ? "Apply Fix"
          : "Confirm Remove";

  const footer = (
    <div className="bcq-roster-footer">
      <Button variant="tonal" block disabled={submitting} onClick={onClose}>
        Cancel
      </Button>
      <Button
        variant="destructive-solid"
        block
        disabled={confirmDisabled}
        onClick={() => void handleConfirm()}
      >
        {confirmLabel}
      </Button>
    </div>
  );

  const title =
    target?.status === "late_cancelled"
      ? "Correct Cancellation"
      : target?.guestId
        ? "Remove Guest"
        : "Remove Member";

  return (
    <BottomSheet open={open} title={title} onClose={onClose} footer={footer}>
      <div className="bcq-roster-preview">
        {target ? <p className="bcq-roster-target">{target.label}</p> : null}

        {closedTerm ? (
          <div className="bcq-roster-card bcq-roster-card--amber" role="status">
            <p className="bcq-roster-card__title">Closed Term</p>
            <p className="bcq-rsvp__hint">
              This event belongs to a closed term. Confirming will adjust the ledger for a closed
              term.
            </p>
          </div>
        ) : null}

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

        {loading && !preview ? <p className="bcq-rsvp__hint">Loading consequences…</p> : null}

        {preview ? (
          <>
            {!preview.isSimpleRemoval ? (
              <div className="bcq-roster-choices" role="group" aria-label="Removal Reason">
                {correctionOnly || preview.eventStatus === "completed" ? (
                  <p className="bcq-rsvp__hint">
                    {preview.targetStatus === "late_cancelled"
                      ? "Use Admin Correction to amend this cancellation without changing the roster."
                      : "Event has ended. Only Admin Correction is available."}
                  </p>
                ) : (
                  <>
                    <button
                      type="button"
                      className={
                        preview.reason === "player_cancelled"
                          ? "bcq-roster-choice bcq-roster-choice--selected"
                          : "bcq-roster-choice"
                      }
                      aria-pressed={preview.reason === "player_cancelled"}
                      disabled={submitting}
                      onClick={() => {
                        selectReason("player_cancelled");
                      }}
                    >
                      <span className="bcq-roster-choice__title">Player Cancelled</span>
                      <span className="bcq-roster-choice__sub">
                        Applies normal cancellation rules and offers any pre-start vacancy.
                      </span>
                    </button>
                    <button
                      type="button"
                      className={
                        preview.reason === "reduce_headcount"
                          ? "bcq-roster-choice bcq-roster-choice--selected"
                          : "bcq-roster-choice"
                      }
                      aria-pressed={preview.reason === "reduce_headcount"}
                      disabled={submitting || preview.cannotReduceToZero}
                      onClick={() => {
                        selectReason("reduce_headcount");
                      }}
                    >
                      <span className="bcq-roster-choice__title">Reduce Headcount</span>
                      <span className="bcq-roster-choice__sub">
                        {preview.cannotReduceToZero
                          ? "Cannot remove the last remaining confirmed seat."
                          : "Reverses applicable current charges and lowers capacity to remaining confirmed seats."}
                      </span>
                    </button>
                  </>
                )}

                {preview.canAdminCorrect ? (
                  <>
                    {!(correctionOnly || preview.eventStatus === "completed") ? (
                      <hr className="bcq-roster-divider" />
                    ) : null}
                    <button
                      type="button"
                      className={
                        isCorrection
                          ? "bcq-roster-choice bcq-roster-choice--correction bcq-roster-choice--selected"
                          : "bcq-roster-choice bcq-roster-choice--correction"
                      }
                      aria-pressed={isCorrection}
                      disabled={submitting}
                      onClick={() => {
                        selectReason("admin_correction");
                      }}
                    >
                      <span className="bcq-roster-choice__title">Admin Correction</span>
                      <span className="bcq-roster-choice__sub">
                        {preview.canRestoreCapacity
                          ? "Reverses a mistaken entry charge. Optionally restores the added spot."
                          : "Reverses only a mistaken entry charge while preserving event capacity."}
                      </span>
                    </button>
                    {isCorrection && preview.canRestoreCapacity ? (
                      <div className="bcq-add-switch-card">
                        <label className="bcq-add-switch-row">
                          <span className="bcq-add-switch-row__text">
                            <span id={restoreLabelId} className="bcq-add-switch-row__label">
                              Restore Capacity ({preview.capacityBefore} →{" "}
                              {preview.capacityBefore - 1})
                            </span>
                            <span id={restoreSubId} className="bcq-add-switch-row__sub">
                              Returns capacity to before this mistaken guest entry.
                            </span>
                          </span>
                          <input
                            type="checkbox"
                            role="switch"
                            aria-checked={restoreCapacity}
                            aria-labelledby={restoreLabelId}
                            aria-describedby={restoreSubId}
                            className="bcq-switch"
                            checked={restoreCapacity}
                            disabled={submitting || loading}
                            onChange={(e) => {
                              toggleRestoreCapacity(e.target.checked);
                            }}
                          />
                        </label>
                      </div>
                    ) : null}
                    {isCorrection ? (
                      <label className="bcq-roster-note">
                        <span className="bcq-roster-note__label">Correction Note</span>
                        <span className="bcq-roster-meta-cue">Do not include names or emails.</span>
                        <textarea
                          className="bcq-roster-note__input"
                          placeholder="Describe the mistaken entry…"
                          maxLength={500}
                          value={note}
                          disabled={submitting}
                          onChange={(e) => {
                            setNote(e.target.value);
                          }}
                        />
                      </label>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : null}

            <div className="bcq-roster-card">
              <p className="bcq-roster-card__title">Consequences</p>
              <dl className="bcq-roster-kv">
                <div className="bcq-roster-kv__row">
                  <dt>Payer</dt>
                  <dd>{preview.payerDisplayName}</dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Reversed</dt>
                  <dd>{preview.reversedSek} kr</dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Retained</dt>
                  <dd>
                    {preview.targetStatus === "late_cancelled" &&
                    preview.reviewNeededCount > 0 &&
                    preview.retainedSek === 0
                      ? "Pending Review"
                      : `${String(preview.retainedSek)} kr`}
                  </dd>
                </div>
                <div className="bcq-roster-kv__row">
                  <dt>Capacity</dt>
                  <dd>
                    {preview.capacityBefore} → {preview.capacityAfter}
                  </dd>
                </div>
              </dl>
              {preview.affectedSeats.length > 0 ? (
                <ul className="bcq-roster-list" aria-label="Affected Seats">
                  {preview.affectedSeats.map((s) => (
                    <li key={s.seatId}>{s.displayName}</li>
                  ))}
                </ul>
              ) : null}
            </div>

            {preview.hasReusedCharge ? (
              <p className="bcq-rsvp__hint">Earlier retained late-cancellation fee stays intact.</p>
            ) : null}
            {preview.reviewNeededCount > 0 ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">
                  {preview.targetStatus === "late_cancelled"
                    ? "The charge needs manual ledger review before any reversal."
                    : "Partially waived charge requires admin review and will not be auto-reversed."}
                </p>
              </div>
            ) : null}
            {preview.withdrawnOfferCount > 0 ? (
              <div className="bcq-roster-card bcq-roster-card--amber" role="status">
                <p className="bcq-roster-card__title">
                  {preview.withdrawnOfferCount} open{" "}
                  {preview.withdrawnOfferCount === 1 ? "offer" : "offers"} will be withdrawn.
                </p>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </BottomSheet>
  );
}
