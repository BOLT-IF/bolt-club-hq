/**
 * Receipts (Kvitto) domain — RECEIPTS-PLAN §4. Pure and deterministic: plain-data inputs,
 * no DB, no clock. Typical S12.5 use:
 *
 *   const input: ReceiptInput = { rows, context, activeReceiptEntries };  // one read (§6.1)
 *   listPeriodOptions(input, { minYear })                    → GET …/receipts/periods
 *   const ref = parsePeriodRef(kind, key, input.context);   // 400 invalid_period
 *   const { preview, statement } = await buildPreview(input, ref, member.displayName);
 *   // issue: compare preview.previewHash, then applyLineDescriptions(statement.lines, body…),
 *   // validatePayerName / validateAddress / normalizePersonnummer(raw, issueYear),
 *   // formatReceiptNumber(year, seq); insert statement.entries as receipt_entry rows.
 *   await reviewState({ rows, entries, reviewAckHash })      → needsReview, stateHash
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
  classifyCharges,
  isChargeLike,
  RECEIPTABLE_REASONS,
  type ChargeExclusion,
  type ClassifiedCharge,
} from "./charges";
export { attributeCharge, inPeriod, parsePeriodRef, type ChargeAttribution } from "./period";
export { periodLabel, periodLabelEnglish, termLabel, termLabelEnglish } from "./labels";
export { applyLineDescriptions, assertLinesTotal, buildLines, type StatementItem } from "./lines";
export {
  assertHasEntries,
  buildPreview,
  buildStatement,
  type Statement,
  type StatementEntry,
} from "./statement";
export { listPeriodOptions, type PeriodOptionsFilter } from "./options";
export {
  formatReceiptNumber,
  normalizePersonnummer,
  receiptIssueDate,
  validateAddress,
  validateLineDescription,
  validatePayerName,
} from "./validation";
export { canonicalJson, previewHash, sha256Hex, stateHash } from "./hash";
export { reviewState, type ReviewEntryState, type ReviewInput, type ReviewState } from "./review";
export { formatCurrency, formatDateSwedish } from "./format";
export { RECEIPT_STRINGS, RECEIPT_TEXT } from "./strings";
export { nonCashCoverSek, paidAt } from "../ledger/itemize";
