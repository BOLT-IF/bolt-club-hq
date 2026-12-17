/**
 * Shared receipt (Kvitto) types, epic S12 — docs/plans/RECEIPTS-PLAN-v4.md §5.
 * Contract file owned by S12.0: every receipts story imports from here and none edits it.
 * Money is whole kronor (integers). Swedish text is for the PDF; English labels are for the UI.
 */

export type ReceiptPeriodKind = "term" | "club_year" | "calendar_year";

/** `key` is a term id for "term", a club year like "2026" (2026/27), or a calendar year like "2027". */
export interface ReceiptPeriodRef {
  kind: ReceiptPeriodKind;
  key: string;
}

export interface ReceiptLine {
  description: string;
  unitPriceSek: number;
  quantity: number;
  sumSek: number;
}

/** "Betalningsmottagare" block, snapshotted from club settings at issue. */
export interface ReceiptRecipient {
  orgName: string;
  orgNr: string;
  addressLine1: string;
  addressLine2: string;
  email: string;
  reference: string;
}

export type ReceiptStatus = "active" | "replaced" | "voided";

/**
 * Everything needed to draw the PDF, frozen at issue. Only active receipts are ever drawn
 * (decision ⚑4), so `status` is always "active" here.
 */
export interface ReceiptSnapshot {
  id: string;
  /** "YYYYNNNN", e.g. "20270001". */
  number: string;
  /** "YYYY-MM-DD", the Stockholm date of issue. */
  issuedOn: string;
  /** Swedish, e.g. "Vårtermin 2027". */
  periodLabel: string;
  payer: { name: string; address: string | null; personnummer: string | null };
  recipient: ReceiptRecipient;
  lines: ReceiptLine[];
  totalSek: number;
  layoutVersion: number;
  status: "active";
}

export interface ReceiptListItem {
  id: string;
  number: string;
  periodLabel: string;
  periodKind: ReceiptPeriodKind;
  issuedOn: string;
  totalSek: number;
  status: ReceiptStatus;
  needsReview: boolean;
  /** Admin lists show every member; members only ever see their own. */
  memberId: string;
  memberName: string;
  /** Set when status = "replaced". */
  replacedById: string | null;
  replacedByNumber: string | null;
  /** Set when status = "voided". */
  voidReason: string | null;
}

/** Admin read-only view of any receipt, including non-active ones. Never passed to the PDF engine. */
export interface AdminReceiptView extends Omit<ReceiptSnapshot, "status"> {
  status: ReceiptStatus;
  memberId: string;
  memberName: string;
  issuedByName: string;
  replacedById: string | null;
  replacedByNumber: string | null;
  voidReason: string | null;
  needsReview: boolean;
  /** Current review state hash (plan §4.7); sent back with "Keep As Is". Null when not active. */
  stateHash: string | null;
  reviewDetail: { entryId: string; label: string; was: string; now: string }[];
}

export interface ReceiptExcludedSummary {
  unpaidCount: number;
  unpaidSek: number;
  partlyPaidCount: number;
}

export interface ReceiptPeriodOption {
  ref: ReceiptPeriodRef;
  /** English UI label: "Spring 2027", "Club Year 2026/27", "2027". */
  label: string;
  availableCount: number;
  availableSek: number;
  alreadyOnReceipts: { number: string; count: number }[];
  excluded: ReceiptExcludedSummary;
}

export interface ReceiptPreview {
  ref: ReceiptPeriodRef;
  /** Swedish, frozen onto the receipt at issue. */
  periodLabel: string;
  lines: ReceiptLine[];
  totalSek: number;
  previewHash: string;
  alreadyOnReceipts: { number: string; count: number }[];
  excluded: ReceiptExcludedSummary;
  /** member.displayName */
  payerDefaults: { name: string };
}
