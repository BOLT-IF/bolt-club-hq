import type { ReceiptSnapshot } from "../../../../domain/receipts/types";
import { ReceiptSheet } from "../../../components/receipts";
import { useToast } from "../../../components/ui";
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
  const toast = useToast();
  const touch =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;

  const onSave = () => {
    if (!prepared.bytes) return;
    // Called synchronously inside the tap handler (iOS user-gesture rule, plan §7.4).
    void savePdf(prepared.bytes, prepared.filename).then(
      (outcome) => {
        if (outcome === "downloaded") toast.show("Saved", "success");
      },
      () => {
        toast.show("Couldn't save the PDF. Try again.", "danger");
      },
    );
  };

  return (
    <ReceiptSheet
      open
      receipt={receipt}
      touch={touch}
      pdf={{ status: prepared.status, onSave, onRetry: prepared.retry }}
      onFixDetails={onFixDetails}
      onClose={onClose}
    />
  );
}
