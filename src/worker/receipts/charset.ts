// TODO(S12.3): import from src/app/lib/receipt-pdf/charset.ts
// Local copy of S12.3's printable set (branch story/s12.3-receipt-pdf, 80efe1c), kept identical
// until that file lands on main. Delete this file and switch the import in validate.ts then.
/**
 * The characters a receipt PDF can print (layout v1 contract, plan §7.1). Anything outside
 * would be drawn as a blank box on a legal document, so the API refuses it up front
 * (400 `unprintable_text`).
 */

/** Inclusive `[from, to]` code-point ranges. */
export const RECEIPT_CHARSET_RANGES: readonly (readonly [number, number])[] = [
  [0x20, 0x7e], // Basic Latin (printable ASCII)
  [0xa0, 0x17f], // Latin-1 Supplement + Latin Extended-A
  [0x2013, 0x2014], // – —
  [0x2018, 0x2019], // ‘ ’
  [0x201c, 0x201d], // “ ”
  [0x2022, 0x2022], // •
  [0x2026, 0x2026], // …
  [0x20ac, 0x20ac], // €
];

const NEWLINE = 0x0a;

function printableCodePoint(cp: number): boolean {
  return RECEIPT_CHARSET_RANGES.some(([from, to]) => cp >= from && cp <= to);
}

/** True if every character can be drawn; `\n` (between address lines) is allowed. */
export function isReceiptPrintable(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp !== NEWLINE && !printableCodePoint(cp)) return false;
  }
  return true;
}
