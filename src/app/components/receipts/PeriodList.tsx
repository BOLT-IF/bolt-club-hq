import type { ReceiptPeriodOption } from "../../../domain/receipts/types";
import { EmptyState, GroupedList } from "../ui";
import { formatKr, pluralItems } from "./format";
import { ReceiptIcon } from "./icons";

import "./receipts.css";

export interface PeriodListProps {
  readonly periods: readonly ReceiptPeriodOption[];
  readonly onSelect: (period: ReceiptPeriodOption) => void;
  /** Key (`${kind}:${key}`) of the period currently opening a preview. */
  readonly busyKey?: string | null;
}

function subtitleFor(period: ReceiptPeriodOption): string {
  if (period.availableCount === 0) {
    // A period can exist with only unpaid items: nothing to receipt yet, and nothing receipted either.
    if (period.alreadyOnReceipts.length === 0) return "Nothing ready yet";
    const numbers = period.alreadyOnReceipts.map((a) => a.number);
    const last = numbers[numbers.length - 1] ?? "";
    const joined = numbers.length === 1 ? last : `${numbers.slice(0, -1).join(", ")} and ${last}`;
    return `Already on ${numbers.length === 1 ? "receipt" : "receipts"} ${joined}`;
  }
  return `${pluralItems(period.availableCount)} · ${formatKr(period.availableSek)} ready`;
}

/** Periods the member can receipt. Only rows with something available are tappable (§8.1 B.1). */
export function PeriodList({ periods, onSelect, busyKey = null }: PeriodListProps) {
  if (periods.length === 0) {
    return <EmptyState title="No Paid Items Yet" icon={<ReceiptIcon />} />;
  }
  return (
    <ul className="bcq-grouped-card">
      {periods.map((period) => {
        const tappable = period.availableCount > 0;
        const key = `${period.ref.kind}:${period.ref.key}`;
        const busy = busyKey === key;
        return tappable ? (
          <GroupedList.Row
            key={key}
            label={period.label}
            subtitle={busy ? "Loading preview…" : subtitleFor(period)}
            chevron={!busy}
            {...(busy ? { className: "bcq-rcpt-row--busy" } : {})}
            onClick={() => {
              if (!busyKey) onSelect(period);
            }}
          />
        ) : (
          <GroupedList.Row
            key={key}
            label={period.label}
            subtitle={subtitleFor(period)}
            className="bcq-rcpt-muted"
          />
        );
      })}
    </ul>
  );
}
