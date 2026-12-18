/**
 * The characters a receipt PDF can print (layout v1 contract, plan §7.1).
 *
 * Source Sans 3 covers all of it. Anything outside would be drawn as a blank box on a legal
 * document, so `drawReceiptPdf` refuses it (`unprintable_text`) and the receipts API (S12.5)
 * uses `isReceiptPrintable` to give the user an inline error first.
 *
 * No browser or pdf-lib imports here: the Worker imports this file too. Changing the set is a
 * new layout version, because an older receipt must keep redrawing identically.
 */

/** Inclusive `[from, to]` code-point ranges. */
export const RECEIPT_CHARSET_RANGES: readonly (readonly [number, number])[] = [
  [0x20, 0x7e], // Basic Latin (printable ASCII)
  [0xa0, 0x17f], // Latin-1 Supplement + Latin Extended-A (Nordic, German, French, Polish, Czech, ...)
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

/**
 * True if every character can be drawn. A line break (`\n`, used between address lines) is
 * allowed because the layout turns it into a new printed line; no other control character is.
 */
export function isReceiptPrintable(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp !== NEWLINE && !printableCodePoint(cp)) return false;
  }
  return true;
}
