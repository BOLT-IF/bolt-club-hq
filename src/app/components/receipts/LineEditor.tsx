import type { ReceiptLine } from "../../../domain/receipts/types";
import { formatKr } from "./format";

import "./receipts.css";

export const MAX_DESCRIPTION = 120;
const COUNTER_FROM = 100;

export interface LineEditorProps {
  readonly lines: readonly ReceiptLine[];
  /** One description per line, same order as `lines`. */
  readonly descriptions: readonly string[];
  readonly onChange: (index: number, description: string) => void;
}

/** `120 kr × 9 = 1 080 kr`, with plain spaces so it reads the same everywhere. */
export function lineCalculation(line: ReceiptLine): string {
  return `${formatKr(line.unitPriceSek)} × ${String(line.quantity)} = ${formatKr(line.sumSek)}`;
}

export function isValidDescription(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= MAX_DESCRIPTION;
}

/**
 * One white card per receipt line: an editable description and a read-only calculation.
 * Amounts are never editable (D18); only the wording is.
 */
export function LineEditor({ lines, descriptions, onChange }: LineEditorProps) {
  const total = lines.reduce((sum, line) => sum + line.sumSek, 0);
  return (
    <div className="bcq-rcpt-lines">
      <ul className="bcq-rcpt-lines__list">
        {lines.map((line, index) => {
          const value = descriptions[index] ?? line.description;
          const tooLong = value.length > MAX_DESCRIPTION;
          const invalid = tooLong || value.trim().length === 0;
          const inputId = `rcpt-line-${String(index)}`;
          const counterId = `${inputId}-count`;
          const showCounter = value.length > COUNTER_FROM;
          return (
            <li
              key={`${line.description}|${String(line.unitPriceSek)}`}
              className="bcq-card bcq-rcpt-line"
            >
              <label className="bcq-visually-hidden" htmlFor={inputId}>
                {`Line ${String(index + 1)} Description`}
              </label>
              <input
                id={inputId}
                type="text"
                className="bcq-rcpt-input"
                value={value}
                maxLength={MAX_DESCRIPTION}
                autoComplete="off"
                aria-invalid={invalid ? "true" : undefined}
                aria-describedby={showCounter ? counterId : undefined}
                onChange={(event) => {
                  onChange(index, event.target.value);
                }}
              />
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
