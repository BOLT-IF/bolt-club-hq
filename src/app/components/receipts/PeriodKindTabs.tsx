import { useId } from "react";

import type { ReceiptPeriodKind } from "../../../domain/receipts/types";

import "./receipts.css";

const KINDS: readonly { readonly kind: ReceiptPeriodKind; readonly label: string }[] = [
  { kind: "term", label: "Term" },
  { kind: "club_year", label: "Club Year" },
  { kind: "calendar_year", label: "Calendar Year" },
];

export interface PeriodKindTabsProps {
  readonly value: ReceiptPeriodKind;
  readonly onChange: (kind: ReceiptPeriodKind) => void;
}

/** Segmented control (3 chips, 44px) for choosing what kind of period to receipt. */
export function PeriodKindTabs({ value, onChange }: PeriodKindTabsProps) {
  const name = useId();
  return (
    <div className="bcq-rcpt-seg" role="radiogroup" aria-label="Period Type">
      {KINDS.map(({ kind, label }) => (
        <label key={kind} className="bcq-rcpt-seg__label">
          <input
            type="radio"
            name={name}
            value={kind}
            checked={value === kind}
            onChange={() => {
              onChange(kind);
            }}
          />
          <span>{label}</span>
        </label>
      ))}
    </div>
  );
}
