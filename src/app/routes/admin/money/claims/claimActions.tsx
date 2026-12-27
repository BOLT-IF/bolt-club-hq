import { useState, type SyntheticEvent } from "react";

import { ApiError, apiFetch, isFinalRefusal, newIdempotencyKey } from "../../../../api/client";
import { BottomSheet, Button, type ToastTone } from "../../../../components/ui";

const claimDayFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** Formats a claim YYYY-MM-DD date or ISO timestamp as "20 Feb 2027" in UTC. */
export function formatClaimDay(day: string): string {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T00:00:00Z`) : new Date(day);
  return Number.isNaN(parsed.getTime()) ? day : claimDayFmt.format(parsed);
}

const ADMIN_CLAIM_ERROR_MESSAGES: Record<string, string> = {
  own_claim: "You can't confirm or reject your own payment claim. Another admin must review it.",
  reason_required: "A reason is required.",
  claim_not_found: "That claim no longer exists. Reload the queue.",
  claim_decided: "This claim has already been decided. Reloading the queue.",
  self_ledger_blocked: "This is your own ledger. Another admin must confirm it.",
  idempotency_key_in_progress: "Still saving the first attempt. Try again in a moment.",
  idempotency_conflict: "This was already saved with different details. Reload the page.",
};

export function describeAdminClaimError(error: unknown): { message: string; reload: boolean } {
  if (error instanceof ApiError) {
    const code = (error.body as { error?: unknown } | null)?.error;
    if (typeof code === "string" && ADMIN_CLAIM_ERROR_MESSAGES[code]) {
      return {
        message: ADMIN_CLAIM_ERROR_MESSAGES[code],
        reload: code === "claim_decided" || code === "claim_not_found",
      };
    }
    if (error.status === 403) {
      return { message: "You don't have permission to do that.", reload: false };
    }
  }
  return { message: "Couldn't save. Check your connection and try again.", reload: false };
}

export async function confirmPaymentClaim(
  claim: { readonly id: string; readonly amountSek: number },
  idempotencyKey: string,
): Promise<{ readonly message: string; readonly tone: ToastTone }> {
  const res = await apiFetch<{ warning?: string }>(
    `/admin/payment-claims/${encodeURIComponent(claim.id)}/confirm`,
    {
      method: "POST",
      body: {},
      idempotencyKey,
    },
  );
  if (res.warning === "claim_exceeds_balance") {
    return {
      message: `Payment confirmed (${String(claim.amountSek)} kr) — exceeds balance, credit created.`,
      tone: "neutral",
    };
  }
  return {
    message: `Payment confirmed (${String(claim.amountSek)} kr)`,
    tone: "success",
  };
}

export interface RejectClaimTarget {
  readonly id: string;
  readonly displayName: string;
  readonly amountSek: number;
  readonly paidOn: string;
}

export function RejectClaimSheet({
  claim,
  onClose,
  onRejected,
}: {
  readonly claim: RejectClaimTarget;
  readonly onClose: () => void;
  readonly onRejected: () => Promise<void>;
}) {
  const [key, setKey] = useState(newIdempotencyKey);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    const trimmed = reason.trim();
    if (trimmed === "") {
      setError("A reason is required.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await apiFetch(`/admin/payment-claims/${encodeURIComponent(claim.id)}/reject`, {
        method: "POST",
        body: { reason: trimmed },
        idempotencyKey: key,
      });
      await onRejected();
    } catch (failure) {
      const { message } = describeAdminClaimError(failure);
      setError(message);
      if (isFinalRefusal(failure)) setKey(newIdempotencyKey());
      setBusy(false);
    }
  }

  return (
    <BottomSheet open title={`Reject ${claim.displayName}'s Claim`} onClose={onClose}>
      <p className="bcq-member__meta bcq-tabular-nums">
        {claim.amountSek} kr · Paid {formatClaimDay(claim.paidOn)}
      </p>
      <form className="bcq-form" noValidate onSubmit={(e) => void submit(e)}>
        <div className="bcq-field">
          <label className="bcq-field__label" htmlFor="claim-reject-reason">
            Reason
          </label>
          <textarea
            id="claim-reject-reason"
            className="bcq-input bcq-textarea"
            maxLength={500}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
            }}
          />
        </div>
        {error ? (
          <p className="bcq-field__error" role="alert">
            {error}
          </p>
        ) : null}
        <Button type="submit" variant="destructive-solid" block disabled={busy}>
          Reject Claim
        </Button>
      </form>
    </BottomSheet>
  );
}
