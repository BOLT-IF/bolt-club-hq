/** Pure display helpers for the receipt UI kit. Money is whole kronor (integers). */

const NBSP = "\u00a0";

/** `1 080 kr`: thousands grouped with a non-breaking space so a figure never wraps mid-number. */
export function formatKr(sek: number): string {
  const sign = sek < 0 ? "−" : "";
  const digits = String(Math.abs(Math.trunc(sek)));
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return `${sign}${grouped}${NBSP}kr`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `2026-12-17` becomes `Dec 17, 2026`. Parsed by hand so no time zone can shift the day. */
export function formatIssuedDate(issuedOn: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(issuedOn);
  if (!match) return issuedOn;
  const month = MONTHS[Number(match[2]) - 1];
  if (month === undefined) return issuedOn;
  return `${month} ${String(Number(match[3]))}, ${match[1] ?? ""}`;
}

/** `1 item`, `0 items`, `14 items`. */
export function pluralItems(count: number): string {
  return `${String(count)} ${count === 1 ? "item" : "items"}`;
}

/**
 * Receipt period labels are Swedish (they are frozen onto the PDF); the app is English.
 * Unknown labels, such as a term with a custom name, pass through unchanged.
 */
export function periodLabelForUi(swedishLabel: string): string {
  const match = /^(Vårtermin|Hösttermin|Verksamhetsår|Kalenderår) (.+)$/.exec(swedishLabel);
  if (!match) return swedishLabel;
  const rest = match[2] ?? "";
  switch (match[1]) {
    case "Vårtermin":
      return `Spring ${rest}`;
    case "Hösttermin":
      return `Fall ${rest}`;
    case "Verksamhetsår":
      return `Club Year ${rest}`;
    default:
      return rest;
  }
}

/** `3 items are already on receipt 20270004 and aren't included.`; null when there are none. */
export function alreadyOnReceiptsText(
  already: readonly { readonly number: string; readonly count: number }[],
): string | null {
  if (already.length === 0) return null;
  const total = already.reduce((sum, a) => sum + a.count, 0);
  const numbers = already.map((a) => a.number);
  const joined =
    numbers.length === 1
      ? (numbers[0] ?? "")
      : `${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1] ?? ""}`;
  const noun = numbers.length === 1 ? "receipt" : "receipts";
  const single = total === 1;
  return `${pluralItems(total)} ${single ? "is" : "are"} already on ${noun} ${joined} and ${single ? "isn't" : "aren't"} included.`;
}

/** `••34`: only the last two digits of a personnummer ever reach the screen. */
export function maskPersonnummer(personnummer: string): string {
  const digits = personnummer.replace(/\D/g, "");
  return `••${digits.slice(-2)}`;
}
