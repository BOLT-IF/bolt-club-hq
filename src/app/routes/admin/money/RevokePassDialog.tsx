import { useEffect, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../../api/client";
import { BottomSheet, Button, Skeleton, useToast } from "../../../components/ui";
import { describeError, isFinalRefusal } from "./moneyApi";

export interface RevokePassTarget {
  readonly passId: string;
  readonly memberName: string;
  readonly seriesLabel: string;
}

interface PassRevokePreview {
  readonly unpaidSek: number;
  readonly reverseAmountSek: number;
  readonly waiverCoverSek: number;
  readonly overdueClosedCount: number;
  readonly affectedOpenSessions: ReadonlyArray<{
    readonly eventId: string;
    readonly title: string;
    readonly startsAt: string;
    readonly rsvpCloseAt: string;
    readonly adhocFee: number;
    readonly activeGuestCount: number;
  }>;
  readonly retroChargedSessions: ReadonlyArray<{
    readonly eventId: string;
    readonly title: string;
    readonly startsAt: string;
    readonly adhocFee: number;
  }>;
  readonly totalRetroChargeSek: number;
}

type PreviewState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly data: PassRevokePreview };

const sessionDateFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Stockholm",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function formatSessionDate(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : sessionDateFmt.format(parsed);
}

/**
 * Confirmation sheet for revoking an unpaid season pass (A10).
 * Always loads `GET /admin/passes/:id/revoke-preview` before allowing confirmation so the
 * admin sees exact reversal amounts, partial waivers, overdue closes, open dates/guests, and
 * retroactive session charges.
 */
interface RevokePassDialogProps {
  readonly onClose: () => void;
  readonly onRevoked: () => void;
}

export function RevokePassDialog({
  target,
  ...callbacks
}: RevokePassDialogProps & { readonly target: RevokePassTarget | null }) {
  return target ? (
    <OpenRevokePassDialog key={target.passId} target={target} {...callbacks} />
  ) : null;
}

function OpenRevokePassDialog({
  target,
  onClose,
  onRevoked,
}: RevokePassDialogProps & { readonly target: RevokePassTarget }) {
  const toast = useToast();
  const [previewEntry, setPreviewEntry] = useState<{
    readonly passId: string;
    readonly state: PreviewState;
  } | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const keyRef = useRef<string>(newIdempotencyKey());
  const { passId } = target;

  useEffect(() => {
    keyRef.current = newIdempotencyKey();
    const controller = new AbortController();
    apiFetch<PassRevokePreview>(`/admin/passes/${encodeURIComponent(passId)}/revoke-preview`, {
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        const valid =
          Array.isArray(data.affectedOpenSessions) && Array.isArray(data.retroChargedSessions);
        setPreviewEntry({
          passId,
          state: valid ? { kind: "ready", data } : { kind: "error" },
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPreviewEntry({ passId, state: { kind: "error" } });
        }
      });
    return () => {
      controller.abort();
    };
  }, [passId, reloadTick]);

  const preview: PreviewState =
    previewEntry?.passId === passId ? previewEntry.state : { kind: "loading" };

  const handleConfirm = () => {
    if (preview.kind !== "ready" || revoking) return;
    setRevoking(true);
    apiFetch(`/admin/passes/${encodeURIComponent(target.passId)}/revoke`, {
      method: "POST",
      body: {},
      idempotencyKey: keyRef.current,
    })
      .then(() => {
        toast.show(`Revoked ${target.memberName}'s pass.`, "success");
        keyRef.current = newIdempotencyKey();
        onRevoked();
      })
      .catch((error: unknown) => {
        const code =
          error instanceof ApiError ? (error.body as { error?: unknown } | null)?.error : undefined;
        if (code !== "idempotency_key_in_progress" && isFinalRefusal(error)) {
          keyRef.current = newIdempotencyKey();
        }
        toast.show(describeError(error), "danger");
      })
      .finally(() => {
        setRevoking(false);
      });
  };

  const canConfirm = preview.kind === "ready" && !revoking;

  return (
    <BottomSheet
      open
      title="Revoke Pass?"
      onClose={() => {
        if (!revoking) onClose();
      }}
      footer={
        <div className="bcq-confirm__actions">
          <Button
            type="button"
            variant="tonal"
            disabled={revoking}
            onClick={() => {
              if (!revoking) onClose();
            }}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive-solid"
            disabled={!canConfirm}
            onClick={handleConfirm}
          >
            {revoking ? "Revoking…" : "Confirm Revocation"}
          </Button>
        </div>
      }
    >
      <div className="bcq-revoke-preview">
        <p className="bcq-confirm__text">
          Revoke {target.memberName}&apos;s {target.seriesLabel || "season pass"}? This frees the
          pass seat and removes pass priority.
        </p>

        {preview.kind === "loading" ? (
          <Skeleton lines={3} label="Loading revocation preview" />
        ) : preview.kind === "error" ? (
          <div className="bcq-revoke-preview__error" role="alert">
            <p className="bcq-revoke-preview__note">
              We couldn’t load the revocation preview. Try again before revoking this pass.
            </p>
            <Button
              type="button"
              variant="tonal"
              onClick={() => {
                setPreviewEntry(null);
                setReloadTick((n) => n + 1);
              }}
            >
              Try Again
            </Button>
          </div>
        ) : (
          <div className="bcq-revoke-preview__body">
            <p className="bcq-revoke-preview__row">
              <span>Pass charge reversal</span>
              <strong className="bcq-num">{String(preview.data.reverseAmountSek)} kr</strong>
            </p>

            {preview.data.waiverCoverSek > 0 ? (
              <p className="bcq-revoke-preview__callout">
                Includes {String(preview.data.waiverCoverSek)} kr waiver — only the remaining{" "}
                {String(preview.data.reverseAmountSek)} kr charge will be reversed.
              </p>
            ) : null}

            {preview.data.overdueClosedCount > 0 ? (
              <p className="bcq-revoke-preview__callout">
                {String(preview.data.overdueClosedCount)} overdue{" "}
                {preview.data.overdueClosedCount === 1 ? "session was" : "sessions were"} closed
                first to calculate final charges.
              </p>
            ) : null}

            {preview.data.affectedOpenSessions.length > 0 ? (
              <div className="bcq-revoke-preview__section">
                <p className="bcq-revoke-preview__subhead">Open Sessions Downgraded</p>
                <ul className="bcq-revoke-preview__list">
                  {preview.data.affectedOpenSessions.map((session) => (
                    <li key={session.eventId} className="bcq-revoke-preview__item">
                      <span className="bcq-revoke-preview__item-title">{session.title}</span>
                      <span className="bcq-revoke-preview__item-meta">
                        {formatSessionDate(session.startsAt)} · RSVP closes{" "}
                        {formatSessionDate(session.rsvpCloseAt)} · {String(session.adhocFee)} kr
                        drop-in if confirmed
                        {session.activeGuestCount > 0
                          ? ` · ${String(session.activeGuestCount)} ${session.activeGuestCount === 1 ? "guest" : "guests"}`
                          : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="bcq-revoke-preview__note">No open RSVPs will be downgraded.</p>
            )}

            {preview.data.retroChargedSessions.length > 0 ? (
              <div className="bcq-revoke-preview__section">
                <p className="bcq-revoke-preview__subhead">Used Sessions Retro-Charged</p>
                <ul className="bcq-revoke-preview__list">
                  {preview.data.retroChargedSessions.map((session) => (
                    <li key={session.eventId} className="bcq-revoke-preview__item">
                      <span className="bcq-revoke-preview__item-title">{session.title}</span>
                      <span className="bcq-revoke-preview__item-meta">
                        {formatSessionDate(session.startsAt)} · {String(session.adhocFee)} kr
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="bcq-revoke-preview__total">
                  Total retroactive charge: {String(preview.data.totalRetroChargeSek)} kr
                </p>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
