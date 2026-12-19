import {
  inferClubYearFromDate,
  resolveTermMembershipPeriod,
  type TermSeason,
} from "../../../../../../domain/club-fee";
import {
  RECEIPT_TEXT,
  normalizePersonnummer,
  receiptIssueDate,
  termLabel,
  termLabelEnglish,
  validateAddress,
} from "../../../../../../domain/receipts";
import type {
  ReceiptPeriodKind,
  ReceiptPeriodRef,
  ReceiptPreview,
  ReceiptSnapshot,
} from "../../../../../../domain/receipts/types";
import { isReceiptPrintable } from "../../../../../lib/receipt-pdf/charset";
import { CsvError, normalizeHeader, parseCsv } from "../../../bulk/csv";
import {
  describeAdminReceiptError,
  getReceiptErrorCode,
  type IssueReceiptRequestBody,
} from "../receiptsAdminApi";

export const MAX_CSV_ROWS = 500;
export const PREVIEW_CONCURRENCY = 2;

export interface BulkTerm {
  readonly id: string;
  readonly name: string;
  readonly startsOn: string;
  readonly endsOn: string;
  readonly season: TermSeason | null;
  readonly clubYear: number | null;
  readonly status: string;
}

export interface BulkMember {
  readonly id: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly status: "pending" | "active" | "inactive" | "erased";
}

export interface BulkPeriodOption {
  readonly ref: ReceiptPeriodRef;
  readonly label: string;
  /** Swedish period label used to build deterministic ZIP filenames (e.g. "Vårtermin 2027"). */
  readonly slugSource: string;
}

export interface CsvPayerDetails {
  readonly memberId: string;
  readonly email: string;
  readonly address: string | null;
  readonly personnummer: string | null;
  readonly line: number;
}

export interface CsvRowError {
  readonly line: number;
  readonly message: string;
}

export interface CsvValidationResult {
  readonly hasInput: boolean;
  readonly fileErrors: readonly string[];
  readonly rowErrors: readonly CsvRowError[];
  readonly payersByMemberId: ReadonlyMap<string, CsvPayerDetails>;
  readonly rowCount: number;
}

export type BulkReviewStatus = "ready" | "nothing_to_receipt" | "already_receipted" | "error";

export interface BulkReviewRow {
  readonly memberId: string;
  readonly memberName: string;
  readonly email: string | null;
  readonly itemsCount: number;
  readonly totalSek: number;
  readonly payerSource: "csv" | "name_only";
  readonly payer: CsvPayerDetails | undefined;
  readonly status: BulkReviewStatus;
  readonly preview: ReceiptPreview | null;
  readonly errorMessage: string | null;
}

export type BulkRunStatus = "issued" | "replayed" | "failed";

export interface BulkRunOutcome {
  readonly memberId: string;
  readonly memberName: string;
  readonly idempotencyKey: string;
  readonly totalSek: number;
  readonly status: BulkRunStatus;
  readonly snapshot: ReceiptSnapshot | null;
  readonly errorMessage: string | null;
  readonly errorCode: string | null;
}

const ALLOWED_HEADERS = new Set(["email", "address", "personnummer"]);

/** Builds selectable periods across all members for Step 1. */
export function buildBulkPeriodOptions(
  terms: readonly BulkTerm[],
  kind: ReceiptPeriodKind,
  now: Date,
): BulkPeriodOption[] {
  if (kind === "term") {
    const sorted = [...terms].sort((a, b) => {
      if (a.startsOn !== b.startsOn) return b.startsOn.localeCompare(a.startsOn);
      return a.id.localeCompare(b.id);
    });
    return sorted.map((t) => {
      const receiptTerm = {
        id: t.id,
        name: t.name,
        startsOn: t.startsOn,
        endsOn: t.endsOn,
        season: t.season,
        clubYear: t.clubYear,
      };
      return {
        ref: { kind: "term", key: t.id },
        label: termLabelEnglish(receiptTerm),
        slugSource: termLabel(receiptTerm),
      };
    });
  }

  if (kind === "club_year") {
    const current = inferClubYearFromDate(now).clubYear;
    const years = new Set<number>([current, current - 1]);
    for (const t of terms) {
      years.add(resolveTermMembershipPeriod(t).clubYear);
    }
    return [...years]
      .sort((a, b) => b - a)
      .map((year) => {
        const shortRange = `${String(year)}/${String((year + 1) % 100).padStart(2, "0")}`;
        return {
          ref: { kind: "club_year", key: String(year) },
          label: `Club Year ${shortRange}`,
          slugSource: `${RECEIPT_TEXT.clubYear} ${shortRange}`,
        };
      });
  }

  const currentYear = receiptIssueDate(now).year;
  return [currentYear, currentYear - 1, currentYear - 2].map((year) => ({
    ref: { kind: "calendar_year", key: String(year) },
    label: String(year),
    slugSource: `${RECEIPT_TEXT.calendarYear} ${String(year)}`,
  }));
}

/** Deterministic key so re-running the same bulk period never issues duplicate receipts. */
export function bulkReceiptIdempotencyKey(ref: ReceiptPeriodRef, memberId: string): string {
  return `bulk-receipt:${ref.kind}:${ref.key}:${memberId}`;
}

/** Lowercase ASCII slug for ZIP filenames (e.g. "Vårtermin 2027" → "vartermin-2027"). */
export function slugifyPeriod(label: string): string {
  const slug = label
    .replace(/[åäÅÄ]/g, "a")
    .replace(/[öÖ]/g, "o")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\s/_]+/g, "-")
    .replace(/[^a-z0-9-]+/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug || "period";
}

export function bulkZipFilename(label: string): string {
  return `kvitton-${slugifyPeriod(label)}.zip`;
}

/** Validates optional payer CSV text against non-erased members and PDF printable rules. */
export function parsePayerCsv(
  text: string,
  members: readonly BulkMember[],
  issuedOn: string,
): CsvValidationResult {
  const empty = new Map<string, CsvPayerDetails>();
  if (text.trim() === "") {
    return {
      hasInput: false,
      fileErrors: [],
      rowErrors: [],
      payersByMemberId: empty,
      rowCount: 0,
    };
  }

  let parsed: ReturnType<typeof parseCsv>;
  try {
    parsed = parseCsv(text);
  } catch (error: unknown) {
    const message = error instanceof CsvError ? error.message : "Couldn't read the CSV text.";
    return {
      hasInput: true,
      fileErrors: [message],
      rowErrors: [],
      payersByMemberId: empty,
      rowCount: 0,
    };
  }

  const fileErrors: string[] = [];
  if (parsed.rows.length > MAX_CSV_ROWS) {
    fileErrors.push(
      `This file has ${String(parsed.rows.length)} rows. The maximum is ${String(MAX_CSV_ROWS)} rows per batch.`,
    );
  }

  const canonicalSeen = new Set<string>();
  const headerByCanonical = new Map<string, string>();
  for (const rawHeader of parsed.headers) {
    const norm = normalizeHeader(rawHeader);
    if (!ALLOWED_HEADERS.has(norm)) {
      fileErrors.push(
        `Unknown column "${rawHeader}". Allowed columns: email, address, personnummer.`,
      );
      continue;
    }
    if (canonicalSeen.has(norm)) {
      fileErrors.push(`Duplicate column "${rawHeader}".`);
      continue;
    }
    canonicalSeen.add(norm);
    headerByCanonical.set(norm, rawHeader);
  }

  if (!headerByCanonical.has("email")) {
    fileErrors.push(
      "Missing required column: email. Allowed columns: email, address, personnummer.",
    );
  }

  if (fileErrors.length > 0) {
    return {
      hasInput: true,
      fileErrors,
      rowErrors: [],
      payersByMemberId: empty,
      rowCount: parsed.rows.length,
    };
  }

  const emailHeader = headerByCanonical.get("email") ?? "email";
  const addressHeader = headerByCanonical.get("address");
  const personnummerHeader = headerByCanonical.get("personnummer");

  const memberByEmail = new Map<string, BulkMember>();
  for (const m of members) {
    if (m.status === "erased") continue;
    const key = m.email?.trim().toLowerCase();
    if (key) memberByEmail.set(key, m);
  }

  const seenEmails = new Set<string>();
  const rowErrors: CsvRowError[] = [];
  const payersByMemberId = new Map<string, CsvPayerDetails>();

  for (const row of parsed.rows) {
    const rawEmail = (row.values[emailHeader] ?? "").trim();
    const emailKey = rawEmail.toLowerCase();
    if (!rawEmail) {
      rowErrors.push({ line: row.line, message: "Email is required." });
      continue;
    }
    if (seenEmails.has(emailKey)) {
      rowErrors.push({
        line: row.line,
        message: `Duplicate email "${rawEmail}". Keep each member on one row.`,
      });
      continue;
    }
    seenEmails.add(emailKey);

    const member = memberByEmail.get(emailKey);
    if (!member) {
      rowErrors.push({
        line: row.line,
        message: `No member found with email "${rawEmail}".`,
      });
      continue;
    }

    let rowHasError = false;
    let address: string | null = null;
    if (addressHeader !== undefined) {
      const rawAddress = row.values[addressHeader] ?? "";
      if (rawAddress.trim() !== "") {
        try {
          address = validateAddress(rawAddress);
        } catch {
          rowErrors.push({
            line: row.line,
            message: "Address must be at most 160 characters and 3 lines.",
          });
          rowHasError = true;
        }
        if (address !== null && !isReceiptPrintable(address)) {
          rowErrors.push({
            line: row.line,
            message: "Address contains characters the PDF can't print.",
          });
          rowHasError = true;
        }
      }
    }

    let personnummer: string | null = null;
    if (personnummerHeader !== undefined) {
      const rawPnr = row.values[personnummerHeader] ?? "";
      if (rawPnr.trim() !== "") {
        try {
          personnummer = normalizePersonnummer(rawPnr, issuedOn);
        } catch {
          rowErrors.push({
            line: row.line,
            message: "Invalid personnummer. Use YYYYMMDD-XXXX or YYMMDD-XXXX.",
          });
          rowHasError = true;
        }
      }
    }

    if (!rowHasError) {
      payersByMemberId.set(member.id, {
        memberId: member.id,
        email: rawEmail,
        address,
        personnummer,
        line: row.line,
      });
    }
  }

  return {
    hasInput: true,
    fileErrors: [],
    rowErrors,
    payersByMemberId,
    rowCount: parsed.rows.length,
  };
}

/** Runs `worker` across `items` with at most `limit` concurrent promises, preserving order. */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0 || signal?.aborted) return [];
  const cap = Math.max(1, limit);
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runner = async () => {
    while (nextIndex < items.length) {
      if (signal?.aborted) return;
      const current = nextIndex;
      nextIndex += 1;
      const item = items[current];
      if (item === undefined) continue;
      results[current] = await worker(item, current);
    }
  };

  const workers = Array.from({ length: Math.min(cap, items.length) }, () => runner());
  await Promise.all(workers);
  return results;
}

export type PreviewFetchResult =
  | { readonly ok: true; readonly preview: ReceiptPreview }
  | { readonly ok: false; readonly error: unknown };

export function classifyReviewRow(
  member: BulkMember,
  payer: CsvPayerDetails | undefined,
  activeMemberIds: ReadonlySet<string>,
  previewResult: PreviewFetchResult,
): BulkReviewRow {
  const payerSource =
    payer !== undefined && (payer.address !== null || payer.personnummer !== null)
      ? "csv"
      : "name_only";
  if (previewResult.ok) {
    const { preview } = previewResult;
    if (preview.lines.length === 0) {
      return {
        memberId: member.id,
        memberName: member.displayName,
        email: member.email,
        itemsCount: 0,
        totalSek: 0,
        payerSource,
        payer,
        status: activeMemberIds.has(member.id) ? "already_receipted" : "nothing_to_receipt",
        preview: null,
        errorMessage: null,
      };
    }
    const itemsCount = preview.lines.reduce((sum, line) => sum + line.quantity, 0);
    return {
      memberId: member.id,
      memberName: member.displayName,
      email: member.email,
      itemsCount,
      totalSek: preview.totalSek,
      payerSource,
      payer,
      status: "ready",
      preview,
      errorMessage: null,
    };
  }

  const code = getReceiptErrorCode(previewResult.error);
  if (code === "nothing_to_receipt") {
    return {
      memberId: member.id,
      memberName: member.displayName,
      email: member.email,
      itemsCount: 0,
      totalSek: 0,
      payerSource,
      payer,
      status: activeMemberIds.has(member.id) ? "already_receipted" : "nothing_to_receipt",
      preview: null,
      errorMessage: null,
    };
  }

  return {
    memberId: member.id,
    memberName: member.displayName,
    email: member.email,
    itemsCount: 0,
    totalSek: 0,
    payerSource,
    payer,
    status: "error",
    preview: null,
    errorMessage: describeAdminReceiptError(previewResult.error),
  };
}

export function buildIssueRequestBody(
  preview: ReceiptPreview,
  payer: CsvPayerDetails | undefined,
): IssueReceiptRequestBody {
  return {
    kind: preview.ref.kind,
    key: preview.ref.key,
    previewHash: preview.previewHash,
    payer: {
      name: preview.payerDefaults.name,
      address: payer?.address ?? null,
      personnummer: payer?.personnummer ?? null,
    },
    lineDescriptions: preview.lines.map((line) => line.description),
  };
}
