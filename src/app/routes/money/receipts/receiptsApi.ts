import { ApiError, apiFetch } from "../../../api/client";
import type {
  ReceiptListItem,
  ReceiptPeriodOption,
  ReceiptPeriodRef,
  ReceiptPreview,
  ReceiptSnapshot,
} from "../../../../domain/receipts/types";

export interface ReceiptPayerBody {
  readonly name: string;
  readonly address: string | null;
  readonly personnummer: string | null;
}

export interface IssueReceiptBody {
  readonly kind: ReceiptPeriodRef["kind"];
  readonly key: string;
  readonly previewHash: string;
  readonly payer: ReceiptPayerBody;
  readonly lineDescriptions: readonly string[];
}

export interface ReissueReceiptBody {
  readonly payer: ReceiptPayerBody;
  readonly lineDescriptions: readonly string[];
}

export function fetchMyReceipts(signal?: AbortSignal): Promise<ReceiptListItem[]> {
  return apiFetch<{ receipts: ReceiptListItem[] }>("/me/receipts", signal ? { signal } : {}).then(
    (res) => res.receipts,
  );
}

export function fetchMyReceiptPeriods(signal?: AbortSignal): Promise<ReceiptPeriodOption[]> {
  return apiFetch<{ periods: ReceiptPeriodOption[] }>(
    "/me/receipts/periods",
    signal ? { signal } : {},
  ).then((res) => res.periods);
}

export function fetchMyReceiptPreview(
  ref: ReceiptPeriodRef,
  signal?: AbortSignal,
): Promise<ReceiptPreview> {
  const params = new URLSearchParams({ kind: ref.kind, key: ref.key });
  return apiFetch<ReceiptPreview>(
    `/me/receipts/preview?${params.toString()}`,
    signal ? { signal } : {},
  );
}

export function fetchMyReceipt(id: string, signal?: AbortSignal): Promise<ReceiptSnapshot> {
  return apiFetch<ReceiptSnapshot>(
    `/me/receipts/${encodeURIComponent(id)}`,
    signal ? { signal } : {},
  );
}

export function issueMyReceipt(
  body: IssueReceiptBody,
  idempotencyKey: string,
): Promise<ReceiptSnapshot> {
  return apiFetch<ReceiptSnapshot>("/me/receipts", {
    method: "POST",
    body,
    idempotencyKey,
  });
}

export function reissueMyReceipt(
  id: string,
  body: ReissueReceiptBody,
  idempotencyKey: string,
): Promise<ReceiptSnapshot> {
  return apiFetch<ReceiptSnapshot>(`/me/receipts/${encodeURIComponent(id)}/reissue`, {
    method: "POST",
    body,
    idempotencyKey,
  });
}

/**
 * Count of ready items for the `/money` Receipts badge without 3× double-counting across
 * `term`, `club_year` and `calendar_year`. Sums `calendar_year` (every paid charge lands in
 * one calendar year), falling back to the largest kind sum if `calendar_year` is empty.
 */
export function receiptReadyCount(periods: readonly ReceiptPeriodOption[]): number {
  let calSum = 0;
  const byKind = new Map<string, number>();
  for (const period of periods) {
    byKind.set(period.ref.kind, (byKind.get(period.ref.kind) ?? 0) + period.availableCount);
    if (period.ref.kind === "calendar_year") calSum += period.availableCount;
  }
  let maxKindSum = 0;
  for (const sum of byKind.values()) {
    if (sum > maxKindSum) maxKindSum = sum;
  }
  return Math.max(calSum, maxKindSum);
}

export function apiErrorCode(error: unknown): string | null {
  if (!(error instanceof ApiError) || typeof error.body !== "object" || error.body === null) {
    return null;
  }
  const code = (error.body as { error?: unknown }).error;
  return typeof code === "string" ? code : null;
}

export function apiErrorMessage(error: unknown): string | null {
  if (!(error instanceof ApiError) || typeof error.body !== "object" || error.body === null) {
    return null;
  }
  const message = (error.body as { message?: unknown }).message;
  return typeof message === "string" && message.trim() !== "" ? message : null;
}

export function isReceiptNotActiveError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 410;
}

/** Rotate `Idempotency-Key` after final 4xx refusals, but keep it on 409 in-progress and 5xx/network retries. */
export function isFinalRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status < 400 || error.status >= 500) return false;
  return apiErrorCode(error) !== "idempotency_key_in_progress";
}

export const RECEIPT_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  preview_stale: "Your payments changed. We've refreshed the receipt.",
  over_cash: "Your active receipts already cover everything you've paid in cash.",
  nothing_to_receipt: "Nothing is ready to receipt for this period right now.",
  receipt_details_missing:
    "The club's receipt details aren't set up yet. Ask an admin to finish them in Settings.",
  unprintable_text: "Some text has characters that can't be printed on a receipt.",
  invalid_payer: "Check the payer name and address (up to 3 lines).",
  personnummer_invalid: "Check the personnummer.",
  invalid_lines: "Each item description must be between 1 and 120 characters.",
  not_active: "This receipt is no longer active.",
  retry: "Something changed while saving. Try again.",
  receipt_sequence_exhausted: "No receipt numbers are left for this year. Ask an admin for help.",
  idempotency_key_in_progress: "Still saving your first attempt. Try again in a moment.",
  receipt_not_active: "This receipt is no longer valid.",
};

export function describeReceiptError(error: unknown, fallback?: string): string {
  const code = apiErrorCode(error);
  if (code === "unprintable_text") {
    return (
      apiErrorMessage(error) ??
      RECEIPT_ERROR_MESSAGES.unprintable_text ??
      "Some text has characters that can't be printed on a receipt."
    );
  }
  if (code !== null && RECEIPT_ERROR_MESSAGES[code]) {
    return RECEIPT_ERROR_MESSAGES[code];
  }
  if (isReceiptNotActiveError(error)) {
    return RECEIPT_ERROR_MESSAGES.receipt_not_active ?? "This receipt is no longer valid.";
  }
  if (error instanceof ApiError && error.status === 403) {
    return "Your account can't access receipts right now.";
  }
  return fallback ?? "Couldn't complete the request. Check your connection and try again.";
}
