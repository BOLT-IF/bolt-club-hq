import { useEffect, useId, useRef, useState, type SyntheticEvent } from "react";

import { newIdempotencyKey } from "../../../../api/client";
import {
  IssueReceiptSheet,
  ReceiptSheet,
  periodLabelForUi,
  type IssueReceiptValues,
} from "../../../../components/receipts";
import {
  ActionSheet,
  BottomSheet,
  Button,
  ChevronRightIcon,
  OverflowButton,
  useToast,
} from "../../../../components/ui";
import { isTouchPrimary, savePdf } from "../../../../lib/receipt-pdf/savePdf";
import { usePreparedPdf } from "../../../../lib/receipt-pdf/usePreparedPdf";
import type { AdminReceiptView, ReceiptSnapshot } from "../../../../../domain/receipts/types";
import {
  describeAdminReceiptError,
  getReceiptErrorCode,
  isFinalRefusal,
  isNotActiveStatus,
  isValidPersonnummer,
  keepAdminReceipt,
  reissueAdminReceipt,
  voidAdminReceipt,
} from "./receiptsAdminApi";

import "./admin-receipts.css";

function EditIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
    </svg>
  );
}

function BanIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m4.9 4.9 14.2 14.2" />
    </svg>
  );
}

export interface AdminReceiptSheetProps {
  readonly open: boolean;
  readonly view: AdminReceiptView;
  readonly onClose: () => void;
  /** Called after keep/void/reissue (or 410) so the register refreshes; optional replacement/new id to open. */
  readonly onRefresh: (nextId?: string) => void | Promise<void>;
  /** Called when an admin taps a replaced receipt's "Replaced by ..." banner. */
  readonly onOpenReceipt: (id: string) => void;
}

function SummaryExtra({ view }: { readonly view: AdminReceiptView }) {
  return (
    <dl className="bcq-rcpt-summary__facts">
      {view.memberName !== view.payer.name ? (
        <div>
          <dt>Member</dt>
          <dd>{view.memberName}</dd>
        </div>
      ) : null}
      <div>
        <dt>Issued By</dt>
        <dd>{view.issuedByName}</dd>
      </div>
    </dl>
  );
}

/**
 * Admin receipt detail sheet (§8.2 F). Splits active vs non-active into separate components so
 * `usePreparedPdf` is never invoked for replaced or voided receipts (⚑4).
 */
export function AdminReceiptSheet(props: AdminReceiptSheetProps) {
  if (!props.open) return null;
  if (props.view.status !== "active") {
    return <InactiveAdminReceiptSheet {...props} />;
  }
  return <ActiveAdminReceiptSheet {...props} />;
}

function InactiveAdminReceiptSheet({ open, view, onClose, onOpenReceipt }: AdminReceiptSheetProps) {
  const trimmedVoidReason = view.voidReason?.trim() ?? "";
  const banner =
    view.status === "replaced" ? (
      view.replacedById && view.replacedByNumber ? (
        <button
          type="button"
          className="bcq-admin-rcpt-banner bcq-admin-rcpt-banner--link"
          onClick={() => {
            onOpenReceipt(view.replacedById as string);
          }}
        >
          <span>
            {"Replaced by "}
            <span className="bcq-rcpt-num">{view.replacedByNumber}</span>
          </span>
          <ChevronRightIcon />
        </button>
      ) : (
        <div className="bcq-admin-rcpt-banner">Replaced</div>
      )
    ) : (
      <div className="bcq-admin-rcpt-banner">
        {trimmedVoidReason ? `Voided: ${trimmedVoidReason}` : "Voided"}
      </div>
    );

  return (
    <ReceiptSheet
      open={open}
      receipt={view}
      touch={isTouchPrimary()}
      onClose={onClose}
      adminSlot={{
        banner,
        summaryExtra: <SummaryExtra view={view} />,
      }}
    />
  );
}

function ActiveAdminReceiptSheet({ open, view, onClose, onRefresh }: AdminReceiptSheetProps) {
  const toast = useToast();
  const voidFormId = useId();
  const voidReasonId = useId();
  const voidErrorId = `${voidFormId}-reason-error`;
  const voidCounterId = `${voidFormId}-reason-count`;
  const [menuOpen, setMenuOpen] = useState(false);
  const [reissueOpen, setReissueOpen] = useState(false);
  const [reissueKey, setReissueKey] = useState(newIdempotencyKey);
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidKey, setVoidKey] = useState(newIdempotencyKey);
  const [voidReason, setVoidReason] = useState("");
  const [voidError, setVoidError] = useState<string | null>(null);
  const [voidBusy, setVoidBusy] = useState(false);
  const [keepKey, setKeepKey] = useState(newIdempotencyKey);
  const [keepBusy, setKeepBusy] = useState(false);
  const [pdfNotice, setPdfNotice] = useState<{
    readonly text: string;
    readonly tone: "success" | "danger";
  } | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    },
    [],
  );

  const showPdfNotice = (text: string, tone: "success" | "danger") => {
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    setPdfNotice({ text, tone });
    noticeTimerRef.current = setTimeout(() => {
      setPdfNotice(null);
    }, 4000);
  };

  const snapshot: ReceiptSnapshot = {
    id: view.id,
    number: view.number,
    issuedOn: view.issuedOn,
    periodLabel: view.periodLabel,
    payer: view.payer,
    recipient: view.recipient,
    lines: view.lines,
    totalSek: view.totalSek,
    layoutVersion: view.layoutVersion,
    status: "active",
  };
  const prepared = usePreparedPdf(snapshot);

  const openVoidSheet = () => {
    setVoidKey(newIdempotencyKey());
    setVoidReason("");
    setVoidError(null);
    setVoidOpen(true);
  };

  const openReissueSheet = () => {
    setReissueKey(newIdempotencyKey());
    setReissueOpen(true);
  };

  const hasOverCash = view.reviewDetail.some((d) => d.entryId === "over_cash");

  const handleKeep = async () => {
    if (keepBusy || hasOverCash || !view.stateHash) return;
    setKeepBusy(true);
    try {
      await keepAdminReceipt(view.id, view.stateHash, keepKey);
      toast.show("Marked as reviewed.", "success");
      setKeepKey(newIdempotencyKey());
      await onRefresh(view.id);
    } catch (error: unknown) {
      if (isFinalRefusal(error)) setKeepKey(newIdempotencyKey());
      const code = getReceiptErrorCode(error);
      toast.show(describeAdminReceiptError(error), "danger");
      if (isNotActiveStatus(error)) {
        onClose();
        await onRefresh();
      } else if (code === "over_cash" || code === "review_state_changed") {
        await onRefresh(view.id);
      }
    } finally {
      setKeepBusy(false);
    }
  };

  const handleReissueSubmit = async (values: IssueReceiptValues) => {
    try {
      const next = await reissueAdminReceipt(
        view.id,
        {
          payer: values.payer,
          lineDescriptions: values.descriptions,
        },
        reissueKey,
      );
      setReissueKey(newIdempotencyKey());
      setReissueOpen(false);
      toast.show(`Reissued as ${next.number}.`, "success");
      await onRefresh(next.id);
    } catch (error: unknown) {
      if (isNotActiveStatus(error)) {
        toast.show("This receipt is no longer valid.", "danger");
        setReissueOpen(false);
        onClose();
        await onRefresh();
        throw new Error("This receipt is no longer valid.", { cause: error });
      }
      if (isFinalRefusal(error)) setReissueKey(newIdempotencyKey());
      throw new Error(describeAdminReceiptError(error), { cause: error });
    }
  };

  const handleVoidSubmit = async (event: SyntheticEvent) => {
    event.preventDefault();
    const trimmed = voidReason.trim();
    if (trimmed === "") {
      setVoidError("A reason is required.");
      return;
    }
    if (voidBusy) return;
    setVoidBusy(true);
    setVoidError(null);
    try {
      await voidAdminReceipt(view.id, trimmed, voidKey);
      setVoidKey(newIdempotencyKey());
      setVoidOpen(false);
      toast.show(`Voided receipt ${view.number}.`, "success");
      await onRefresh(view.id);
    } catch (error: unknown) {
      if (isNotActiveStatus(error)) {
        toast.show("This receipt is no longer valid.", "danger");
        setVoidOpen(false);
        onClose();
        await onRefresh();
        return;
      }
      if (isFinalRefusal(error)) setVoidKey(newIdempotencyKey());
      setVoidError(describeAdminReceiptError(error));
    } finally {
      setVoidBusy(false);
    }
  };

  const reviewCard = view.needsReview ? (
    <div className="bcq-admin-rcpt-review" role="region" aria-label="Payments Changed Since Issue">
      <h3 className="bcq-admin-rcpt-review__title">Payments Changed Since Issue</h3>
      {view.reviewDetail.length > 0 ? (
        <ul className="bcq-admin-rcpt-review__list">
          {view.reviewDetail.map((d) => (
            <li key={d.entryId}>{`${d.label}: was ${d.was}, now ${d.now}`}</li>
          ))}
        </ul>
      ) : null}
      {hasOverCash ? (
        <p className="bcq-admin-rcpt-review__note">
          Receipts exceed cash paid, so this receipt can&apos;t be kept as is. Void a receipt first.
        </p>
      ) : null}
      <div className="bcq-admin-rcpt-pair">
        <Button
          variant="tonal"
          disabled={keepBusy || hasOverCash || !view.stateHash}
          onClick={() => {
            void handleKeep();
          }}
        >
          {keepBusy ? "Saving…" : "Keep As Is"}
        </Button>
        <Button variant="destructive-tonal" disabled={keepBusy} onClick={openVoidSheet}>
          Void
        </Button>
      </div>
    </div>
  ) : undefined;

  const trimmedReason = voidReason.trim();
  const showReasonCounter = voidReason.length >= 450;
  const voidDescribedBy = [voidError ? voidErrorId : null, showReasonCounter ? voidCounterId : null]
    .filter(Boolean)
    .join(" ");
  const sheetVisible = open && !menuOpen && !reissueOpen && !voidOpen;

  return (
    <>
      <ReceiptSheet
        open={sheetVisible}
        receipt={view}
        touch={isTouchPrimary()}
        onClose={onClose}
        pdf={{
          status: prepared.status,
          errorCode: prepared.errorCode,
          notice: pdfNotice,
          onSave: () => {
            if (!prepared.bytes) return;
            void savePdf(prepared.bytes, prepared.filename).then(
              (outcome) => {
                if (outcome === "downloaded") showPdfNotice("Saved", "success");
              },
              () => {
                showPdfNotice("Couldn't save the PDF. Try again.", "danger");
              },
            );
          },
          onRetry: prepared.retry,
        }}
        adminSlot={{
          headerAction: (
            <OverflowButton
              label="Receipt actions"
              onClick={() => {
                setMenuOpen(true);
              }}
            />
          ),
          summaryExtra: <SummaryExtra view={view} />,
          review: reviewCard,
        }}
      />

      <ActionSheet.Root
        open={open && menuOpen}
        title="Receipt Actions"
        onClose={() => {
          setMenuOpen(false);
        }}
      >
        <ActionSheet.Header
          title={`Receipt ${view.number}`}
          subtitle={`${view.memberName} · ${periodLabelForUi(view.periodLabel)}`}
        />
        <ActionSheet.Group>
          <ActionSheet.Item
            icon={<EditIcon />}
            onClick={() => {
              setMenuOpen(false);
              openReissueSheet();
            }}
          >
            Fix Details
          </ActionSheet.Item>
        </ActionSheet.Group>
        <ActionSheet.Divider />
        <ActionSheet.Group>
          <ActionSheet.Item
            icon={<BanIcon />}
            tone="destructive-tonal"
            onClick={() => {
              setMenuOpen(false);
              openVoidSheet();
            }}
          >
            Void Receipt
          </ActionSheet.Item>
        </ActionSheet.Group>
        <ActionSheet.Cancel
          onClick={() => {
            setMenuOpen(false);
          }}
        />
      </ActionSheet.Root>

      <IssueReceiptSheet
        open={open && reissueOpen}
        mode="reissue"
        periodLabel={periodLabelForUi(view.periodLabel)}
        receiptNumber={view.number}
        lines={view.lines}
        initialPayer={{
          name: view.payer.name,
          address: view.payer.address,
          personnummer: view.payer.personnummer,
        }}
        rememberPayer={false}
        validatePersonnummer={isValidPersonnummer}
        onSubmit={handleReissueSubmit}
        onClose={() => {
          setReissueOpen(false);
        }}
      />

      <BottomSheet
        open={open && voidOpen}
        title={`Void Receipt ${view.number}?`}
        onClose={() => {
          if (!voidBusy) setVoidOpen(false);
        }}
        footer={
          <div className="bcq-admin-rcpt-pair">
            <Button
              type="button"
              variant="tonal"
              disabled={voidBusy}
              onClick={() => {
                setVoidOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form={voidFormId}
              variant="destructive-solid"
              disabled={voidBusy || trimmedReason === ""}
            >
              {voidBusy ? "Voiding…" : "Void Receipt"}
            </Button>
          </div>
        }
      >
        <form
          id={voidFormId}
          className="bcq-admin-rcpt-void-form"
          noValidate
          onSubmit={(e) => void handleVoidSubmit(e)}
        >
          <div className="bcq-rcpt-field">
            <label className="bcq-rcpt-label" htmlFor={voidReasonId}>
              Reason
            </label>
            <textarea
              id={voidReasonId}
              className="bcq-admin-rcpt-textarea"
              maxLength={500}
              placeholder="Why is this receipt being voided?"
              value={voidReason}
              aria-invalid={voidError ? "true" : undefined}
              aria-describedby={voidDescribedBy || undefined}
              onChange={(e) => {
                setVoidReason(e.target.value);
                if (voidError) setVoidError(null);
              }}
            />
            {showReasonCounter ? (
              <div className="bcq-admin-rcpt-void-foot">
                <span id={voidCounterId} className="bcq-rcpt-counter">
                  {`${String(voidReason.length)}/500`}
                </span>
              </div>
            ) : null}
          </div>
          {voidError ? (
            <p id={voidErrorId} className="bcq-rcpt-error" role="alert">
              {voidError}
            </p>
          ) : null}
        </form>
      </BottomSheet>
    </>
  );
}
