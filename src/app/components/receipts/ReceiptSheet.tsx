import type { ReactNode } from "react";

import type { AdminReceiptView, ReceiptSnapshot } from "../../../domain/receipts/types";
import { BottomSheet, Button } from "../ui";
import { formatIssuedDate, formatKr, maskPersonnummer, periodLabelForUi } from "./format";
import { DownloadIcon, PencilIcon, Spinner } from "./icons";
import { lineKeys } from "./LineEditor";
import { StatusPill } from "./StatusPill";

import "./receipts.css";

export interface ReceiptPdfState {
  readonly status: "preparing" | "ready" | "error";
  /** Machine code from `usePreparedPdf`. Permanent codes hide the futile Try Again button. */
  readonly errorCode?: string | null;
  /** Called synchronously from the tap handler (iOS user-gesture rule, plan §7.4). */
  readonly onSave: () => void;
  readonly onRetry: () => void;
  /** Inline feedback shown inside the sheet footer so toasts never stack over the footer. */
  readonly notice?: { readonly text: string; readonly tone: "success" | "danger" } | null;
}

const PERMANENT_PDF_ERRORS: Readonly<Record<string, string>> = {
  unprintable_text: "This receipt has text the PDF can't print.",
  unknown_layout_version: "This receipt needs a newer version of the app. Reload to update.",
  receipt_not_active: "This receipt is no longer active.",
};

/** Extras the admin register (§8.2 F) slots into the same sheet. */
export interface ReceiptSheetAdminSlot {
  /** Muted banner for replaced or voided receipts. */
  readonly banner?: ReactNode;
  /** Top-right of the sheet body, e.g. the `⋯` overflow button. */
  readonly headerAction?: ReactNode;
  /** Inside the summary card, e.g. `Issued by {name}`. */
  readonly summaryExtra?: ReactNode;
  /** After the summary card, e.g. the "Payments changed since issue" card. */
  readonly review?: ReactNode;
}

export interface ReceiptSheetProps {
  readonly open: boolean;
  readonly receipt: ReceiptSnapshot | AdminReceiptView;
  /** True on touch-primary devices: the button reads "Save PDF" instead of "Download PDF". */
  readonly touch: boolean;
  /** Absent for non-active receipts, which can never be downloaded (⚑4). */
  readonly pdf?: ReceiptPdfState;
  readonly needsReview?: boolean;
  /** Shown for active receipts only. */
  readonly onFixDetails?: () => void;
  readonly onClose: () => void;
  readonly adminSlot?: ReceiptSheetAdminSlot;
}

/** Receipt summary and PDF download (§8.1 D). Fully prop-driven; the screen owns `usePreparedPdf`. */
export function ReceiptSheet({
  open,
  receipt,
  touch,
  pdf,
  needsReview,
  onFixDetails,
  onClose,
  adminSlot,
}: ReceiptSheetProps) {
  const active = receipt.status === "active";
  const flagged = needsReview ?? ("needsReview" in receipt && receipt.needsReview);
  const showPdf = active && pdf !== undefined;
  const showFix = active && onFixDetails !== undefined;

  let footer: ReactNode;
  if (showPdf || showFix) {
    const preparing = pdf?.status === "preparing";
    const saveLabel = preparing ? "Preparing…" : touch ? "Save PDF" : "Download PDF";
    const notice = pdf?.notice ?? null;
    const permanentError = pdf?.errorCode ? PERMANENT_PDF_ERRORS[pdf.errorCode] : undefined;
    footer = (
      <div className="bcq-rcpt-footer">
        {pdf?.status === "error" ? (
          <div className="bcq-rcpt-banner bcq-rcpt-banner--error" role="alert">
            <p className="bcq-rcpt-banner__text">{permanentError ?? "Couldn't prepare the PDF"}</p>
            {permanentError === undefined ? (
              <Button variant="tonal" onClick={pdf.onRetry}>
                Try Again
              </Button>
            ) : null}
          </div>
        ) : notice !== null ? (
          <div
            className={`bcq-rcpt-banner bcq-rcpt-banner--${notice.tone === "success" ? "success" : "error"}`}
            role={notice.tone === "danger" ? "alert" : "status"}
          >
            <p className="bcq-rcpt-banner__text">{notice.text}</p>
          </div>
        ) : null}
        {pdf ? (
          <Button
            variant="primary"
            block
            disabled={pdf.status !== "ready"}
            onClick={() => {
              pdf.onSave();
            }}
          >
            {pdf.status === "ready" ? <DownloadIcon /> : null}
            {preparing ? <Spinner /> : null}
            {saveLabel}
          </Button>
        ) : null}
        {showFix ? (
          <Button variant="tonal" block onClick={onFixDetails}>
            <PencilIcon />
            Fix Details
          </Button>
        ) : null}
      </div>
    );
  }

  const keys = lineKeys(receipt.lines);

  return (
    <BottomSheet
      open={open}
      title={`Receipt ${receipt.number}`}
      onClose={onClose}
      {...(footer === undefined ? {} : { footer })}
    >
      <div className="bcq-rcpt-sheet">
        <div className="bcq-rcpt-sheet__head">
          <div className="bcq-rcpt-sheet__period">
            <span className="bcq-rcpt-sheet__period-label">
              {periodLabelForUi(receipt.periodLabel)}
            </span>
            {receipt.status !== "active" ? <StatusPill status={receipt.status} /> : null}
            {flagged && active ? <StatusPill status="needs_review" /> : null}
          </div>
          {adminSlot?.headerAction ?? null}
        </div>

        {adminSlot?.banner ?? null}

        <div className="bcq-card bcq-rcpt-summary">
          <dl className="bcq-rcpt-summary__facts">
            <div>
              <dt>Issued</dt>
              <dd>
                <time dateTime={receipt.issuedOn} className="bcq-rcpt-money">
                  {formatIssuedDate(receipt.issuedOn)}
                </time>
              </dd>
            </div>
            <div>
              <dt>Payer</dt>
              <dd>
                {receipt.payer.name}
                {receipt.payer.personnummer !== null ? (
                  <span className="bcq-rcpt-summary__mask">
                    {`Personnummer ending ${maskPersonnummer(receipt.payer.personnummer)}`}
                  </span>
                ) : null}
              </dd>
            </div>
          </dl>
          {adminSlot?.summaryExtra ?? null}
          <ul className="bcq-rcpt-summary__lines">
            {receipt.lines.map((line, index) => (
              <li key={keys[index]}>
                <span>{line.description}</span>
                <span className="bcq-rcpt-money">{formatKr(line.sumSek)}</span>
              </li>
            ))}
          </ul>
          <div className="bcq-rcpt-total">
            <span>Total</span>
            <span className="bcq-rcpt-money">{formatKr(receipt.totalSek)}</span>
          </div>
        </div>

        {adminSlot?.review ?? null}
      </div>
    </BottomSheet>
  );
}
