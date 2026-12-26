import { useId, useLayoutEffect, useRef } from "react";

import type { ReceiptLine } from "../../../domain/receipts/types";
import { MAX_LINE_DESCRIPTION as MAX_DESCRIPTION } from "../../../domain/receipts/validation";
import { formatKr } from "./format";

import "./receipts.css";

export { MAX_DESCRIPTION };
const COUNTER_FROM = 100;

/**
 * Occurrence-disambiguated keys so identical lines never collide, while a `preview_stale`
 * refresh that changes a line's amount or quantity keeps any admin wording edits attached.
 */
export function lineKeys(lines: readonly ReceiptLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const base = line.description;
    const occ = seen.get(base) ?? 0;
    seen.set(base, occ + 1);
    return `${base}#${String(occ)}`;
  });
}

export interface LineEditorProps {
  readonly lines: readonly ReceiptLine[];
  /** One description per line, same order as `lines`. Ignored when `readOnly` is true. */
  readonly descriptions: readonly string[];
  readonly onChange: (index: number, description: string) => void;
  /** Render lines read-only (member issue/reissue); amounts and descriptions are locked. */
  readonly readOnly?: boolean;
}

/** `1 181 kr` for single-item lines, or `120 kr × 9 = 1 080 kr` when quantity ≠ 1. */
export function lineCalculation(line: ReceiptLine): string {
  if (line.quantity === 1) return formatKr(line.sumSek);
  return `${formatKr(line.unitPriceSek)} × ${String(line.quantity)} = ${formatKr(line.sumSek)}`;
}

export function isValidDescription(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= MAX_DESCRIPTION;
}

/** Descriptions are single-line on the PDF, so any newline (typed or pasted) becomes a space. */
export function singleLine(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, " ");
}

interface DescriptionFieldProps {
  readonly id: string;
  readonly value: string;
  readonly invalid: boolean;
  readonly describedBy: string | undefined;
  readonly onChange: (value: string) => void;
}

function measureHeight(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  if (el.scrollHeight > 0) {
    // scrollHeight excludes the border; the box is border-box.
    el.style.height = `${String(el.scrollHeight + (el.offsetHeight - el.clientHeight))}px`;
  }
}

/**
 * Auto-growing textarea (1 row, up to 3 via CSS max-height) so a long description such as
 * "Terminsavgift för badmintonspel, Vårtermin 2027" stays fully visible while editing.
 */
function DescriptionField({ id, value, invalid, describedBy, onChange }: DescriptionFieldProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measureHeight(el);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      measureHeight(el);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [value]);
  return (
    <textarea
      id={id}
      ref={ref}
      rows={1}
      className="bcq-rcpt-input bcq-rcpt-desc"
      value={value}
      maxLength={MAX_DESCRIPTION}
      autoComplete="off"
      enterKeyHint="done"
      spellCheck
      aria-invalid={invalid ? "true" : undefined}
      aria-describedby={describedBy}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
      }}
      onChange={(event) => {
        onChange(singleLine(event.target.value));
      }}
    />
  );
}

/**
 * One white card per receipt line: an editable description and a read-only calculation.
 * Amounts are never editable (D18); only the wording is.
 */
export function LineEditor({ lines, descriptions, onChange, readOnly = false }: LineEditorProps) {
  const uid = useId();
  const keys = lineKeys(lines);
  const total = lines.reduce((sum, line) => sum + line.sumSek, 0);
  if (readOnly) {
    return (
      <div className="bcq-card bcq-rcpt-lines-readonly">
        <ul className="bcq-rcpt-lines-readonly__list">
          {lines.map((line, index) => (
            <li key={keys[index]} className="bcq-rcpt-lines-readonly__item">
              <span className="bcq-rcpt-lines-readonly__desc">{line.description}</span>
              <span className="bcq-rcpt-line__calc bcq-rcpt-money">{lineCalculation(line)}</span>
            </li>
          ))}
        </ul>
        <div className="bcq-rcpt-total">
          <span>Total</span>
          <span className="bcq-rcpt-money">{formatKr(total)}</span>
        </div>
      </div>
    );
  }
  return (
    <div className="bcq-rcpt-lines">
      <ul className="bcq-rcpt-lines__list">
        {lines.map((line, index) => {
          const value = descriptions[index] ?? line.description;
          const tooLong = value.length > MAX_DESCRIPTION;
          const empty = value.trim().length === 0;
          const invalid = tooLong || empty;
          const inputId = `${uid}-line-${String(index)}`;
          const counterId = `${inputId}-count`;
          const errorId = `${inputId}-error`;
          const showCounter = value.length > COUNTER_FROM;
          const describedBy = [empty ? errorId : null, showCounter ? counterId : null]
            .filter(Boolean)
            .join(" ");
          return (
            <li key={keys[index]} className="bcq-card bcq-rcpt-line">
              <label className="bcq-visually-hidden" htmlFor={inputId}>
                {`Line ${String(index + 1)} Description`}
              </label>
              <DescriptionField
                id={inputId}
                value={value}
                invalid={invalid}
                describedBy={describedBy || undefined}
                onChange={(next) => {
                  onChange(index, next);
                }}
              />
              {empty ? (
                <p id={errorId} className="bcq-rcpt-error" role="alert">
                  Enter an item description.
                </p>
              ) : null}
              <div className="bcq-rcpt-line__foot">
                <span className="bcq-rcpt-line__calc bcq-rcpt-money">{lineCalculation(line)}</span>
                {showCounter ? (
                  <span
                    id={counterId}
                    className={`bcq-rcpt-counter${tooLong ? " bcq-rcpt-counter--over" : ""}`}
                  >{`${String(value.length)}/${String(MAX_DESCRIPTION)}`}</span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="bcq-rcpt-total">
        <span>Total</span>
        <span className="bcq-rcpt-money">{formatKr(total)}</span>
      </div>
    </div>
  );
}
