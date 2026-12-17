/** Ported from `kvittoMaker/lib/filename.ts`. */
import type { ReceiptSnapshot } from "../../../domain/receipts/types";

function sanitizeForFilename(name: string): string {
  const sanitized = name
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[/\\:*?"<>|]/g, "")
    .slice(0, 80);
  return sanitized || "payer";
}

/** `kvitto-20270001-Anna-Andersson.pdf` */
export function receiptFilename(s: ReceiptSnapshot): string {
  return `kvitto-${s.number}-${sanitizeForFilename(s.payer.name)}.pdf`;
}
