/**
 * Period labels (plan §4.5): Swedish for the PDF (frozen onto the receipt), English for the
 * UI (`ReceiptPeriodOption.label`).
 */
import type { TermSeason } from "../club-fee";
import { indexContext, type ReceiptContext, type ReceiptTerm } from "./context";
import { ReceiptError } from "./errors";
import { RECEIPT_TEXT } from "./strings";
import type { ReceiptPeriodRef } from "./types";

const startYear = (term: ReceiptTerm): string => term.startsOn.slice(0, 4);

export function swedishSeason(season: TermSeason): string {
  return season === "fall" ? RECEIPT_TEXT.fallTerm : RECEIPT_TEXT.springTerm;
}

/** `Hösttermin 2026` / `Vårtermin 2027`, or `term.name` when the term has no season. */
export function termLabel(term: ReceiptTerm): string {
  return term.season === null ? term.name : `${swedishSeason(term.season)} ${startYear(term)}`;
}

/** `Fall 2026` / `Spring 2027`, or `term.name` when the term has no season. */
export function termLabelEnglish(term: ReceiptTerm): string {
  if (term.season === null) return term.name;
  return `${term.season === "fall" ? "Fall" : "Spring"} ${startYear(term)}`;
}

/** Historical overrides can give different terms the same printed season. */
export function termPickerLabel(term: ReceiptTerm, terms: readonly ReceiptTerm[]): string {
  const label = termLabelEnglish(term);
  const matches = terms.filter((t) => termLabelEnglish(t) === label);
  if (matches.length < 2) return label;
  const dated = `${label} (${term.startsOn} – ${term.endsOn})`;
  const same = matches
    .filter((t) => t.startsOn === term.startsOn && t.endsOn === term.endsOn)
    .map((t) => t.id)
    .sort();
  return same.length < 2 ? dated : `${dated} · ${String(same.indexOf(term.id) + 1)}`;
}

const shortNextYear = (year: number): string => String((year + 1) % 100).padStart(2, "0");

function termFor(ref: ReceiptPeriodRef, context: ReceiptContext): ReceiptTerm {
  const term = indexContext(context).terms.get(ref.key);
  if (!term) throw new ReceiptError("invalid_period", `unknown term ${ref.key}`);
  return term;
}

/** Swedish label frozen onto the receipt: `Vårtermin 2027`, `Verksamhetsår 2026/27`, `Kalenderår 2027`. */
export function periodLabel(ref: ReceiptPeriodRef, context: ReceiptContext): string {
  switch (ref.kind) {
    case "term":
      return termLabel(termFor(ref, context));
    case "club_year":
      return `${RECEIPT_TEXT.clubYear} ${ref.key}/${shortNextYear(Number(ref.key))}`;
    case "calendar_year":
      return `${RECEIPT_TEXT.calendarYear} ${ref.key}`;
  }
}

/** English UI label: `Spring 2027`, `Club Year 2026/27`, `2027`. */
export function periodLabelEnglish(ref: ReceiptPeriodRef, context: ReceiptContext): string {
  switch (ref.kind) {
    case "term":
      return termPickerLabel(termFor(ref, context), context.terms);
    case "club_year":
      return `Club Year ${ref.key}/${shortNextYear(Number(ref.key))}`;
    case "calendar_year":
      return ref.key;
  }
}

/**
 * Translates a frozen Swedish period label (`Vårtermin 2027`, `Verksamhetsår 2026/27`,
 * `Kalenderår 2027`) into English for UI and inbox notices; custom labels pass through.
 */
export function uiPeriodLabel(swedish: string): string {
  const match = /^(Vårtermin|Hösttermin|Verksamhetsår|Kalenderår) (.+)$/.exec(swedish);
  if (!match) return swedish;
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
