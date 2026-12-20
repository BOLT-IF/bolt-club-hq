import { ApiError, apiFetch } from "../../../../api/client";
import { normalizePersonnummer, receiptIssueDate } from "../../../../../domain/receipts";
import type {
  AdminReceiptView,
  ReceiptListItem,
  ReceiptPeriodKind,
  ReceiptPeriodOption,
  ReceiptPeriodRef,
  ReceiptPreview,
  ReceiptSnapshot,
} from "../../../../../domain/receipts/types";

export type AdminReceiptFilter = "all" | "active" | "needs_review" | "replaced" | "voided";

export interface AdminReceiptsQuery {
  readonly status?: AdminReceiptFilter;
  readonly q?: string;
  readonly kind?: ReceiptPeriodKind;
  readonly key?: string;
}

export interface AdminReceiptsResponse {
  readonly receipts: ReceiptListItem[];
  readonly needsReviewCount: number;
}

export interface IssueReceiptRequestBody {
  readonly kind: ReceiptPeriodKind;
  readonly key: string;
  readonly previewHash: string;
  readonly payer: {
    readonly name: string;
    readonly address: string | null;
    readonly personnummer: string | null;
  };
  readonly lineDescriptions: readonly string[];
}

export interface ReissueReceiptRequestBody {
  readonly payer: {
    readonly name: string;
    readonly address: string | null;
    readonly personnummer: string | null;
  };
  readonly lineDescriptions: readonly string[];
}

function signalOpt(signal?: AbortSignal, redirectOnUnauthorized?: boolean) {
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(redirectOnUnauthorized === undefined ? {} : { redirectOnUnauthorized }),
  };
}

export function fetchAdminReceipts(
  params?: AdminReceiptsQuery,
  signal?: AbortSignal,
  options?: { readonly redirectOnUnauthorized?: boolean },
): Promise<AdminReceiptsResponse> {
  const search = new URLSearchParams();
  if (params?.status) search.set("status", params.status);
  const q = params?.q?.trim();
  if (q) search.set("q", q);
  if (params?.kind) search.set("kind", params.kind);
  if (params?.key) search.set("key", params.key);
  const qs = search.toString();
  return apiFetch<AdminReceiptsResponse>(
    `/admin/receipts${qs ? `?${qs}` : ""}`,
    signalOpt(signal, options?.redirectOnUnauthorized),
  );
}

export function fetchAdminReceipt(id: string, signal?: AbortSignal): Promise<AdminReceiptView> {
  return apiFetch<AdminReceiptView>(`/admin/receipts/${encodeURIComponent(id)}`, signalOpt(signal));
}

export function fetchMemberReceiptPeriods(
  memberId: string,
  signal?: AbortSignal,
): Promise<{ periods: ReceiptPeriodOption[] }> {
  return apiFetch<{ periods: ReceiptPeriodOption[] }>(
    `/admin/members/${encodeURIComponent(memberId)}/receipts/periods`,
    signalOpt(signal),
  );
}

export function fetchMemberReceiptPreview(
  memberId: string,
  ref: ReceiptPeriodRef,
  signal?: AbortSignal,
  options?: { readonly redirectOnUnauthorized?: boolean },
): Promise<ReceiptPreview> {
  const search = new URLSearchParams({ kind: ref.kind, key: ref.key });
  return apiFetch<ReceiptPreview>(
    `/admin/members/${encodeURIComponent(memberId)}/receipts/preview?${search.toString()}`,
    signalOpt(signal, options?.redirectOnUnauthorized),
  );
}

export function issueMemberReceipt(
  memberId: string,
  body: IssueReceiptRequestBody,
  idempotencyKey: string,
  onResponse?: (res: Response) => void,
  options?: { readonly redirectOnUnauthorized?: boolean },
): Promise<ReceiptSnapshot> {
  return apiFetch<ReceiptSnapshot>(`/admin/members/${encodeURIComponent(memberId)}/receipts`, {
    method: "POST",
    body,
    idempotencyKey,
    ...(onResponse === undefined ? {} : { onResponse }),
    ...(options?.redirectOnUnauthorized === undefined
      ? {}
      : { redirectOnUnauthorized: options.redirectOnUnauthorized }),
  });
}

export function reissueAdminReceipt(
  id: string,
  body: ReissueReceiptRequestBody,
  idempotencyKey: string,
): Promise<ReceiptSnapshot> {
  return apiFetch<ReceiptSnapshot>(`/admin/receipts/${encodeURIComponent(id)}/reissue`, {
    method: "POST",
    body,
    idempotencyKey,
  });
}

export function voidAdminReceipt(
  id: string,
  reason: string,
  idempotencyKey: string,
): Promise<{ status: "voided" }> {
  return apiFetch<{ status: "voided" }>(`/admin/receipts/${encodeURIComponent(id)}/void`, {
    method: "POST",
    body: { reason },
    idempotencyKey,
  });
}

export function keepAdminReceipt(
  id: string,
  stateHash: string,
  idempotencyKey: string,
): Promise<{ needsReview: false }> {
  return apiFetch<{ needsReview: false }>(`/admin/receipts/${encodeURIComponent(id)}/keep`, {
    method: "POST",
    body: { stateHash },
    idempotencyKey,
  });
}

export function getReceiptErrorCode(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = (error.body as { error?: unknown } | null)?.error;
  return typeof code === "string" ? code : undefined;
}

export function isReceiptNotActiveError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 410 &&
    getReceiptErrorCode(error) === "receipt_not_active"
  );
}

/** True for 410 receipt_not_active and 409 not_active responses. */
export function isNotActiveStatus(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 410 || getReceiptErrorCode(error) === "not_active")
  );
}

/** True for 4xx refusals that should rotate the Idempotency-Key before retrying. */
export function isFinalRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status < 400 || error.status >= 500) return false;
  return getReceiptErrorCode(error) !== "idempotency_key_in_progress";
}

const ERROR_MESSAGES: Record<string, string> = {
  preview_stale: "This member's payments changed. We've refreshed the receipt.",
  over_cash: "Receipts can't exceed the cash paid for this member. Void a receipt first.",
  review_state_changed: "This receipt's payments changed again. Review it before keeping.",
  nothing_to_receipt: "There are no paid items left to put on a receipt.",
  receipt_details_missing:
    "Receipt details aren't set up yet. Update them in Settings under Receipt Details.",
  invalid_payer: "Check the payer name and address (address max 3 lines, 160 characters).",
  personnummer_invalid: "Check the personnummer.",
  invalid_lines: "Check the item descriptions (1–120 characters each).",
  invalid_reason: "Enter a reason (1–500 characters).",
  not_active: "This receipt is no longer active.",
  receipt_not_active: "This receipt is no longer valid.",
  retry: "Another update happened at the same time. Try again.",
  receipt_sequence_exhausted: "No receipt numbers left for this year.",
  member_not_found: "That member could not be found.",
  receipt_not_found: "That receipt could not be found.",
  idempotency_key_in_progress: "Still saving the first attempt. Try again in a moment.",
  idempotency_key_payload_mismatch:
    "This request was already used with different details. Refresh and try again.",
};

export function describeAdminReceiptError(error: unknown): string {
  if (error instanceof ApiError) {
    const body = error.body as { error?: unknown; message?: unknown } | null;
    const code = typeof body?.error === "string" ? body.error : undefined;
    if (code === "unprintable_text") {
      if (typeof body?.message === "string" && body.message.trim() !== "") {
        return body.message;
      }
      return "Some text contains characters the PDF can't print.";
    }
    if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
    if (error.status === 410) return "This receipt is no longer valid.";
    if (error.status === 403) return "You don't have permission to do that.";
  }
  return "Something went wrong. Check your connection and try again.";
}

export function isValidPersonnummer(raw: string): boolean {
  try {
    normalizePersonnummer(raw, receiptIssueDate(new Date()).issuedOn);
    return true;
  } catch {
    return false;
  }
}

export function isTouchPrimary(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
}
