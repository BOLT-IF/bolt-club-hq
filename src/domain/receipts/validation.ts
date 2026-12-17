/**
 * Validation helpers (plan §4.6): personnummer, payer text bounds, line text bounds and the
 * receipt number format. Errors are `ReceiptError`s with stable codes.
 */
import { stockholmDate } from "../stockholm";
import { ReceiptError } from "./errors";

export const MAX_PAYER_NAME = 80;
export const MAX_ADDRESS = 160;
export const MAX_ADDRESS_LINES = 3;
export const MAX_LINE_DESCRIPTION = 120;
export const MAX_RECEIPT_SEQ = 9999;

const LONG_FORM = /^(\d{4})(\d{2})(\d{2})-?(\d{4})$/;
const SHORT_FORM = /^(\d{2})(\d{2})(\d{2})([-+])(\d{4})$/;

const invalid = (detail: string) => new ReceiptError("personnummer_invalid", detail);

/** Luhn over the 10 digits YYMMDDNNNC (Skatteverket's check-digit rule). */
function luhnValid(tenDigits: string): boolean {
  let sum = 0;
  for (let i = 0; i < 10; i += 1) {
    let digit = Number(tenDigits[i]) * (i % 2 === 0 ? 2 : 1);
    if (digit > 9) digit -= 9;
    sum += digit;
  }
  return sum % 10 === 0;
}

/** A real calendar date; a samordningsnummer's day is the birth day + 60. */
function dateValid(year: number, month: number, day: number): boolean {
  const realDay = day > 60 ? day - 60 : day;
  if (month < 1 || month > 12 || realDay < 1) return false;
  const d = new Date(Date.UTC(year, month - 1, realDay));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === realDay;
}

/** YY → YYYY: the latest year ≤ issueYear ending in YY; one more century back for "+" (100+). */
function fullYear(yy: number, separator: string, issueYear: number): number {
  const year = issueYear - ((((issueYear - yy) % 100) + 100) % 100);
  return separator === "+" ? year - 100 : year;
}

/**
 * Optional personnummer (or samordningsnummer). Accepts `YYYYMMDD-XXXX`, `YYYYMMDDXXXX`,
 * `YYMMDD-XXXX` and `YYMMDD+XXXX`; checks the date and the Luhn digit; returns
 * `YYYYMMDD-XXXX`, or null for blank input. `issueYear` is the Stockholm year of issue from
 * the injected Clock (century rule). Throws `personnummer_invalid`.
 */
export function normalizePersonnummer(
  raw: string | null | undefined,
  issueYear: number,
): string | null {
  const text = (raw ?? "").trim();
  if (text === "") return null;

  let year: number;
  let mmdd: string;
  let last4: string;
  const long = LONG_FORM.exec(text);
  const short = long ? null : SHORT_FORM.exec(text);
  if (long) {
    const [, yyyy = "", mm = "", dd = "", tail = ""] = long;
    year = Number(yyyy);
    mmdd = `${mm}${dd}`;
    last4 = tail;
  } else if (short) {
    const [, yy = "", mm = "", dd = "", separator = "", tail = ""] = short;
    year = fullYear(Number(yy), separator, issueYear);
    mmdd = `${mm}${dd}`;
    last4 = tail;
  } else {
    throw invalid("unsupported format");
  }

  if (!dateValid(year, Number(mmdd.slice(0, 2)), Number(mmdd.slice(2)))) {
    throw invalid("not a valid date");
  }
  const yy = String(year % 100).padStart(2, "0");
  if (!luhnValid(`${yy}${mmdd}${last4}`)) throw invalid("check digit does not match");
  return `${String(year).padStart(4, "0")}${mmdd}-${last4}`;
}

/** 1–80 characters after trimming. Throws `invalid_payer`. */
export function validatePayerName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_PAYER_NAME) {
    throw new ReceiptError("invalid_payer", "payer name must be 1–80 characters");
  }
  return trimmed;
}

/** Optional; at most 160 characters and 3 lines after trimming. Null when blank. Throws `invalid_payer`. */
export function validateAddress(address: string | null | undefined): string | null {
  const trimmed = (address ?? "").replace(/\r\n?/g, "\n").trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_ADDRESS || trimmed.split("\n").length > MAX_ADDRESS_LINES) {
    throw new ReceiptError("invalid_payer", "address must be at most 160 characters and 3 lines");
  }
  return trimmed;
}

/** 1–120 characters after trimming. Throws `invalid_lines`. */
export function validateLineDescription(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_LINE_DESCRIPTION) {
    throw new ReceiptError("invalid_lines", "a line description must be 1–120 characters");
  }
  return trimmed;
}

/** `YYYYNNNN`, e.g. `formatReceiptNumber(2027, 1) === "20270001"`. Throws `receipt_sequence_exhausted` past 9999. */
export function formatReceiptNumber(year: number, seq: number): string {
  if (!Number.isSafeInteger(year) || year < 1000 || year > 9999) {
    throw new Error(`formatReceiptNumber: bad year ${String(year)}`);
  }
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error(`formatReceiptNumber: bad sequence ${String(seq)}`);
  }
  if (seq > MAX_RECEIPT_SEQ) {
    throw new ReceiptError(
      "receipt_sequence_exhausted",
      `year ${String(year)} is past 9999 receipts`,
    );
  }
  return `${String(year)}${String(seq).padStart(4, "0")}`;
}

/** The Stockholm date and year of an issue instant (from the injected Clock). */
export function receiptIssueDate(issuedAt: Date): { issuedOn: string; year: number } {
  const issuedOn = stockholmDate(issuedAt);
  return { issuedOn, year: Number(issuedOn.slice(0, 4)) };
}
