import type { ReceiptExcludedSummary } from "../../../domain/receipts/types";
import { AppLink, ChevronRightIcon } from "../ui";
import { pluralItems } from "./format";
import { InfoIcon } from "./icons";

import "./receipts.css";

export interface ExcludedNoteProps {
  readonly excluded: ReceiptExcludedSummary;
  /** Where "Open Money" goes. */
  readonly moneyHref?: string;
  /** Hide the link when the note is already shown inside a member's ledger. */
  readonly hideMoneyLink?: boolean;
}

/**
 * Compact info card for charges that can't go on a receipt yet. Counts unpaid plus partly paid
 * items and shows no kronor figure: partly paid items have no meaningful amount (DECISIONS, S12.4).
 */
export function ExcludedNote({
  excluded,
  moneyHref = "/money",
  hideMoneyLink = false,
}: ExcludedNoteProps) {
  const count = excluded.unpaidCount + excluded.partlyPaidCount;
  if (count === 0) return null;
  const single = count === 1;
  return (
    <div className="bcq-rcpt-note">
      <span className="bcq-icon-badge bcq-icon-badge--amber" aria-hidden="true">
        <InfoIcon />
      </span>
      <div className="bcq-rcpt-note__body">
        <p className="bcq-rcpt-note__text">
          {`${pluralItems(count)} ${single ? "isn't" : "aren't"} fully paid yet, so ${single ? "it" : "they"} can't go on a receipt.`}
        </p>
        {hideMoneyLink ? null : (
          <AppLink href={moneyHref} className="bcq-chevron-link">
            Open Money
            <ChevronRightIcon />
          </AppLink>
        )}
      </div>
    </div>
  );
}
