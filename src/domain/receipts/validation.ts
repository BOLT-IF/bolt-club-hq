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

/** `YYYY-MM-DD` of a birth date (a samordningsnummer's day minus 60), for comparisons. */
function birthDate(year: number, mmdd: string): string {
  const day = Number(mmdd.slice(2));
  const realDay = day > 60 ? day - 60 : day;
  return `${String(year).padStart(4, "0")}-${mmdd.slice(0, 2)}-${String(realDay).padStart(2, "0")}`;
}

/**
 * YY → YYYY for the short form: the most recent year ending in YY whose birth date is not
 * after the issue date; one more century back for "+" (aged 100 or more).
 */
function fullYear(yy: number, mmdd: string, separator: string, issuedOn: string): number {
  const issueYear = Number(issuedOn.slice(0, 4));
  let year = issueYear - ((((issueYear - yy) % 100) + 100) % 100);
  if (birthDate(year, mmdd) > issuedOn) year -= 100;
  return separator === "+" ? year - 100 : year;
}

const ISSUED_ON = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Optional personnummer (or samordningsnummer). Accepts `YYYYMMDD-XXXX`, `YYYYMMDDXXXX`,
 * `YYMMDD-XXXX` and `YYMMDD+XXXX`; checks the date (never after `issuedOn`) and the Luhn
 * digit; returns `YYYYMMDD-XXXX`, or null for blank input. `issuedOn` is the Stockholm date
 * of issue (`receiptIssueDate(clock.now()).issuedOn`), which drives the century rule.
 * Throws `personnummer_invalid`.
 */
export function normalizePersonnummer(
  raw: string | null | undefined,
  issuedOn: string,
): string | null {
  if (!ISSUED_ON.test(issuedOn)) throw new Error(`normalizePersonnummer: bad date ${issuedOn}`);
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
    mmdd = `${mm}${dd}`;
    year = fullYear(Number(yy), mmdd, separator, issuedOn);
    last4 = tail;
  } else {
    throw invalid("unsupported format");
  }

  if (!dateValid(year, Number(mmdd.slice(0, 2)), Number(mmdd.slice(2)))) {
    throw invalid("not a valid date");
  }
  if (birthDate(year, mmdd) > issuedOn) throw invalid("birth date is in the future");
  const yy = String(year % 100).padStart(2, "0");
  if (!luhnValid(`${yy}${mmdd}${last4}`)) throw invalid("check digit does not match");
  return `${String(year).padStart(4, "0")}${mmdd}-${last4}`;
}

/** A lone (unpaired) UTF-16 surrogate: the string is not well-formed Unicode. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Control characters (C0, DEL, C1) and the Unicode line/paragraph separators. */
export const CONTROL = /[\p{Cc}\u2028\u2029]/u;
/** As CONTROL, but allows `\n` (address lines). */
const CONTROL_EXCEPT_NEWLINE = /(?!\n)[\p{Cc}\u2028\u2029]/u;

export function isWellFormed(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/** Length in Unicode code points (an emoji counts once). */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

/** The first `max` code points of `text`; never splits a surrogate pair. */
export function clampCodePoints(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}

const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, "g");
const CONTROLS = new RegExp(CONTROL.source, "gu");

/**
 * Turns free text (a manual note, a term name) into a default line description that always
 * passes `validateLineDescription`: lone surrogates become U+FFFD, control characters
 * (including newlines) become spaces, whitespace runs collapse, and the result is clamped to
 * 120 code points. Returns `fallback` when nothing printable is left.
 */
export function toLineDescription(text: string, fallback: string): string {
  const cleaned = text
    .replace(LONE_SURROGATES, "\uFFFD")
    .replace(CONTROLS, " ")
    .replace(/\s+/g, " ")
    .trim();
  const clamped = clampCodePoints(cleaned, MAX_LINE_DESCRIPTION).trimEnd();
  return clamped === "" ? fallback : clamped;
}

/** 1–80 code points after trimming, well-formed, no control characters. Throws `invalid_payer`. */
export function validatePayerName(name: string): string {
  const trimmed = name.trim();
  const length = codePointLength(trimmed);
  if (length < 1 || length > MAX_PAYER_NAME || !isWellFormed(trimmed) || CONTROL.test(trimmed)) {
    throw new ReceiptError("invalid_payer", "payer name must be 1–80 plain characters");
  }
  return trimmed;
}

/**
 * Optional; at most 160 code points and 3 lines after trimming (`\r\n` / `\r` become `\n`,
 * the only control character allowed). Null when blank. Throws `invalid_payer`.
 */
export function validateAddress(address: string | null | undefined): string | null {
  const trimmed = (address ?? "").replace(/\r\n?/g, "\n").trim();
  if (trimmed === "") return null;
  if (
    codePointLength(trimmed) > MAX_ADDRESS ||
    trimmed.split("\n").length > MAX_ADDRESS_LINES ||
    !isWellFormed(trimmed) ||
    CONTROL_EXCEPT_NEWLINE.test(trimmed)
  ) {
    throw new ReceiptError("invalid_payer", "address must be at most 160 characters and 3 lines");
  }
  return trimmed;
}

/** 1–120 code points after trimming, well-formed, no control characters. Throws `invalid_lines`. */
export function validateLineDescription(text: string): string {
  const trimmed = text.trim();
  const length = codePointLength(trimmed);
  if (
    length < 1 ||
    length > MAX_LINE_DESCRIPTION ||
    !isWellFormed(trimmed) ||
    CONTROL.test(trimmed)
  ) {
    throw new ReceiptError("invalid_lines", "a line description must be 1–120 plain characters");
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
