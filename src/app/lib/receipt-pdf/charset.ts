/**
 * The characters a receipt PDF can print (layout v2 contract, plan §7.1).
 *
 * Both Source Sans 3 (v1) and Plus Jakarta Sans (v2) cover all of it. Soft hyphen (`U+00AD`) and
 * the two obsolete glyphs absent from Plus Jakarta Sans (`U+0149` ŉ, `U+017F` ſ) are excluded.
 * Anything outside would be drawn as a blank box on a legal document, so `drawReceiptPdf` refuses
 * it (`unprintable_text`) and the receipts API (S12.5) uses `isReceiptPrintable` to give the user
 * an inline error first.
 *
 * No browser or pdf-lib imports here: the Worker imports this file too. Changing the set is a
 * new layout version, because an older receipt must keep redrawing identically.
 */

/** Inclusive `[from, to]` code-point ranges. */
export const RECEIPT_CHARSET_RANGES: readonly (readonly [number, number])[] = [
  [0x20, 0x7e], // Basic Latin (printable ASCII)
  [0xa0, 0xac], // Latin-1 Supplement up to ¬ (excludes U+00AD soft hyphen)
  [0xae, 0x148], // Latin-1 Supplement + Latin Extended-A through ň (excludes U+0149 ŉ)
  [0x14a, 0x17e], // Latin Extended-A Ŋ–ž (excludes U+017F ſ)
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
