import "./receipts-page.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../../api/client";
import { normalizePersonnummer, receiptIssueDate } from "../../../../domain/receipts";
import type {
  ReceiptListItem,
  ReceiptPeriodKind,
  ReceiptPeriodOption,
  ReceiptPreview,
  ReceiptSnapshot,
} from "../../../../domain/receipts/types";
import {
  ExcludedNote,
  IssueReceiptSheet,
  PeriodKindTabs,
  PeriodList,
  ReceiptList,
  ReceiptSection,
  periodLabelForUi,
  type IssueReceiptValues,
} from "../../../components/receipts";
import { EmptyState, ErrorState, Skeleton, useToast } from "../../../components/ui";
import { useFeatureFlag, useFeatureFlagsLoaded } from "../../../lib/flags";
import { ActiveReceiptSheet } from "./ActiveReceiptSheet";
import {
  apiErrorCode,
  describeReceiptError,
  fetchMyReceipt,
  fetchMyReceiptPeriods,
  fetchMyReceiptPreview,
  fetchMyReceipts,
  isFinalRefusal,
  isReceiptNotActiveError,
  issueMyReceipt,
  reissueMyReceipt,
} from "./receiptsApi";

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly forbidden: boolean; readonly offline: boolean }
  | {
      readonly status: "ready";
      readonly periods: readonly ReceiptPeriodOption[];
      readonly receipts: readonly ReceiptListItem[];
    };

interface IssueState {
  readonly preview: ReceiptPreview;
  readonly periodLabel: string;
}

function defaultPeriodKind(periods: readonly ReceiptPeriodOption[]): ReceiptPeriodKind {
  if (periods.some((p) => p.ref.kind === "term" && p.availableCount > 0)) return "term";
  if (periods.some((p) => p.ref.kind === "calendar_year" && p.availableCount > 0)) {
    return "calendar_year";
  }
  return "term";
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && !navigator.onLine;
}

/** Member Receipts screen (`/money/receipts`, §8.1 B–D). */
export function ReceiptsPage() {
  const flagsLoaded = useFeatureFlagsLoaded();
  const moneyOn = useFeatureFlag("money");
  const receiptsOn = useFeatureFlag("receipts");
  const toast = useToast();

  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [memberId, setMemberId] = useState<string | null>(null);
  const [memberName, setMemberName] = useState<string | null>(null);
  const [selectedKind, setSelectedKind] = useState<ReceiptPeriodKind | null>(null);
  const [issueState, setIssueState] = useState<IssueState | null>(null);
  const [activeReceipt, setActiveReceipt] = useState<ReceiptSnapshot | null>(null);
  const [reissueReceipt, setReissueReceipt] = useState<ReceiptSnapshot | null>(null);
  const [openingPeriodKey, setOpeningPeriodKey] = useState<string | null>(null);
  const [openingReceiptId, setOpeningReceiptId] = useState<string | null>(null);

  const issueKeyRef = useRef<string>("");
  const reissueKeyRef = useRef<string>("");
  const openingPeriodRef = useRef(false);
  const openingReceiptRef = useRef(false);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, []);

  const load = useCallback((options?: { silent?: boolean }) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;
    const signal = controller.signal;
    return Promise.all([
      fetchMyReceiptPeriods(signal),
      fetchMyReceipts(signal),
      apiFetch<{ id: string; displayName?: string }>("/me", {
        signal,
        redirectOnUnauthorized: false,
      }).catch(() => null),
    ])
      .then(([periods, receipts, me]) => {
        if (signal.aborted || seq !== loadSeqRef.current || !mountedRef.current) return;
        setMemberId(me?.id ?? receipts[0]?.memberId ?? null);
        setMemberName(me?.displayName ?? null);
        setState({ status: "ready", periods, receipts });
        setSelectedKind((current) => current ?? defaultPeriodKind(periods));
      })
      .catch((error: unknown) => {
        if (signal.aborted || seq !== loadSeqRef.current || !mountedRef.current) return;
        if (options?.silent) return;
        setState({
          status: "error",
          forbidden: error instanceof ApiError && error.status === 403,
          offline: isOffline(),
        });
      });
  }, []);

  useEffect(() => {
    if (!flagsLoaded || !moneyOn || !receiptsOn) return;
    void load();
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [flagsLoaded, moneyOn, receiptsOn, load]);

  const validatePersonnummer = useCallback((raw: string): boolean => {
    try {
      normalizePersonnummer(raw, receiptIssueDate(new Date()).issuedOn);
      return true;
    } catch {
      return false;
    }
  }, []);

  const refreshInBackground = useCallback(() => {
    void load({ silent: true });
  }, [load]);

  const handleNotActive = useCallback(() => {
    setIssueState(null);
    setReissueReceipt(null);
    setActiveReceipt(null);
    toast.show("This receipt is no longer valid.", "danger");
    refreshInBackground();
  }, [toast, refreshInBackground]);

  const openPeriod = useCallback(
    async (period: ReceiptPeriodOption) => {
      if (openingPeriodRef.current) return;
      openingPeriodRef.current = true;
      setOpeningPeriodKey(`${period.ref.kind}:${period.ref.key}`);
      try {
        const preview = await fetchMyReceiptPreview(period.ref);
        if (!mountedRef.current) return;
        issueKeyRef.current = newIdempotencyKey();
        setIssueState({ preview, periodLabel: period.label });
      } catch (error) {
        if (!mountedRef.current) return;
        const code = apiErrorCode(error);
        toast.show(
          describeReceiptError(error, "Couldn't load the receipt preview. Try again."),
          "danger",
        );
        if (code === "nothing_to_receipt") {
          refreshInBackground();
        }
      } finally {
        openingPeriodRef.current = false;
        if (mountedRef.current) setOpeningPeriodKey(null);
      }
    },
    [toast, refreshInBackground],
  );

  const openReceipt = useCallback(
    async (id: string) => {
      if (openingReceiptRef.current) return;
      openingReceiptRef.current = true;
      setOpeningReceiptId(id);
      try {
        const snapshot = await fetchMyReceipt(id);
        if (!mountedRef.current) return;
        setActiveReceipt(snapshot);
      } catch (error) {
        if (!mountedRef.current) return;
        if (isReceiptNotActiveError(error)) {
          handleNotActive();
        } else {
          toast.show(
            describeReceiptError(error, "Couldn't open this receipt. Try again."),
            "danger",
          );
        }
      } finally {
        openingReceiptRef.current = false;
        if (mountedRef.current) setOpeningReceiptId(null);
      }
    },
    [handleNotActive, toast],
  );

  const submitIssue = useCallback(
    async (values: IssueReceiptValues) => {
      if (!issueState) return;
      const { preview } = issueState;
      try {
        const snapshot = await issueMyReceipt(
          {
            kind: preview.ref.kind,
            key: preview.ref.key,
            previewHash: preview.previewHash,
            payer: {
              address: values.payer.address,
              personnummer: values.payer.personnummer,
            },
          },
          issueKeyRef.current,
        );
        setIssueState(null);
        setActiveReceipt(snapshot);
        refreshInBackground();
      } catch (error) {
        if (isReceiptNotActiveError(error)) {
          handleNotActive();
          // Reject so IssueReceiptSheet skips writing rememberedPayer on failure.
          throw new Error("This receipt is no longer valid.", { cause: error });
        }
        if (isFinalRefusal(error)) {
          issueKeyRef.current = newIdempotencyKey();
        }
        if (apiErrorCode(error) === "preview_stale") {
          const message = "Your payments changed. We've refreshed the receipt.";
          const actionMessage = "Review the updated items, then try again.";
          try {
            const refreshed = await fetchMyReceiptPreview(preview.ref);
            // Update preview in place without unmounting IssueReceiptSheet so edits survive.
            setIssueState((current) => (current ? { ...current, preview: refreshed } : null));
          } catch (refreshError) {
            if (apiErrorCode(refreshError) === "nothing_to_receipt") {
              const emptyMsg = describeReceiptError(refreshError);
              toast.show(emptyMsg, "danger");
              setIssueState(null);
              refreshInBackground();
              throw new Error(emptyMsg, { cause: refreshError });
            }
            throw new Error(describeReceiptError(refreshError, actionMessage), {
              cause: refreshError,
            });
          }
          // Show both lines inside the sheet banner so no toast stacks over the sticky footer.
          throw new Error(`${message}\n${actionMessage}`, { cause: error });
        }
        throw new Error(describeReceiptError(error, "Couldn't issue the receipt. Try again."), {
          cause: error,
        });
      }
    },
    [issueState, handleNotActive, refreshInBackground, toast],
  );

  const submitReissue = useCallback(
    async (values: IssueReceiptValues) => {
      if (!reissueReceipt) return;
      try {
        const snapshot = await reissueMyReceipt(
          reissueReceipt.id,
          {
            payer: {
              address: values.payer.address,
              personnummer: values.payer.personnummer,
            },
          },
          reissueKeyRef.current,
        );
        setReissueReceipt(null);
        setActiveReceipt(snapshot);
        refreshInBackground();
      } catch (error) {
        if (isReceiptNotActiveError(error) || apiErrorCode(error) === "not_active") {
          handleNotActive();
          throw new Error("This receipt is no longer valid.", { cause: error });
        }
        if (isFinalRefusal(error)) {
          reissueKeyRef.current = newIdempotencyKey();
        }
        throw new Error(describeReceiptError(error, "Couldn't reissue the receipt. Try again."), {
          cause: error,
        });
      }
    },
    [reissueReceipt, handleNotActive, refreshInBackground],
  );

  const activeKind: ReceiptPeriodKind = selectedKind ?? "term";

  const visiblePeriods = useMemo(
    () => (state.status === "ready" ? state.periods.filter((p) => p.ref.kind === activeKind) : []),
    [state, activeKind],
  );

  const excludedSummary = useMemo(() => {
    let unpaidCount = 0;
    let unpaidSek = 0;
    let partlyPaidCount = 0;
    for (const period of visiblePeriods) {
      unpaidCount += period.excluded.unpaidCount;
      unpaidSek += period.excluded.unpaidSek;
      partlyPaidCount += period.excluded.partlyPaidCount;
    }
    return { unpaidCount, unpaidSek, partlyPaidCount };
  }, [visiblePeriods]);

  if (!flagsLoaded) {
    return <Skeleton label="Loading receipts" />;
  }

  if (!moneyOn || !receiptsOn) {
    return <EmptyState title="Receipts">Receipts are not switched on yet.</EmptyState>;
  }

  return (
    <section aria-labelledby="receipts-title" className="bcq-rcpt-page">
      <h1 id="receipts-title" className="bcq-page__title">
        Receipts
      </h1>

      {state.status === "loading" ? <Skeleton label="Loading receipts" /> : null}

      {state.status === "error" ? (
        <ErrorState
          title="Couldn't load receipts"
          onRetry={() => {
            setState({ status: "loading" });
            void load();
          }}
        >
          {state.forbidden
            ? "Your account can't open receipts right now."
            : state.offline
              ? "You're offline. Check your connection and try again."
              : "Check your connection and try again."}
        </ErrorState>
      ) : null}

      {state.status === "ready" ? (
        <>
          <ReceiptSection title="Get a Receipt">
            <PeriodKindTabs value={activeKind} onChange={setSelectedKind} />
            <PeriodList
              periods={visiblePeriods}
              busyKey={openingPeriodKey}
              onSelect={(period) => {
                void openPeriod(period);
              }}
            />
            <ExcludedNote excluded={excludedSummary} moneyHref="/money" />
          </ReceiptSection>

          <ReceiptList
            items={state.receipts}
            busyId={openingReceiptId}
            onOpen={(id) => {
              void openReceipt(id);
            }}
            onOpenReplacement={(id) => {
              void openReceipt(id);
            }}
          />
        </>
      ) : null}

      {issueState ? (
        <IssueReceiptSheet
          open
          mode="issue"
          periodLabel={issueState.periodLabel}
          lines={issueState.preview.lines}
          alreadyOnReceipts={issueState.preview.alreadyOnReceipts}
          initialPayer={{ name: issueState.preview.payerDefaults.name }}
          validatePersonnummer={validatePersonnummer}
          rememberPayer
          memberId={memberId}
          readOnlyDetails
          onSubmit={submitIssue}
          onClose={() => {
            setIssueState(null);
          }}
        />
      ) : null}

      {activeReceipt && !reissueReceipt ? (
        <ActiveReceiptSheet
          receipt={activeReceipt}
          onFixDetails={() => {
            reissueKeyRef.current = newIdempotencyKey();
            setReissueReceipt(activeReceipt);
          }}
          onClose={() => {
            setActiveReceipt(null);
          }}
        />
      ) : null}

      {reissueReceipt ? (
        <IssueReceiptSheet
          open
          mode="reissue"
          receiptNumber={reissueReceipt.number}
          periodLabel={periodLabelForUi(reissueReceipt.periodLabel)}
          lines={reissueReceipt.lines}
          initialPayer={{
            ...reissueReceipt.payer,
            name: memberName ?? reissueReceipt.payer.name,
          }}
          validatePersonnummer={validatePersonnummer}
          rememberPayer={false}
          readOnlyDetails
          onSubmit={submitReissue}
          onClose={() => {
            setReissueReceipt(null);
          }}
        />
      ) : null}
    </section>
  );
}
