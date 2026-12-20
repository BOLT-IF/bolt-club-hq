import type { ReceiptListItem } from "../../../domain/receipts/types";
import { ChevronRightIcon } from "../ui";
import { cx } from "../../lib/cx";
import { formatIssuedDate, formatKr, periodLabelForUi } from "./format";
import { StatusPill } from "./StatusPill";

import "./receipts.css";

export interface ReceiptRowProps {
  readonly item: ReceiptListItem;
  /** Active receipts open their own Receipt sheet. */
  readonly onOpen: (id: string) => void;
  /** A replaced receipt's row opens the NEW receipt (⚑4). */
  readonly onOpenReplacement: (id: string) => void;
  /** True while this row's receipt snapshot is being fetched. */
  readonly busy?: boolean;
}

/**
 * One receipt row. Active rows are tappable. Past rows are status only, with no total and no
 * download (⚑4): a replaced row opens its replacement, a voided row is inert with no chevron.
 */
export function ReceiptRow({ item, onOpen, onOpenReplacement, busy = false }: ReceiptRowProps) {
  if (item.status === "active") {
    return (
      <li className="bcq-grouped-item">
        <button
          type="button"
          className={cx("bcq-grouped-row", "bcq-rcpt-row", busy && "bcq-rcpt-row--busy")}
          disabled={busy}
          aria-busy={busy ? "true" : undefined}
          onClick={() => {
            onOpen(item.id);
          }}
        >
          <span className="bcq-grouped-row__content">
            <span className="bcq-rcpt-row__title">
              <span className="bcq-rcpt-num">{item.number}</span>
              {item.needsReview ? <StatusPill status="needs_review" /> : null}
            </span>
            <span className="bcq-rcpt-row__period">{periodLabelForUi(item.periodLabel)}</span>
            <span className="bcq-grouped-row__subtitle">
              {"Issued "}
              <time dateTime={item.issuedOn} className="bcq-rcpt-money">
                {formatIssuedDate(item.issuedOn)}
              </time>
            </span>
          </span>
          <span className="bcq-grouped-row__trailing">
            <span className="bcq-rcpt-money bcq-rcpt-money--row">{formatKr(item.totalSek)}</span>
            <span className="bcq-grouped-row__chevron">
              <ChevronRightIcon />
            </span>
          </span>
        </button>
      </li>
    );
  }

  const replaced = item.status === "replaced";
  const replacementId = replaced ? item.replacedById : null;
  const trimmedReason = item.voidReason?.trim() ?? "";

  const content = (
    <span className="bcq-grouped-row__content">
      <span className="bcq-rcpt-row__title">
        <span className="bcq-rcpt-num bcq-rcpt-num--muted">{item.number}</span>
        <StatusPill status={item.status} />
      </span>
      <span className="bcq-grouped-row__subtitle">
        {replaced ? (
          item.replacedByNumber ? (
            <>
              {"Replaced by "}
              <span className="bcq-rcpt-num bcq-rcpt-num--muted">{item.replacedByNumber}</span>
            </>
          ) : (
            "Replaced"
          )
        ) : trimmedReason ? (
          `Voided: ${trimmedReason}`
        ) : (
          "Voided"
        )}
      </span>
    </span>
  );

  if (replacementId !== null) {
    return (
      <li className="bcq-grouped-item">
        <button
          type="button"
          className={cx("bcq-grouped-row", "bcq-rcpt-row", busy && "bcq-rcpt-row--busy")}
          disabled={busy}
          aria-busy={busy ? "true" : undefined}
          onClick={() => {
            onOpenReplacement(replacementId);
          }}
        >
          {content}
          <span className="bcq-grouped-row__trailing">
            <span className="bcq-grouped-row__chevron">
              <ChevronRightIcon />
            </span>
          </span>
        </button>
      </li>
    );
  }

  return (
    <li className="bcq-grouped-item">
      <div className={cx("bcq-grouped-row", "bcq-rcpt-row", "bcq-rcpt-row--inert")}>{content}</div>
    </li>
  );
}
