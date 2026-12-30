import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";

import { ApiError, SIGN_IN_PATH, apiFetch, newIdempotencyKey } from "../../../../../api/client";
import { PeriodKindTabs } from "../../../../../components/receipts";
import {
  Button,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  Skeleton,
  StatusChip,
  useToast,
  type StatusTone,
} from "../../../../../components/ui";
import { receiptIssueDate } from "../../../../../../domain/receipts";
import type { ReceiptPeriodKind } from "../../../../../../domain/receipts/types";
import { cx } from "../../../../../lib/cx";
import { useFeatureFlag, useFeatureFlagsLoaded } from "../../../../../lib/flags";
import { drawReceiptPdf } from "../../../../../lib/receipt-pdf/draw";
import { receiptFilename } from "../../../../../lib/receipt-pdf/filename";
import { zipPdfs } from "../../../../../lib/receipt-pdf/zip";
import { useWideScreen } from "../../../../../lib/useWideScreen";
import { useBackTarget } from "../../../../../shell/AppShell";
import { readCsvFile } from "../../../bulk/BulkUpload";
import {
  AlertIcon,
  CheckIcon,
  DownloadIcon,
  FilterPills,
  LockIcon,
  MonitorIcon,
  StopIcon,
  SummaryTiles,
  UploadIcon,
  formatKr,
  plural,
} from "../../../bulk/bulkUi";
import {
  describeAdminReceiptError,
  fetchAdminReceipts,
  fetchMemberReceiptPreview,
  getReceiptErrorCode,
  isReceiptNotActiveError,
  issueMemberReceipt,
} from "../receiptsAdminApi";
import {
  PREVIEW_CONCURRENCY,
  buildBulkPeriodOptions,
  buildIssueRequestBody,
  bulkZipFilename,
  classifyReviewRow,
  parsePayerCsv,
  runWithConcurrency,
  type BulkMember,
  type BulkPeriodOption,
  type BulkReviewRow,
  type BulkReviewStatus,
  type BulkRunOutcome,
  type BulkRunStatus,
  type BulkTerm,
  type CsvPayerDetails,
  type PreviewFetchResult,
} from "./plan";

import "../../../../../components/receipts/receipts.css";
import "../../../bulk/bulk.css";
import "./bulk-receipts.css";

type Step = "period" | "csv" | "review" | "issue" | "results";

const STEP_LABELS: ReadonlyArray<{ readonly step: Step; readonly label: string }> = [
  { step: "period", label: "Period" },
  { step: "csv", label: "Payer Details" },
  { step: "review", label: "Review" },
  { step: "issue", label: "Issue" },
  { step: "results", label: "Results" },
];

const REVIEW_PILL: Record<BulkReviewStatus, { readonly label: string; readonly tone: StatusTone }> =
  {
    ready: { label: "Ready", tone: "success" },
    already_receipted: { label: "Already Receipted", tone: "neutral" },
    nothing_to_receipt: { label: "Nothing to Receipt", tone: "neutral" },
    error: { label: "Error", tone: "danger" },
  };

const RUN_PILL: Record<BulkRunStatus, { readonly label: string; readonly tone: StatusTone }> = {
  issued: { label: "Issued", tone: "success" },
  replayed: { label: "Already Issued", tone: "neutral" },
  failed: { label: "Failed", tone: "danger" },
};

const REPLAYED_NOT_ACTIVE_MESSAGE = "Previously issued receipt is no longer valid.";
const SESSION_EXPIRED_MESSAGE = "Your session expired. Sign in and run the same period again.";

function StepIndicator({ step }: { readonly step: Step }) {
  const current = STEP_LABELS.findIndex((s) => s.step === step);
  const finished = step === "results";
  return (
    <ol className="bcq-bulk-steps bcq-bulk-rcpt-steps" aria-label="Progress">
      {STEP_LABELS.map((item, index) => {
        const done = index < current || (finished && index === current);
        const isCurrent = index === current;
        return (
          <li
            key={item.step}
            className={cx("bcq-bulk-step", isCurrent && "is-current", done && "is-done")}
            aria-current={isCurrent ? "step" : undefined}
          >
            <span className="bcq-bulk-step__dot" aria-hidden="true">
              {done ? <CheckIcon size={12} /> : index + 1}
            </span>
            <span className="bcq-bulk-step__label">{item.label}</span>
            {done && !isCurrent ? <span className="bcq-visually-hidden"> (done)</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

type ReviewFilter = "all" | BulkReviewStatus;
type ResultFilter = "all" | BulkRunStatus;

const NON_RETRYABLE_CODES = new Set([
  "receipt_not_active",
  "nothing_to_receipt",
  "receipt_details_missing",
  "unprintable_text",
  "invalid_payer",
  "personnummer_invalid",
  "receipt_sequence_exhausted",
  "member_erased",
]);

function isRetryableOutcome(outcome: BulkRunOutcome): boolean {
  return (
    outcome.status === "failed" &&
    (outcome.errorCode === null || !NON_RETRYABLE_CODES.has(outcome.errorCode))
  );
}

function isUnauthorizedError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

function bulkResultHeadline(issuedCount: number, replayedCount: number, failedCount: number) {
  if (failedCount > 0) {
    return issuedCount === 0 && replayedCount === 0
      ? "Nothing Issued"
      : "Finished with Some Issues";
  }
  return issuedCount === 0 ? "No New Receipts" : "Receipts Issued";
}

/** Admin bulk receipts & ZIP generator (S12.8, §8.2 G). Desktop only. */
export function BulkReceiptsPage() {
  useBackTarget({ label: "Receipts", fallback: "/admin/money/receipts" });
  const flagsLoaded = useFeatureFlagsLoaded();
  const moneyOn = useFeatureFlag("money");
  const receiptsOn = useFeatureFlag("receipts");
  const wide = useWideScreen();
  const toast = useToast();

  const [step, setStep] = useState<Step>("period");
  const [terms, setTerms] = useState<BulkTerm[]>([]);
  const [members, setMembers] = useState<BulkMember[]>([]);
  const [loadingInit, setLoadingInit] = useState(true);
  const [initError, setInitError] = useState<string | null>(null);

  // Step 1: Period
  const [kind, setKind] = useState<ReceiptPeriodKind>("term");
  const [selectedKey, setSelectedKey] = useState("");
  const [runPeriod, setRunPeriod] = useState<BulkPeriodOption | null>(null);

  // Step 2: Optional payer CSV
  const [csvText, setCsvText] = useState("");
  const [csvFileName, setCsvFileName] = useState<string | null>(null);
  const [csvReadError, setCsvReadError] = useState<string | null>(null);

  // Step 3: Review
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewProgress, setReviewProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewRows, setReviewRows] = useState<BulkReviewRow[]>([]);
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>("all");

  // Step 4: Issue
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [issueProgress, setIssueProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const [issuing, setIssuing] = useState(false);
  const [stopping, setStopping] = useState(false);

  // Step 5: Results & ZIP
  const [outcomes, setOutcomes] = useState<BulkRunOutcome[]>([]);
  const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
  const [zipping, setZipping] = useState(false);
  const [zipProgress, setZipProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const [zipError, setZipError] = useState<string | null>(null);

  const generationRef = useRef(0);
  const csvReadGenRef = useRef(0);
  const dataLoadedRef = useRef(false);
  const periodInitializedRef = useRef(false);
  const issuingRef = useRef(false);
  const zippingRef = useRef(false);
  const stoppedRef = useRef(false);
  const unmountedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const now = useMemo(() => new Date(), []);
  const issuedOn = useMemo(() => receiptIssueDate(now).issuedOn, [now]);

  const applyInitialData = useCallback(
    (termsRes: { terms: BulkTerm[] }, membersRes: { members: BulkMember[] }) => {
      dataLoadedRef.current = true;
      setTerms(termsRes.terms);
      setMembers(membersRes.members);
      if (!periodInitializedRef.current) {
        periodInitializedRef.current = true;
        const initialTerms = buildBulkPeriodOptions(termsRes.terms, "term", now);
        const firstTerm = initialTerms[0];
        if (firstTerm) {
          setKind("term");
          setSelectedKey(firstTerm.ref.key);
        } else {
          const fallbackYears = buildBulkPeriodOptions([], "calendar_year", now);
          setKind("calendar_year");
          setSelectedKey(fallbackYears[0]?.ref.key ?? "");
        }
      }
      setLoadingInit(false);
    },
    [now],
  );

  const fetchInitialData = useCallback(
    (signal?: AbortSignal) => {
      const gen = ++generationRef.current;
      const opts = signal ? { signal } : undefined;
      void Promise.all([
        apiFetch<{ terms: BulkTerm[] }>("/terms", opts),
        apiFetch<{ members: BulkMember[] }>("/admin/members", opts),
      ]).then(
        ([termsRes, membersRes]) => {
          if (gen !== generationRef.current || signal?.aborted) return;
          applyInitialData(termsRes, membersRes);
        },
        (error: unknown) => {
          if (gen !== generationRef.current || signal?.aborted) return;
          setInitError(describeAdminReceiptError(error));
          setLoadingInit(false);
        },
      );
    },
    [applyInitialData],
  );

  const retryInitialData = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoadingInit(true);
    setInitError(null);
    fetchInitialData(controller.signal);
  }, [fetchInitialData]);

  // Abort in-flight work only on actual component unmount.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      generationRef.current += 1;
      abortRef.current?.abort();
    };
  }, []);

  // Load terms and members once flags are enabled and viewport is wide.
  // Never overwrites the selected period when resizing across 768 px.
  useEffect(() => {
    if (!flagsLoaded || !moneyOn || !receiptsOn || !wide || dataLoadedRef.current) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    fetchInitialData(controller.signal);
  }, [flagsLoaded, moneyOn, receiptsOn, wide, fetchInitialData]);

  // Warn before closing tab while issuing receipts.
  useEffect(() => {
    if (!issuing) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, [issuing]);

  const periodOptions = useMemo(() => buildBulkPeriodOptions(terms, kind, now), [terms, kind, now]);

  const selectedPeriod: BulkPeriodOption | undefined = useMemo(
    () => periodOptions.find((o) => o.ref.key === selectedKey) ?? periodOptions[0],
    [periodOptions, selectedKey],
  );

  const handleKindChange = (nextKind: ReceiptPeriodKind) => {
    setKind(nextKind);
    const nextOptions = buildBulkPeriodOptions(terms, nextKind, now);
    setSelectedKey(nextOptions[0]?.ref.key ?? "");
  };

  const nonErasedMembers = useMemo(() => members.filter((m) => m.status !== "erased"), [members]);

  const csvValidation = useMemo(
    () => parsePayerCsv(csvText, members, issuedOn),
    [csvText, members, issuedOn],
  );

  const hasCsvError =
    csvReadError !== null ||
    csvValidation.fileErrors.length > 0 ||
    csvValidation.rowErrors.length > 0;

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const readGen = ++csvReadGenRef.current;
    setCsvReadError(null);
    readCsvFile(file).then(
      (text) => {
        if (readGen !== csvReadGenRef.current) return;
        setCsvText(text);
        setCsvFileName(file.name);
      },
      (error: unknown) => {
        if (readGen !== csvReadGenRef.current) return;
        setCsvReadError(error instanceof Error ? error.message : "Couldn't read this file.");
      },
    );
  };

  const startReview = useCallback(
    async (overridePayers?: ReadonlyMap<string, CsvPayerDetails>) => {
      if (!selectedPeriod) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const isAborted = () => controller.signal.aborted;
      const isStopped = () => stoppedRef.current;
      const isUnmounted = () => unmountedRef.current;
      const gen = ++generationRef.current;
      const payers = overridePayers ?? csvValidation.payersByMemberId;
      stoppedRef.current = false;

      setRunPeriod(selectedPeriod);
      setStep("review");
      setReviewLoading(true);
      setStopping(false);
      setReviewError(null);
      setReviewRows([]);
      setReviewFilter("all");
      setReviewProgress({ done: 0, total: nonErasedMembers.length });

      try {
        const activeRes = await fetchAdminReceipts(
          {
            kind: selectedPeriod.ref.kind,
            key: selectedPeriod.ref.key,
            status: "active",
          },
          controller.signal,
          { redirectOnUnauthorized: false },
        );
        if (gen !== generationRef.current || isUnmounted()) return;
        if (isAborted()) {
          if (isStopped()) {
            setReviewError(
              "Preview check stopped before finishing. Try again to check all members.",
            );
            setReviewLoading(false);
            setStopping(false);
          }
          return;
        }
        const activeMemberIds = new Set(activeRes.receipts.map((r) => r.memberId));

        let done = 0;
        const results = await runWithConcurrency(
          nonErasedMembers,
          PREVIEW_CONCURRENCY,
          async (member): Promise<BulkReviewRow> => {
            let previewResult: PreviewFetchResult;
            try {
              const preview = await fetchMemberReceiptPreview(
                member.id,
                selectedPeriod.ref,
                controller.signal,
                { redirectOnUnauthorized: false },
              );
              previewResult = { ok: true, preview };
            } catch (error: unknown) {
              previewResult = { ok: false, error };
            }
            done += 1;
            if (gen === generationRef.current && !isAborted()) {
              setReviewProgress({ done, total: nonErasedMembers.length });
            }
            return classifyReviewRow(member, payers.get(member.id), activeMemberIds, previewResult);
          },
          controller.signal,
        );
        if (gen !== generationRef.current || isUnmounted()) return;
        if (isAborted()) {
          if (isStopped()) {
            setReviewError(
              "Preview check stopped before finishing. Try again to check all members.",
            );
            setReviewLoading(false);
            setStopping(false);
          }
          return;
        }
        setReviewRows(results);
        setReviewLoading(false);
      } catch (error: unknown) {
        if (gen !== generationRef.current || isUnmounted()) return;
        if (isAborted()) {
          if (isStopped()) {
            setReviewError(
              "Preview check stopped before finishing. Try again to check all members.",
            );
            setReviewLoading(false);
            setStopping(false);
          }
          return;
        }
        setReviewError(describeAdminReceiptError(error));
        setReviewLoading(false);
      }
    },
    [selectedPeriod, csvValidation.payersByMemberId, nonErasedMembers],
  );

  const readyRows = useMemo(() => reviewRows.filter((r) => r.status === "ready"), [reviewRows]);
  const readyTotalSek = useMemo(
    () => readyRows.reduce((sum, r) => sum + r.totalSek, 0),
    [readyRows],
  );
  const alreadyCount = useMemo(
    () => reviewRows.filter((r) => r.status === "already_receipted").length,
    [reviewRows],
  );
  const nothingCount = useMemo(
    () => reviewRows.filter((r) => r.status === "nothing_to_receipt").length,
    [reviewRows],
  );
  const reviewErrorCount = useMemo(
    () => reviewRows.filter((r) => r.status === "error").length,
    [reviewRows],
  );

  const issueOne = async (
    row: BulkReviewRow,
    period: BulkPeriodOption,
    shouldRefreshPreview: boolean,
    key: string,
    signal: AbortSignal,
  ): Promise<{ outcome: BulkRunOutcome; unauthorized: boolean; freshPreview?: BulkReviewRow }> => {
    let preview = row.preview;
    let updatedRow: BulkReviewRow | undefined;

    if (shouldRefreshPreview || !preview) {
      try {
        preview = await fetchMemberReceiptPreview(row.memberId, period.ref, signal, {
          redirectOnUnauthorized: false,
        });
        updatedRow = {
          ...row,
          preview,
          itemsCount: preview.lines.reduce((sum, line) => sum + line.quantity, 0),
          totalSek: preview.totalSek,
        };
      } catch (error: unknown) {
        const unauthorized = isUnauthorizedError(error);
        return {
          unauthorized,
          outcome: {
            memberId: row.memberId,
            memberName: row.memberName,
            idempotencyKey: key,
            totalSek: row.totalSek,
            status: "failed",
            snapshot: null,
            errorMessage: unauthorized ? SESSION_EXPIRED_MESSAGE : describeAdminReceiptError(error),
            errorCode: unauthorized ? "unauthorized" : (getReceiptErrorCode(error) ?? null),
          },
        };
      }
    }

    const replayState = { replayed: false };
    try {
      const body = buildIssueRequestBody(preview, row.payer);
      const snapshot = await issueMemberReceipt(
        row.memberId,
        body,
        key,
        (res) => {
          if (res.headers.get("Idempotent-Replayed") === "true") {
            replayState.replayed = true;
          }
        },
        { redirectOnUnauthorized: false },
      );
      return {
        unauthorized: false,
        ...(updatedRow ? { freshPreview: updatedRow } : {}),
        outcome: {
          memberId: row.memberId,
          memberName: row.memberName,
          idempotencyKey: key,
          totalSek: snapshot.totalSek,
          status: replayState.replayed ? "replayed" : "issued",
          snapshot,
          errorMessage: null,
          errorCode: null,
        },
      };
    } catch (error: unknown) {
      const unauthorized = isUnauthorizedError(error);
      const notActive = isReceiptNotActiveError(error);
      const errorCode = unauthorized
        ? "unauthorized"
        : notActive
          ? "receipt_not_active"
          : (getReceiptErrorCode(error) ?? null);
      const message = unauthorized
        ? SESSION_EXPIRED_MESSAGE
        : notActive
          ? REPLAYED_NOT_ACTIVE_MESSAGE
          : describeAdminReceiptError(error);
      return {
        unauthorized,
        ...(updatedRow ? { freshPreview: updatedRow } : {}),
        outcome: {
          memberId: row.memberId,
          memberName: row.memberName,
          idempotencyKey: key,
          totalSek: preview.totalSek,
          status: "failed",
          snapshot: null,
          errorMessage: message,
          errorCode,
        },
      };
    }
  };

  const runSequentialIssue = async (
    targets: readonly BulkReviewRow[],
    previousOutcomes: readonly BulkRunOutcome[],
    refreshPreviewForIds: ReadonlySet<string>,
  ) => {
    const period = runPeriod ?? selectedPeriod;
    if (issuingRef.current || !period || targets.length === 0) return;

    issuingRef.current = true;
    stoppedRef.current = false;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const isAborted = () => controller.signal.aborted;
    const isStopped = () => stoppedRef.current;
    const isUnmounted = () => unmountedRef.current;
    const gen = ++generationRef.current;

    setRunPeriod(period);
    setConfirmOpen(false);
    setStep("issue");
    setIssuing(true);
    setStopping(false);
    setZipError(null);
    setIssueProgress({ done: 0, total: targets.length });

    try {
      const previousKeys = new Map(
        previousOutcomes.map((outcome) => [outcome.memberId, outcome.idempotencyKey]),
      );
      const keys = new Map(
        targets.map(({ memberId }) => [
          memberId,
          refreshPreviewForIds.has(memberId)
            ? newIdempotencyKey()
            : (previousKeys.get(memberId) ?? newIdempotencyKey()),
        ]),
      );
      const fresh: BulkRunOutcome[] = [];
      const updatedRows = new Map<string, BulkReviewRow>();

      const pushRemaining = (startIdx: number, message: string, code: string) => {
        for (let j = startIdx; j < targets.length; j += 1) {
          const rest = targets[j];
          if (!rest) continue;
          const key = keys.get(rest.memberId);
          if (!key) throw new Error("Missing receipt attempt key");
          fresh.push({
            memberId: rest.memberId,
            memberName: rest.memberName,
            idempotencyKey: key,
            totalSek: rest.totalSek,
            status: "failed",
            snapshot: null,
            errorMessage: message,
            errorCode: code,
          });
        }
      };

      for (let i = 0; i < targets.length; i += 1) {
        if (isUnmounted() || gen !== generationRef.current) return;
        if (isAborted()) {
          if (isStopped()) {
            pushRemaining(i, "Stopped before issuing.", "stopped");
            break;
          }
          return;
        }
        const target = targets[i];
        if (!target) continue;
        const key = keys.get(target.memberId);
        if (!key) throw new Error("Missing receipt attempt key");

        const { outcome, unauthorized, freshPreview } = await issueOne(
          target,
          period,
          refreshPreviewForIds.has(target.memberId),
          key,
          controller.signal,
        );
        if (isUnmounted() || gen !== generationRef.current) return;
        if (isAborted() && !isStopped()) return;

        if (freshPreview) updatedRows.set(freshPreview.memberId, freshPreview);
        fresh.push(outcome);
        setIssueProgress({ done: i + 1, total: targets.length });

        if (unauthorized) {
          pushRemaining(i + 1, SESSION_EXPIRED_MESSAGE, "unauthorized");
          setIssueProgress({ done: targets.length, total: targets.length });
          break;
        }
        if (isStopped()) {
          pushRemaining(i + 1, "Stopped before issuing.", "stopped");
          break;
        }
      }

      if (updatedRows.size > 0) {
        setReviewRows((prev) => prev.map((r) => updatedRows.get(r.memberId) ?? r));
      }

      const byMember = new Map(fresh.map((o) => [o.memberId, o]));
      const merged =
        previousOutcomes.length === 0
          ? fresh
          : previousOutcomes.map((o) => byMember.get(o.memberId) ?? o);

      const failed = merged.filter((o) => o.status === "failed").length;
      const ok = merged.length - failed;
      setOutcomes(merged);
      setResultFilter("all");
      setStep("results");

      toast.show(
        isStopped()
          ? `Stopped. ${plural(ok, "receipt", "receipts")} ready, ${String(failed)} remaining.`
          : failed > 0
            ? `${plural(ok, "receipt", "receipts")} ready, ${String(failed)} failed.`
            : `${plural(ok, "receipt", "receipts")} ready for download.`,
        failed > 0 ? "danger" : "success",
      );
    } finally {
      issuingRef.current = false;
      stoppedRef.current = false;
      if (gen === generationRef.current && !isUnmounted()) {
        setIssuing(false);
        setStopping(false);
      }
    }
  };

  const retryFailed = () => {
    const retryableOutcomes = outcomes.filter(isRetryableOutcome);
    const failedIds = new Set(retryableOutcomes.map((o) => o.memberId));
    // Re-preview ONLY rows whose previous failure was preview_stale.
    // Network drops, 5xx, in-progress, retry, and unknown errors keep the original
    // previewHash so the POST hits the server's idempotent replay.
    const refreshIds = new Set(
      retryableOutcomes.filter((o) => o.errorCode === "preview_stale").map((o) => o.memberId),
    );
    const targets = readyRows.filter((r) => failedIds.has(r.memberId));
    void runSequentialIssue(targets, outcomes, refreshIds);
  };

  const activeSnapshots = useMemo(
    () =>
      outcomes.flatMap((o) => (o.snapshot !== null && o.status !== "failed" ? [o.snapshot] : [])),
    [outcomes],
  );

  const issuedCount = useMemo(
    () => outcomes.filter((o) => o.status === "issued").length,
    [outcomes],
  );
  const replayedCount = useMemo(
    () => outcomes.filter((o) => o.status === "replayed").length,
    [outcomes],
  );
  const failedCount = useMemo(
    () => outcomes.filter((o) => o.status === "failed").length,
    [outcomes],
  );
  const retryableFailedCount = useMemo(
    () => outcomes.filter(isRetryableOutcome).length,
    [outcomes],
  );
  const sessionExpired = useMemo(
    () => outcomes.some((o) => o.status === "failed" && o.errorCode === "unauthorized"),
    [outcomes],
  );
  const visibleReviewRows = useMemo(
    () =>
      reviewFilter === "all" ? reviewRows : reviewRows.filter((r) => r.status === reviewFilter),
    [reviewRows, reviewFilter],
  );
  const visibleOutcomes = useMemo(
    () => (resultFilter === "all" ? outcomes : outcomes.filter((o) => o.status === resultFilter)),
    [outcomes, resultFilter],
  );

  const handleStop = () => {
    stoppedRef.current = true;
    setStopping(true);
    abortRef.current?.abort();
  };

  const handleDownloadZip = async () => {
    const period = runPeriod ?? selectedPeriod;
    if (!period || activeSnapshots.length === 0 || zippingRef.current) return;
    zippingRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const isAborted = () => controller.signal.aborted;
    const gen = ++generationRef.current;

    setZipping(true);
    setZipError(null);
    setZipProgress({ done: 0, total: activeSnapshots.length });

    try {
      const files: { name: string; bytes: Uint8Array }[] = [];
      for (let i = 0; i < activeSnapshots.length; i += 1) {
        if (isAborted() || gen !== generationRef.current) return;
        const snapshot = activeSnapshots[i];
        if (!snapshot) continue;
        const bytes = await drawReceiptPdf(snapshot);
        if (isAborted() || gen !== generationRef.current) return;
        files.push({ name: receiptFilename(snapshot), bytes });
        setZipProgress({ done: i + 1, total: activeSnapshots.length });
      }
      const zipBytes = await zipPdfs(files);
      if (isAborted() || gen !== generationRef.current) return;
      const blob = new Blob([zipBytes as BlobPart], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = bulkZipFilename(period.slugSource);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 30_000);
      toast.show("ZIP downloaded.", "success");
    } catch (error: unknown) {
      if (isAborted() || gen !== generationRef.current) return;
      const message =
        error instanceof Error && error.message
          ? `Couldn't create the ZIP file: ${error.message}`
          : "Couldn't create the ZIP file. Try again.";
      setZipError(message);
      toast.show("Couldn't create the ZIP file.", "danger");
    } finally {
      zippingRef.current = false;
      if (gen === generationRef.current && !unmountedRef.current) {
        setZipping(false);
      }
    }
  };

  const resetAll = () => {
    generationRef.current += 1;
    csvReadGenRef.current += 1;
    stoppedRef.current = false;
    zippingRef.current = false;
    issuingRef.current = false;
    abortRef.current?.abort();
    abortRef.current = null;
    setStep("period");
    setSelectedKey("");
    setRunPeriod(null);
    setCsvText("");
    setCsvFileName(null);
    setCsvReadError(null);
    setReviewRows([]);
    setReviewFilter("all");
    setReviewError(null);
    setOutcomes([]);
    setResultFilter("all");
    setZipError(null);
    setZipping(false);
    setIssuing(false);
    setStopping(false);
    setConfirmOpen(false);
  };

  const header = (
    <header className="bcq-bulk-head">
      <h1 id="bulk-receipts-title" className="bcq-page__title">
        Bulk Receipts
      </h1>
      <p className="bcq-bulk-head__subtitle">
        Issue receipts for a period and download them together as a ZIP.
      </p>
    </header>
  );

  if (!flagsLoaded) return <Skeleton label="Loading bulk receipts" />;
  if (!moneyOn || !receiptsOn) {
    return <EmptyState title="Bulk Receipts">Receipts are not switched on yet.</EmptyState>;
  }

  if (!wide) {
    return (
      <section
        className="bcq-page bcq-bulk-page bcq-bulk-page--narrow"
        aria-labelledby="bulk-receipts-title"
      >
        {header}
        <EmptyState
          title="Open on a Computer"
          icon={<MonitorIcon />}
          action={
            <CopyButton
              value={`${window.location.origin}/admin/money/receipts/bulk`}
              label="Copy Link"
              ariaLabel="Copy Link to Bulk Receipts"
            />
          }
        >
          Bulk receipts work with CSV files and ZIP downloads, so they need a bigger screen. Open
          this page on a laptop or tablet.
        </EmptyState>
      </section>
    );
  }

  return (
    <section className="bcq-page bcq-bulk-page" aria-labelledby="bulk-receipts-title">
      {header}
      <StepIndicator step={step} />

      <div className="bcq-bulk-panel">
        {loadingInit ? (
          <div className="bcq-card bcq-bulk-rcpt-card">
            <Skeleton label="Loading periods and members" />
          </div>
        ) : initError ? (
          <div className="bcq-card bcq-bulk-rcpt-card">
            <div className="bcq-bulk-problem" role="alert">
              <span className="bcq-bulk-problem__icon">
                <AlertIcon />
              </span>
              <div className="bcq-bulk-problem__body">
                <p className="bcq-bulk-problem__title">Couldn&apos;t load periods or members</p>
                <p className="bcq-bulk-problem__hint">{initError}</p>
                <Button variant="tonal" onClick={retryInitialData}>
                  Try Again
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {!loadingInit && !initError && step === "period" ? (
          <div className="bcq-card bcq-bulk-rcpt-card">
            <h2 className="bcq-bulk-card__title">Choose Period</h2>
            <PeriodKindTabs value={kind} onChange={handleKindChange} />
            <div className="bcq-bulk-rcpt-field">
              <label className="bcq-bulk-rcpt-label" htmlFor="bulk-receipt-period">
                Period
              </label>
              <select
                id="bulk-receipt-period"
                className="bcq-bulk-rcpt-select"
                value={selectedPeriod?.ref.key ?? ""}
                onChange={(event) => {
                  setSelectedKey(event.target.value);
                }}
                disabled={periodOptions.length === 0}
              >
                {periodOptions.length === 0 ? (
                  <option value="">No periods available</option>
                ) : (
                  periodOptions.map((option) => (
                    <option key={option.ref.key} value={option.ref.key}>
                      {option.label}
                    </option>
                  ))
                )}
              </select>
              <p className="bcq-bulk-rcpt-hint">
                Every non-erased member is checked for paid items in this period.
              </p>
            </div>
            <div className="bcq-bulk-rcpt-actions">
              <span />
              <Button
                variant="primary"
                disabled={!selectedPeriod}
                onClick={() => {
                  setStep("csv");
                }}
              >
                Continue
              </Button>
            </div>
          </div>
        ) : null}

        {!loadingInit && !initError && step === "csv" ? (
          <div className="bcq-card bcq-bulk-rcpt-card">
            <h2 className="bcq-bulk-card__title">Payer Details (Optional)</h2>
            <p className="bcq-bulk-rcpt-hint">
              Upload or paste a CSV with columns <code>email</code>, <code>address</code>, and{" "}
              <code>personnummer</code>. You can leave address or personnummer blank, or skip this
              step to issue with names only.
            </p>

            <div className="bcq-bulk-rcpt-upload-row">
              <label className="bcq-btn bcq-btn--tonal bcq-bulk-picker">
                <input
                  type="file"
                  accept=".csv,text/csv"
                  className="bcq-visually-hidden"
                  onChange={handleFileChange}
                />
                <UploadIcon />
                <span>Upload CSV</span>
              </label>
              {csvFileName ? <span className="bcq-bulk-rcpt-hint">{csvFileName}</span> : null}
              {csvText.trim() !== "" ? (
                <Button
                  variant="tonal"
                  onClick={() => {
                    csvReadGenRef.current += 1;
                    setCsvText("");
                    setCsvFileName(null);
                    setCsvReadError(null);
                  }}
                >
                  Clear
                </Button>
              ) : null}
            </div>

            <div className="bcq-bulk-paste">
              <label className="bcq-bulk-rcpt-label" htmlFor="bulk-receipt-csv">
                Paste CSV
              </label>
              <textarea
                id="bulk-receipt-csv"
                className="bcq-bulk-rcpt-textarea"
                spellCheck={false}
                autoComplete="off"
                value={csvText}
                placeholder={
                  'email,address,personnummer\nanna@example.com,"Storgatan 1, Stockholm",19811218-9876'
                }
                onChange={(event) => {
                  csvReadGenRef.current += 1;
                  setCsvText(event.target.value);
                  setCsvFileName(null);
                  setCsvReadError(null);
                }}
              />
            </div>

            {hasCsvError ? (
              <div className="bcq-bulk-problem" role="alert">
                <span className="bcq-bulk-problem__icon">
                  <AlertIcon />
                </span>
                <div className="bcq-bulk-problem__body">
                  <p className="bcq-bulk-problem__title">Fix these issues in your CSV</p>
                  <ul className="bcq-bulk-problem__list">
                    {csvReadError ? <li>{csvReadError}</li> : null}
                    {csvValidation.fileErrors.map((msg) => (
                      <li key={msg}>{msg}</li>
                    ))}
                    {csvValidation.rowErrors.slice(0, 25).map((err, i) => (
                      <li key={`${String(err.line)}-${String(i)}`}>
                        Line {String(err.line)}: {err.message}
                      </li>
                    ))}
                  </ul>
                  {csvValidation.rowErrors.length > 25 ? (
                    <p className="bcq-bulk-problem__hint">
                      And {String(csvValidation.rowErrors.length - 25)} more row errors.
                    </p>
                  ) : null}
                </div>
              </div>
            ) : csvValidation.hasInput ? (
              <p className="bcq-bulk-rcpt-summary-line">
                {plural(csvValidation.payersByMemberId.size, "member", "members")} matched from CSV.
              </p>
            ) : null}

            <div className="bcq-bulk-rcpt-actions">
              <Button
                variant="tonal"
                onClick={() => {
                  setStep("period");
                }}
              >
                Back
              </Button>
              <div className="bcq-bulk-rcpt-actions__group">
                <Button
                  variant="tonal"
                  onClick={() => {
                    void startReview(new Map());
                  }}
                >
                  Skip
                </Button>
                <Button
                  variant="primary"
                  disabled={hasCsvError}
                  onClick={() => {
                    void startReview();
                  }}
                >
                  Continue to Review
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {step === "review" ? (
          <div className="bcq-card bcq-bulk-review">
            <div className="bcq-bulk-progress__head">
              <div>
                <h2 className="bcq-bulk-card__title">
                  Review {selectedPeriod ? `— ${selectedPeriod.label}` : ""}
                </h2>
                {reviewLoading ? (
                  <p className="bcq-bulk-progress__note" aria-live="polite">
                    {stopping
                      ? `Stopping… ${String(reviewProgress.done)} of ${String(reviewProgress.total)} checked`
                      : `Checking ${String(reviewProgress.done)} of ${String(reviewProgress.total)} members…`}
                  </p>
                ) : !reviewError ? (
                  <p className="bcq-bulk-rcpt-summary-line">
                    {String(readyRows.length)} ready · {formatKr(readyTotalSek)} total ·{" "}
                    {String(alreadyCount)} already receipted · {String(nothingCount)} nothing to
                    receipt · {plural(reviewErrorCount, "error", "errors")}
                  </p>
                ) : null}
              </div>
              {reviewLoading ? (
                <Button variant="tonal" disabled={stopping} onClick={handleStop}>
                  <StopIcon />
                  Stop
                </Button>
              ) : null}
            </div>

            {reviewLoading ? (
              <div
                className="bcq-bulk-bar"
                role="progressbar"
                aria-label="Members checked"
                aria-valuemin={0}
                aria-valuemax={Math.max(1, reviewProgress.total)}
                aria-valuenow={reviewProgress.done}
                aria-valuetext={`${String(reviewProgress.done)} of ${String(reviewProgress.total)}`}
              >
                <span
                  className="bcq-bulk-bar__fill"
                  style={{
                    width: `${String(
                      reviewProgress.total === 0
                        ? 0
                        : Math.round((reviewProgress.done / reviewProgress.total) * 100),
                    )}%`,
                  }}
                />
              </div>
            ) : reviewError ? (
              <div className="bcq-bulk-problem" role="alert">
                <span className="bcq-bulk-problem__icon">
                  <AlertIcon />
                </span>
                <div className="bcq-bulk-problem__body">
                  <p className="bcq-bulk-problem__title">Couldn&apos;t load receipt previews</p>
                  <p className="bcq-bulk-problem__hint">{reviewError}</p>
                  <Button
                    variant="tonal"
                    onClick={() => {
                      void startReview();
                    }}
                  >
                    Try Again
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <SummaryTiles
                  label="Review summary"
                  tiles={[
                    {
                      label: "Ready",
                      value: String(readyRows.length),
                      ...(readyRows.length > 0 ? { tone: "success" as const } : {}),
                    },
                    { label: "Total", value: formatKr(readyTotalSek) },
                    { label: "Already Receipted", value: String(alreadyCount) },
                    { label: "Nothing to Receipt", value: String(nothingCount) },
                    {
                      label: "Errors",
                      value: String(reviewErrorCount),
                      ...(reviewErrorCount > 0 ? { tone: "danger" as const } : {}),
                    },
                  ]}
                />

                <FilterPills
                  name="bulk-receipt-review-filter"
                  value={reviewFilter}
                  onChange={setReviewFilter}
                  options={[
                    { value: "all", label: "All", count: reviewRows.length },
                    { value: "ready", label: "Ready", count: readyRows.length },
                    {
                      value: "already_receipted",
                      label: "Already Receipted",
                      count: alreadyCount,
                    },
                    {
                      value: "nothing_to_receipt",
                      label: "Nothing to Receipt",
                      count: nothingCount,
                    },
                    { value: "error", label: "Errors", count: reviewErrorCount },
                  ]}
                />

                <div className="bcq-bulk-table-wrap">
                  <table className="bcq-bulk-table bcq-bulk-rcpt-table">
                    <thead>
                      <tr>
                        <th scope="col">Member</th>
                        <th scope="col">Items</th>
                        <th scope="col">Total</th>
                        <th scope="col">Payer Details</th>
                        <th scope="col">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleReviewRows.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="bcq-bulk-table__empty">
                            {reviewRows.length === 0
                              ? "No members found"
                              : "No members match this filter"}
                          </td>
                        </tr>
                      ) : (
                        visibleReviewRows.map((row) => {
                          const pill = REVIEW_PILL[row.status];
                          return (
                            <tr key={row.memberId}>
                              <td>
                                <span className="bcq-bulk-table__name">{row.memberName}</span>
                                {row.email ? (
                                  <span className="bcq-bulk-table__sub">{row.email}</span>
                                ) : null}
                                {row.errorMessage ? (
                                  <span className="bcq-bulk-rcpt-err-text">{row.errorMessage}</span>
                                ) : null}
                              </td>
                              <td>{row.status === "ready" ? String(row.itemsCount) : "—"}</td>
                              <td>{row.status === "ready" ? formatKr(row.totalSek) : "—"}</td>
                              <td>{row.payerSource === "csv" ? "From CSV" : "Name only"}</td>
                              <td>
                                <StatusChip tone={pill.tone}>{pill.label}</StatusChip>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            <div className="bcq-bulk-actionbar" role="region" aria-label="Review actions">
              <p className="bcq-bulk-actionbar__status bcq-bulk-actionbar__status--muted">
                {reviewLoading
                  ? "Checking members…"
                  : readyRows.length === 0
                    ? "Nothing ready to issue."
                    : `${plural(readyRows.length, "receipt", "receipts")} · ${formatKr(readyTotalSek)}`}
              </p>
              <div className="bcq-bulk-actionbar__buttons">
                <Button
                  variant="tonal"
                  disabled={reviewLoading}
                  onClick={() => {
                    setStep("csv");
                  }}
                >
                  Back
                </Button>
                <Button
                  variant="primary"
                  disabled={reviewLoading || readyRows.length === 0 || hasCsvError}
                  onClick={() => {
                    setConfirmOpen(true);
                  }}
                >
                  {readyRows.length === 1
                    ? "Issue 1 Receipt"
                    : `Issue ${String(readyRows.length)} Receipts`}
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {step === "issue" ? (
          <div className="bcq-card bcq-bulk-progress">
            <div className="bcq-bulk-progress__head">
              <h2 className="bcq-bulk-card__title" aria-live="polite">
                {stopping
                  ? `Stopping after the current receipt… ${String(issueProgress.done)} of ${String(issueProgress.total)} done`
                  : `Issuing ${String(Math.min(issueProgress.done + 1, Math.max(1, issueProgress.total)))} of ${String(issueProgress.total)}…`}
              </h2>
              <Button variant="tonal" disabled={stopping} onClick={handleStop}>
                <StopIcon />
                Stop
              </Button>
            </div>
            <div
              className="bcq-bulk-bar"
              role="progressbar"
              aria-label="Receipts issued"
              aria-valuemin={0}
              aria-valuemax={Math.max(1, issueProgress.total)}
              aria-valuenow={issueProgress.done}
              aria-valuetext={`${String(issueProgress.done)} of ${String(issueProgress.total)}`}
            >
              <span
                className="bcq-bulk-bar__fill"
                style={{
                  width: `${String(
                    issueProgress.total === 0
                      ? 0
                      : Math.round((issueProgress.done / issueProgress.total) * 100),
                  )}%`,
                }}
              />
            </div>
            <p className="bcq-bulk-progress__note">
              Keep this tab open until issuing finishes. Running the same period again won&apos;t
              create duplicate receipts.
            </p>
          </div>
        ) : null}

        {step === "results" ? (
          <div className="bcq-bulk-results">
            <div className="bcq-card bcq-bulk-result-head">
              <span
                className={cx("bcq-bulk-result-head__icon", failedCount > 0 ? "is-warn" : "is-ok")}
                aria-hidden="true"
              >
                {sessionExpired ? <LockIcon /> : failedCount > 0 ? <AlertIcon /> : <CheckIcon />}
              </span>
              <div className="bcq-bulk-result-head__text">
                <h2 className="bcq-bulk-result-head__title">
                  {bulkResultHeadline(issuedCount, replayedCount, failedCount)}
                </h2>
                <p className="bcq-bulk-result-head__body">
                  {sessionExpired
                    ? SESSION_EXPIRED_MESSAGE
                    : `${String(issuedCount)} issued · ${String(replayedCount)} already issued · ${String(failedCount)} failed.`}
                </p>
              </div>
            </div>

            <SummaryTiles
              label="Run summary"
              tiles={[
                {
                  label: "Issued",
                  value: String(issuedCount),
                  ...(issuedCount > 0 ? { tone: "success" as const } : {}),
                },
                { label: "Already Issued", value: String(replayedCount) },
                {
                  label: "Failed",
                  value: String(failedCount),
                  ...(failedCount > 0 ? { tone: "danger" as const } : {}),
                },
              ]}
            />

            <div className="bcq-card bcq-bulk-review">
              <FilterPills
                name="bulk-receipt-result-filter"
                value={resultFilter}
                onChange={setResultFilter}
                options={[
                  { value: "all", label: "All", count: outcomes.length },
                  { value: "issued", label: "Issued", count: issuedCount },
                  { value: "replayed", label: "Already Issued", count: replayedCount },
                  { value: "failed", label: "Failed", count: failedCount },
                ]}
              />

              <div className="bcq-bulk-table-wrap">
                <table className="bcq-bulk-table bcq-bulk-rcpt-results-table">
                  <thead>
                    <tr>
                      <th scope="col">Member</th>
                      <th scope="col">Receipt</th>
                      <th scope="col">Total</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleOutcomes.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="bcq-bulk-table__empty">
                          No rows match this filter
                        </td>
                      </tr>
                    ) : (
                      visibleOutcomes.map((outcome) => {
                        const pill = RUN_PILL[outcome.status];
                        return (
                          <tr key={outcome.memberId}>
                            <td>
                              <span className="bcq-bulk-table__name">{outcome.memberName}</span>
                              {outcome.errorMessage ? (
                                <span className="bcq-bulk-rcpt-err-text">
                                  {outcome.errorMessage}
                                </span>
                              ) : null}
                            </td>
                            <td>
                              {outcome.snapshot ? (
                                <span className="bcq-bulk-rcpt-mono">
                                  {outcome.snapshot.number}
                                </span>
                              ) : (
                                "—"
                              )}
                            </td>
                            <td>{formatKr(outcome.totalSek)}</td>
                            <td>
                              <StatusChip tone={pill.tone}>{pill.label}</StatusChip>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {zipError ? (
                <div className="bcq-bulk-problem" role="alert">
                  <span className="bcq-bulk-problem__icon" aria-hidden="true">
                    <AlertIcon />
                  </span>
                  <div className="bcq-bulk-problem__body">
                    <p className="bcq-bulk-problem__title">Couldn&apos;t create the ZIP file</p>
                    <p className="bcq-bulk-problem__hint">{zipError}</p>
                  </div>
                </div>
              ) : null}

              <div className="bcq-bulk-actionbar" role="region" aria-label="Next steps">
                <p className="bcq-bulk-rcpt-zip-status" aria-live="polite">
                  {zipping
                    ? `Preparing PDF ${String(zipProgress.done)} of ${String(zipProgress.total)}…`
                    : activeSnapshots.length === 0
                      ? "No active receipts to download."
                      : `${plural(activeSnapshots.length, "PDF", "PDFs")} ready for ZIP.`}
                </p>
                <div className="bcq-bulk-actionbar__buttons">
                  <Button variant="tonal" disabled={zipping} onClick={resetAll}>
                    Start Over
                  </Button>
                  {!sessionExpired && retryableFailedCount > 0 ? (
                    <Button variant="tonal" disabled={zipping} onClick={retryFailed}>
                      Retry Failed
                    </Button>
                  ) : null}
                  {sessionExpired ? (
                    <>
                      <Button
                        variant="tonal"
                        disabled={zipping || activeSnapshots.length === 0}
                        onClick={() => {
                          void handleDownloadZip();
                        }}
                      >
                        <DownloadIcon />
                        <span>{zipping ? "Preparing ZIP…" : "Download ZIP"}</span>
                      </Button>
                      <Button
                        variant="primary"
                        onClick={() => {
                          window.location.assign(
                            `${SIGN_IN_PATH}?return_to=${encodeURIComponent("/admin/money/receipts/bulk")}`,
                          );
                        }}
                      >
                        Sign In
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      disabled={zipping || activeSnapshots.length === 0}
                      onClick={() => {
                        void handleDownloadZip();
                      }}
                    >
                      <DownloadIcon />
                      <span>{zipping ? "Preparing ZIP…" : "Download ZIP"}</span>
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        open={confirmOpen}
        title={
          readyRows.length === 1
            ? "Issue 1 Receipt?"
            : `Issue ${String(readyRows.length)} Receipts?`
        }
        description={`${formatKr(readyTotalSek)} in total for ${(runPeriod ?? selectedPeriod)?.label ?? "this period"}. Running the same period again won't issue duplicates.`}
        confirmLabel={readyRows.length === 1 ? "Issue Receipt" : "Issue Receipts"}
        onConfirm={() => {
          void runSequentialIssue(readyRows, [], new Set());
        }}
        onCancel={() => {
          setConfirmOpen(false);
        }}
      />
    </section>
  );
}
