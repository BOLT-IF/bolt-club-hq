export type ReceiptPdfErrorCode =
  "receipt_not_active" | "unknown_layout_version" | "unprintable_text";

/** Thrown by `drawReceiptPdf`; `message` equals `code`. */
export class ReceiptPdfError extends Error {
  readonly code: ReceiptPdfErrorCode;
  constructor(code: ReceiptPdfErrorCode) {
    super(code);
    this.name = "ReceiptPdfError";
    this.code = code;
  }
}
