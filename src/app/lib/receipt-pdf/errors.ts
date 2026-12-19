export type ReceiptPdfErrorCode =
  | "receipt_not_active"
  | "unknown_layout_version"
  | "unprintable_text"
  | "receipt_asset_unavailable";

/** Thrown by the receipt PDF pipeline; `message` is `code` (with optional detail). */
export class ReceiptPdfError extends Error {
  readonly code: ReceiptPdfErrorCode;
  constructor(code: ReceiptPdfErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ReceiptPdfError";
    this.code = code;
  }
}
