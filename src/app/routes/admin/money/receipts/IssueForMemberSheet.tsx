import { useCallback, useEffect, useRef, useState } from "react";

import { newIdempotencyKey } from "../../../../api/client";
import {
  ExcludedNote,
  IssueReceiptSheet,
  PeriodKindTabs,
  PeriodList,
  ReceiptSheet,
  periodLabelForUi,
  type IssueReceiptValues,
} from "../../../../components/receipts";
import { BottomSheet, ErrorState, Skeleton, useToast } from "../../../../components/ui";
import { isTouchPrimary, savePdf } from "../../../../lib/receipt-pdf/savePdf";
import { usePreparedPdf } from "../../../../lib/receipt-pdf/usePreparedPdf";
import type {
  ReceiptPeriodKind,
  ReceiptPeriodOption,
  ReceiptPreview,
  ReceiptSnapshot,
} from "../../../../../domain/receipts/types";
import {
  describeAdminReceiptError,
  fetchMemberReceiptPeriods,
  fetchMemberReceiptPreview,
  getReceiptErrorCode,
  isFinalRefusal,
  isReceiptNotActiveError,
  isValidPersonnummer,
  issueMemberReceipt,
} from "./receiptsAdminApi";

import "./admin-receipts.css";

export interface IssueForMemberSheetProps {
  readonly open: boolean;
  readonly memberId: string;
  readonly memberName: string;
  readonly onClose: () => void;
  readonly onIssued?: (snapshot: ReceiptSnapshot) => void;
}

type PeriodsState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly periods: readonly ReceiptPeriodOption[] };

function defaultPeriodKind(periods: readonly ReceiptPeriodOption[]): ReceiptPeriodKind {
  if (periods.some((p) => p.ref.kind === "term" && p.availableCount > 0)) return "term";
  if (periods.some((p) => p.ref.kind === "calendar_year" && p.availableCount > 0)) {
    return "calendar_year";
  }
  return "term";
}

function IssuedReceiptSheet({
  open,
  snapshot,
  onClose,
}: {
  readonly open: boolean;
  readonly snapshot: ReceiptSnapshot;
  readonly onClose: () => void;
}) {
  const prepared = usePreparedPdf(snapshot);
  const [notice, setNotice] = useState<{
    readonly text: string;
    readonly tone: "success" | "danger";
  } | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    },
    [],
  );

  const showNotice = (text: string, tone: "success" | "danger") => {
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    setNotice({ text, tone });
    noticeTimerRef.current = setTimeout(() => {
      setNotice(null);
    }, 4000);
  };

  return (
    <ReceiptSheet
      open={open}
      receipt={snapshot}
      touch={isTouchPrimary()}
      onClose={onClose}
      pdf={{
        status: prepared.status,
        errorCode: prepared.errorCode,
        notice,
        onSave: () => {
          if (!prepared.bytes) return;
          void savePdf(prepared.bytes, prepared.filename).then(
            (outcome) => {
              if (outcome === "downloaded") showNotice("Saved", "success");
            },
            () => {
              showNotice("Couldn't save the PDF. Try again.", "danger");
            },
          );
        },
        onRetry: prepared.retry,
      }}
    />
  );
}

/**
 * Admin issue-for-member flow (§8.2 E). Picks a period for the member, opens `IssueReceiptSheet`
 * with `rememberPayer={false}` (never touches this device's localStorage), and swaps to the
 * drawable `ReceiptSheet` once issued.
 */
export function IssueForMemberSheet(props: IssueForMemberSheetProps) {
  if (!props.open) return null;
  return <IssueForMemberInner {...props} />;
}

function IssueForMemberInner({
  open,
  memberId,
  memberName,
  onClose,
  onIssued,
}: IssueForMemberSheetProps) {
  const toast = useToast();
  const [periodsState, setPeriodsState] = useState<PeriodsState>({ kind: "loading" });
  const [kind, setKind] = useState<ReceiptPeriodKind>("term");
  const [selectedLabel, setSelectedLabel] = useState("");
  const [preview, setPreview] = useState<ReceiptPreview | null>(null);
  const [loadingPeriodKey, setLoadingPeriodKey] = useState<string | null>(null);
  const [issueKey, setIssueKey] = useState(newIdempotencyKey);
  const [issued, setIssued] = useState<ReceiptSnapshot | null>(null);

  const loadingPreviewRef = useRef(false);
  const previewAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewAbortRef.current?.abort();
    };
  }, []);

  const loadPeriods = useCallback(
    (signal?: AbortSignal) => {
      fetchMemberReceiptPeriods(memberId, signal)
        .then(({ periods }) => {
          if (signal?.aborted || !mountedRef.current) return;
          setKind(defaultPeriodKind(periods));
          setPeriodsState({ kind: "ready", periods });
        })
        .catch(() => {
          if (!signal?.aborted && mountedRef.current) setPeriodsState({ kind: "error" });
        });
    },
    [memberId],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadPeriods(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadPeriods]);

  const handleSelectPeriod = (period: ReceiptPeriodOption) => {
    if (loadingPreviewRef.current) return;
    loadingPreviewRef.current = true;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setLoadingPeriodKey(`${period.ref.kind}:${period.ref.key}`);
    setSelectedLabel(period.label);
    setIssueKey(newIdempotencyKey());
    fetchMemberReceiptPreview(memberId, period.ref, controller.signal)
      .then((nextPreview) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setPreview(nextPreview);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        toast.show(describeAdminReceiptError(error), "danger");
      })
      .finally(() => {
        loadingPreviewRef.current = false;
        if (mountedRef.current) setLoadingPeriodKey(null);
      });
  };

  const handleSubmit = async (values: IssueReceiptValues) => {
    if (!preview) return;
    try {
      const snapshot = await issueMemberReceipt(
        memberId,
        {
          kind: preview.ref.kind,
          key: preview.ref.key,
          previewHash: preview.previewHash,
          payer: values.payer,
          lineDescriptions: values.descriptions,
        },
        issueKey,
      );
      setIssueKey(newIdempotencyKey());
      onIssued?.(snapshot);
      setIssued(snapshot);
    } catch (error: unknown) {
      if (isReceiptNotActiveError(error)) {
        toast.show("This receipt is no longer valid.", "danger");
        onClose();
        return;
      }
      const code = getReceiptErrorCode(error);
      if (code === "preview_stale") {
        setIssueKey(newIdempotencyKey());
        let refreshed: ReceiptPreview;
        try {
          refreshed = await fetchMemberReceiptPreview(memberId, preview.ref);
        } catch (refreshError: unknown) {
          if (getReceiptErrorCode(refreshError) === "nothing_to_receipt") {
            toast.show(describeAdminReceiptError(refreshError), "neutral");
            setPreview(null);
            setPeriodsState({ kind: "loading" });
            loadPeriods();
            return;
          }
          throw new Error(describeAdminReceiptError(refreshError), { cause: refreshError });
        }
        setPreview(refreshed);
        // Show both lines inside the sheet banner so no toast stacks over the sticky footer.
        throw new Error(
          "This member's payments changed. We've refreshed the receipt.\nReview the updated items, then try again.",
          { cause: error },
        );
      }
      if (isFinalRefusal(error)) setIssueKey(newIdempotencyKey());
      throw new Error(describeAdminReceiptError(error), { cause: error });
    }
  };

  if (issued) {
    return <IssuedReceiptSheet open={open} snapshot={issued} onClose={onClose} />;
  }

  if (preview) {
    return (
      <IssueReceiptSheet
        open={open}
        mode="issue"
        periodLabel={selectedLabel || periodLabelForUi(preview.periodLabel)}
        lines={preview.lines}
        alreadyOnReceipts={preview.alreadyOnReceipts}
        initialPayer={{ name: preview.payerDefaults.name }}
        rememberPayer={false}
        validatePersonnummer={isValidPersonnummer}
        onSubmit={handleSubmit}
        onClose={() => {
          setPreview(null);
        }}
      />
    );
  }

  const shownPeriods =
    periodsState.kind === "ready" ? periodsState.periods.filter((p) => p.ref.kind === kind) : [];
  const excluded = shownPeriods.reduce(
    (acc, p) => ({
      unpaidCount: acc.unpaidCount + p.excluded.unpaidCount,
      unpaidSek: acc.unpaidSek + p.excluded.unpaidSek,
      partlyPaidCount: acc.partlyPaidCount + p.excluded.partlyPaidCount,
    }),
    { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
  );

  return (
    <BottomSheet open={open} title={`Receipt for ${memberName}`} onClose={onClose}>
      <div className="bcq-admin-rcpt-period-sheet">
        {periodsState.kind === "loading" ? (
          <Skeleton label="Loading periods" />
        ) : periodsState.kind === "error" ? (
          <ErrorState
            title="Couldn't load periods"
            onRetry={() => {
              setPeriodsState({ kind: "loading" });
              loadPeriods();
            }}
          >
            Check your connection and try again.
          </ErrorState>
        ) : (
          <>
            <PeriodKindTabs value={kind} onChange={setKind} />
            <PeriodList
              periods={shownPeriods}
              busyKey={loadingPeriodKey}
              onSelect={handleSelectPeriod}
            />
            <ExcludedNote excluded={excluded} hideMoneyLink />
          </>
        )}
      </div>
    </BottomSheet>
  );
}
