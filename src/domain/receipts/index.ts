/**
 * Receipts (Kvitto) domain — RECEIPTS-PLAN §4. Pure and deterministic: plain-data inputs,
 * no DB, no clock. Typical S12.5 use:
 *
 *   const input: ReceiptInput = { rows, context, activeReceiptEntries };  // one read (§6.1)
 *   listPeriodOptions(input, { minYear })                    → GET …/receipts/periods
 *   const ref = parsePeriodRef(kind, key, input.context);   // 400 invalid_period
 *   const { preview, statement } = await buildPreview(input, ref, member.displayName);
 *   // issue: compare preview.previewHash with body.previewHash (409 preview_stale), then
 *   // applyLineDescriptions(statement.lines, body.lineDescriptions),
 *   // const { issuedOn, year } = receiptIssueDate(clock.now());
 *   // validatePayerName / validateAddress / normalizePersonnummer(raw, issuedOn),
 *   // formatReceiptNumber(year, seq); insert statement.entries as receipt_entry rows.
 *   await reviewState({ rows, entries, reviewAckHash })      → needsReview, stateHash
 *   memberReceiptedWithinCash(rows, activeEntries).ok        → else 409 over_cash on "keep"
 */
export type {
  ActiveReceiptEntry,
  ReceiptClubFee,
  ReceiptContext,
  ReceiptEvent,
  ReceiptInput,
  ReceiptLedgerRow,
  ReceiptPass,
  ReceiptSeries,
  ReceiptTerm,
} from "./context";
export { ReceiptError, type ReceiptErrorCode } from "./errors";
export {
  assertUniqueRowIds,
  classifyCharges,
  isChargeLike,
  RECEIPTABLE_REASONS,
  type ChargeExclusion,
  type ClassifiedCharge,
} from "./charges";
export { attributeCharge, inPeriod, parsePeriodRef, type ChargeAttribution } from "./period";
export {
  periodLabel,
  periodLabelEnglish,
  termLabel,
  termLabelEnglish,
  termPickerLabel,
  uiPeriodLabel,
} from "./labels";
export { applyLineDescriptions, assertLinesTotal, buildLines, type StatementItem } from "./lines";
export {
  assertHasEntries,
  buildPreview,
  buildStatement,
  statementHash,
  type Statement,
  type StatementEntry,
} from "./statement";
export { listPeriodOptions, type PeriodOptionsFilter } from "./options";
export {
  clampCodePoints,
  codePointLength,
  CONTROL,
  formatReceiptNumber,
  isWellFormed,
  MAX_RECEIPT_SEQ,
  normalizePersonnummer,
  receiptIssueDate,
  toLineDescription,
  validateAddress,
  validateLineDescription,
  validatePayerName,
} from "./validation";
export { canonicalJson, previewHash, sha256Hex, stateHash, type PreviewHashInput } from "./hash";
export {
  indexMemberLedger,
  memberReceiptedWithinCash,
  reviewState,
  reviewStateFromIndex,
  withinCashFromIndex,
  type MemberLedgerIndex,
  type ReceiptedWithinCash,
  type ReviewEntryState,
  type ReviewInput,
  type ReviewState,
} from "./review";
export { formatCurrency, formatDateSwedish } from "./format";
export { RECEIPT_STRINGS, RECEIPT_TEXT } from "./strings";
export { chargeCovers, nonCashCoverSek, paidAt, type ChargeCover } from "../ledger/itemize";
