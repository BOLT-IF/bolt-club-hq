import { useEffect, useRef, useState } from "react";

import type { ReceiptLine } from "../../../domain/receipts/types";
import { BottomSheet, Button } from "../ui";
import { alreadyOnReceiptsText } from "./format";
import { Spinner } from "./icons";
import { LineEditor, isValidDescription } from "./LineEditor";
import { PayerFields, isPersonnummerOk, isValidName, type PayerValues } from "./PayerFields";
import { clearRememberedPayer, readRememberedPayer, writeRememberedPayer } from "./rememberedPayer";

import "./receipts.css";

export interface IssueReceiptValues {
  /** One description per line, trimmed, in the same order as `lines`. */
  readonly descriptions: readonly string[];
  readonly payer: {
    readonly name: string;
    readonly address: string | null;
    readonly personnummer: string | null;
  };
}

export interface IssueReceiptSheetProps {
  readonly open: boolean;
  readonly mode: "issue" | "reissue";
  /** English period label for the title, e.g. "Spring 2027". */
  readonly periodLabel: string;
  /** Required in reissue mode: the receipt being fixed, e.g. "20270004". */
  readonly receiptNumber?: string;
  readonly lines: readonly ReceiptLine[];
  readonly alreadyOnReceipts?: readonly { readonly number: string; readonly count: number }[];
  /** Name is prefilled from `payerDefaults`. In reissue mode address and personnummer come from the snapshot. */
  readonly initialPayer: {
    readonly name: string;
    readonly address?: string | null;
    readonly personnummer?: string | null;
  };
  /** The S12.1 validator, injected by the screen. */
  readonly validatePersonnummer: (raw: string) => boolean;
  /** Resolve = issued; reject (with a message) = failed. The sheet stays open with every value intact. */
  readonly onSubmit: (values: IssueReceiptValues) => void | Promise<void>;
  readonly onClose: () => void;
  /** Error from the caller, shown in the footer banner. */
  readonly error?: string | null;
  /**
   * Whether to read and write this device's remembered address/personnummer. Defaults to true.
   * Pass false when an admin issues for someone else: no toggle, no prefill, no storage access.
   */
  readonly rememberPayer?: boolean;
}

const lineKey = (line: ReceiptLine): string => `${line.description}|${String(line.unitPriceSek)}`;

function errorMessage(reason: unknown): string {
  return reason instanceof Error && reason.message !== ""
    ? reason.message
    : "Couldn't issue the receipt";
}

/**
 * Issue or reissue sheet (§8.1 C). Mounted only while open, so every opening starts fresh.
 * It never fetches: the screen passes the preview lines and handles `onSubmit`.
 */
export function IssueReceiptSheet(props: IssueReceiptSheetProps) {
  if (!props.open) return null;
  return <IssueReceiptForm {...props} />;
}

function IssueReceiptForm({
  mode,
  periodLabel,
  receiptNumber,
  lines,
  alreadyOnReceipts = [],
  initialPayer,
  validatePersonnummer,
  onSubmit,
  onClose,
  error = null,
  rememberPayer = true,
}: IssueReceiptSheetProps) {
  const reissue = mode === "reissue";

  const [payer, setPayer] = useState<PayerValues>(() => {
    const remembered = !reissue && rememberPayer ? readRememberedPayer() : null;
    return {
      name: initialPayer.name,
      address: initialPayer.address ?? remembered?.address ?? "",
      personnummer: initialPayer.personnummer ?? remembered?.personnummer ?? "",
    };
  });
  // Only lines the user actually edited are stored, keyed by their generated text and unit price,
  // so a refreshed preview (stale hash) keeps the wording they typed.
  const [edits, setEdits] = useState<Readonly<Record<string, string>>>({});
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const inFlight = useRef(false);
  const pnrRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const descriptions = lines.map((line) => edits[lineKey(line)] ?? line.description);
  const formValid = isValidName(payer.name) && descriptions.every(isValidDescription);
  const shownError = error ?? submitError;
  const note = alreadyOnReceiptsText(alreadyOnReceipts);

  async function submit() {
    if (inFlight.current || !formValid) return;
    if (!isPersonnummerOk(payer.personnummer, validatePersonnummer)) {
      setShowErrors(true);
      pnrRef.current?.focus();
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setSubmitError(null);
    const address = payer.address.trim();
    const personnummer = payer.personnummer.trim();
    try {
      await onSubmit({
        descriptions: descriptions.map((d) => d.trim()),
        payer: {
          name: payer.name.trim(),
          address: address === "" ? null : address,
          personnummer: personnummer === "" ? null : personnummer,
        },
      });
      if (rememberPayer) {
        if (remember) writeRememberedPayer({ address, personnummer });
        else clearRememberedPayer();
      }
    } catch (reason) {
      if (mounted.current) setSubmitError(errorMessage(reason));
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const label = reissue ? "Reissue Receipt" : "Issue Receipt";
  const title = reissue
    ? `Fix Receipt ${receiptNumber ?? ""}`.trim()
    : `Receipt for ${periodLabel}`;

  const footer = (
    <div className="bcq-rcpt-footer">
      {shownError !== null ? (
        <div className="bcq-rcpt-banner bcq-rcpt-banner--error" role="alert">
          <p className="bcq-rcpt-banner__text">{shownError}</p>
          <Button
            variant="tonal"
            disabled={busy}
            onClick={() => {
              void submit();
            }}
          >
            Try Again
          </Button>
        </div>
      ) : null}
      <Button
        variant="primary"
        block
        disabled={!formValid || busy}
        aria-busy={busy ? "true" : undefined}
        onClick={() => {
          void submit();
        }}
      >
        {busy ? <Spinner /> : null}
        {label}
      </Button>
    </div>
  );

  return (
    <BottomSheet open title={title} onClose={onClose} footer={footer}>
      <div className="bcq-rcpt-sheet">
        <section className="bcq-rcpt-sheet__section" aria-labelledby="rcpt-items-heading">
          <h3 id="rcpt-items-heading" className="bcq-section-subheader">
            Items
          </h3>
          <LineEditor
            lines={lines}
            descriptions={descriptions}
            onChange={(index, value) => {
              const line = lines[index];
              if (line === undefined) return;
              setEdits((current) => ({ ...current, [lineKey(line)]: value }));
            }}
          />
          {note !== null ? <p className="bcq-rcpt-helper">{note}</p> : null}
        </section>

        <section className="bcq-rcpt-sheet__section" aria-labelledby="rcpt-payer-heading">
          <h3 id="rcpt-payer-heading" className="bcq-section-subheader">
            Payer
          </h3>
          <PayerFields
            values={payer}
            onChange={setPayer}
            validatePersonnummer={validatePersonnummer}
            showErrors={showErrors}
            personnummerRef={pnrRef}
            {...(rememberPayer ? { remember: { checked: remember, onChange: setRemember } } : {})}
          />
        </section>

        <p className="bcq-rcpt-helper">
          {reissue
            ? "You'll get a new receipt number. The old one is marked as replaced."
            : "Once issued, these items can't go on another receipt. You can fix details later by reissuing."}
        </p>
      </div>
    </BottomSheet>
  );
}
