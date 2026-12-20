import { useEffect, useRef, useState } from "react";

import type { ReceiptSnapshot } from "../../../../domain/receipts/types";
import { ReceiptSheet } from "../../../components/receipts";
import { savePdf } from "../../../lib/receipt-pdf/savePdf";
import { usePreparedPdf } from "../../../lib/receipt-pdf/usePreparedPdf";

export interface ActiveReceiptSheetProps {
  readonly receipt: ReceiptSnapshot;
  readonly onFixDetails: () => void;
  readonly onClose: () => void;
}

/**
 * Mounted only while an active receipt sheet is open, so `usePreparedPdf` (and therefore
 * `pdf-lib` / `fontkit`) never loads on the receipts list or `/money`.
 */
export function ActiveReceiptSheet({ receipt, onFixDetails, onClose }: ActiveReceiptSheetProps) {
  const prepared = usePreparedPdf(receipt);
  const [notice, setNotice] = useState<{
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

  const showNotice = (text: string, tone: "success" | "danger") => {
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    setNotice({ text, tone });
    noticeTimerRef.current = setTimeout(() => {
      setNotice(null);
    }, 4000);
  };

  const touch =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;

  const onSave = () => {
    if (!prepared.bytes) return;
    // Called synchronously inside the tap handler (iOS user-gesture rule, plan §7.4).
    void savePdf(prepared.bytes, prepared.filename).then(
      (outcome) => {
        if (outcome === "downloaded") showNotice("Saved", "success");
      },
      () => {
        showNotice("Couldn't save the PDF. Try again.", "danger");
      },
    );
  };

  return (
    <ReceiptSheet
      open
      receipt={receipt}
      touch={touch}
      pdf={{ status: prepared.status, onSave, onRetry: prepared.retry, notice }}
      onFixDetails={onFixDetails}
      onClose={onClose}
    />
  );
}
