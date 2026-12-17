/** Stable error codes the receipts domain throws; S12.5 maps them to HTTP answers (plan §6). */
export type ReceiptErrorCode =
  | "invalid_period"
  | "nothing_to_receipt"
  | "personnummer_invalid"
  | "invalid_payer"
  | "invalid_lines"
  | "receipt_total_mismatch"
  | "receipt_sequence_exhausted"
  /** Input contract broken: two ledger rows share an id (a caller bug, not a user error). */
  | "duplicate_row_id";

export class ReceiptError extends Error {
  readonly code: ReceiptErrorCode;

  constructor(code: ReceiptErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "ReceiptError";
    this.code = code;
  }
}
