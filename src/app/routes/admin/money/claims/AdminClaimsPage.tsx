import "../../../members/members.css";
import "../money.css";
import { useCallback, useEffect, useRef, useState } from "react";

import { apiFetch, isFinalRefusal, newIdempotencyKey } from "../../../../api/client";
import {
  AppLink,
  Button,
  ChevronRightIcon,
  DisclosureSection,
  EmptyState,
  ErrorState,
  Skeleton,
  StatusChip,
  useToast,
} from "../../../../components/ui";
import { useFeatureFlag } from "../../../../lib/flags";
import { balanceTone, describeBalance } from "../moneyApi";
import {
  RejectClaimSheet,
  confirmPaymentClaim,
  describeAdminClaimError,
  formatClaimDay,
} from "./claimActions";

export interface AdminPaymentClaim {
  readonly id: string;
  readonly memberId: string;
  readonly amountSek: number;
  readonly paidOn: string;
  readonly note: string | null;
  readonly status: "pending" | "confirmed" | "rejected";
  readonly decidedAt: string | null;
  readonly rejectReason: string | null;
  readonly displayName: string;
  readonly paymentRef: string;
  readonly balanceSek: number;
  readonly isOwn: boolean;
}

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | {
      readonly kind: "ready";
      readonly claims: readonly AdminPaymentClaim[];
      readonly history: readonly AdminPaymentClaim[];
    };

/** Admin claims queue (S5.5, PLAN §9): one-tap confirm or reject with reason, plus decided history. */
export function AdminClaimsPage() {
  const moneyOn = useFeatureFlag("money");
  const toast = useToast();
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<AdminPaymentClaim | null>(null);
  const confirmKeysRef = useRef(new Map<string, string>());

  const load = useCallback((signal?: AbortSignal) => {
    return apiFetch<{ claims: AdminPaymentClaim[]; history?: AdminPaymentClaim[] }>(
      "/admin/payment-claims",
      signal ? { signal } : {},
    )
      .then((data) => {
        if (!signal?.aborted) {
          setState({ kind: "ready", claims: data.claims, history: data.history ?? [] });
        }
      })
      .catch(() => {
        if (!signal?.aborted) setState({ kind: "error" });
      });
  }, []);

  useEffect(() => {
    if (!moneyOn) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [moneyOn, load]);

  if (!moneyOn) {
    return <EmptyState title="Money">Money is not switched on yet.</EmptyState>;
  }
  if (state.kind === "loading") return <Skeleton label="Loading payment claims" />;
  if (state.kind === "error") {
    return (
      <ErrorState
        title="Couldn't load payment claims"
        onRetry={() => {
          setState({ kind: "loading" });
          void load();
        }}
      >
        Check your connection, or that you are signed in as an admin.
      </ErrorState>
    );
  }

  async function confirmClaim(claim: AdminPaymentClaim) {
    const key = confirmKeysRef.current.get(claim.id) ?? newIdempotencyKey();
    confirmKeysRef.current.set(claim.id, key);
    setBusyId(claim.id);
    try {
      const { message, tone } = await confirmPaymentClaim(claim, key);
      confirmKeysRef.current.delete(claim.id);
      toast.show(message, tone);
      await load();
    } catch (error) {
      const { message, reload } = describeAdminClaimError(error);
      toast.show(message, "danger");
      if (isFinalRefusal(error)) {
        confirmKeysRef.current.delete(claim.id);
      }
      if (reload) await load();
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="bcq-page bcq-money-page" aria-labelledby="admin-claims-title">
      <h1 id="admin-claims-title" className="bcq-page__title">
        Payment Claims
      </h1>
      {state.claims.length === 0 ? (
        <EmptyState title="No Pending Claims">New member claims appear here for review.</EmptyState>
      ) : (
        <ul className="bcq-members" aria-label="Pending payment claims">
          {state.claims.map((claim) => (
            <li key={claim.id} className="bcq-member">
              <div className="bcq-member__head">
                <AppLink
                  href={`/admin/money/members/${encodeURIComponent(claim.memberId)}`}
                  className="bcq-claim-member-link"
                >
                  <span>{claim.displayName}</span>
                  <span className="bcq-claim-member-link__chevron" aria-hidden="true">
                    <ChevronRightIcon />
                  </span>
                </AppLink>
                <span className="bcq-money-amount">{claim.amountSek} kr</span>
                <StatusChip tone={balanceTone(claim.balanceSek)}>
                  {describeBalance(claim.balanceSek)}
                </StatusChip>
                {claim.isOwn ? <StatusChip tone="info">Your claim</StatusChip> : null}
              </div>
              <p className="bcq-member__meta">
                Paid <time dateTime={claim.paidOn}>{formatClaimDay(claim.paidOn)}</time> · Ref{" "}
                {claim.paymentRef}
                {claim.note ? ` · ${claim.note}` : ""}
              </p>
              {claim.isOwn ? (
                <p className="bcq-field__hint">
                  Another admin must confirm or reject your own claim.
                </p>
              ) : null}
              <div className="bcq-member__actions">
                <Button
                  aria-label={`Confirm ${claim.displayName} ${String(claim.amountSek)} kr`}
                  disabled={claim.isOwn || busyId === claim.id}
                  onClick={() => void confirmClaim(claim)}
                >
                  Confirm
                </Button>
                <Button
                  variant="destructive-tonal"
                  aria-label={`Reject ${claim.displayName} ${String(claim.amountSek)} kr`}
                  disabled={claim.isOwn || busyId === claim.id}
                  onClick={() => {
                    setRejecting(claim);
                  }}
                >
                  Reject
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {state.history.length > 0 ? (
        <DisclosureSection label={`Past Claims (${String(state.history.length)})`}>
          <ul className="bcq-members" aria-label="Decided payment claims">
            {state.history.map((claim) => (
              <li key={claim.id} className="bcq-member">
                <div className="bcq-member__head">
                  <AppLink
                    href={`/admin/money/members/${encodeURIComponent(claim.memberId)}`}
                    className="bcq-claim-member-link"
                  >
                    <span>{claim.displayName}</span>
                    <span className="bcq-claim-member-link__chevron" aria-hidden="true">
                      <ChevronRightIcon />
                    </span>
                  </AppLink>
                  <span className="bcq-money-amount">{claim.amountSek} kr</span>
                  <StatusChip tone={claim.status === "confirmed" ? "success" : "danger"}>
                    {claim.status === "confirmed" ? "Confirmed" : "Rejected"}
                  </StatusChip>
                </div>
                <p className="bcq-member__meta">
                  Paid <time dateTime={claim.paidOn}>{formatClaimDay(claim.paidOn)}</time> · Ref{" "}
                  {claim.paymentRef}
                  {claim.decidedAt ? ` · Decided ${formatClaimDay(claim.decidedAt)}` : ""}
                  {claim.note ? ` · ${claim.note}` : ""}
                </p>
                {claim.rejectReason ? (
                  <p className="bcq-field__hint">Reason: {claim.rejectReason}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </DisclosureSection>
      ) : null}

      {rejecting ? (
        <RejectClaimSheet
          claim={rejecting}
          onClose={() => {
            setRejecting(null);
          }}
          onRejected={async () => {
            setRejecting(null);
            toast.show("Claim rejected", "success");
            await load();
          }}
        />
      ) : null}
    </section>
  );
}
