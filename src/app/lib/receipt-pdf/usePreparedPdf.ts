import { useCallback, useEffect, useMemo, useState } from "react";

import type { ReceiptSnapshot } from "../../../domain/receipts/types";
import { drawReceiptPdf } from "./draw";
import { ReceiptPdfError } from "./errors";
import { receiptFilename } from "./filename";

export interface PreparedPdf {
  status: "preparing" | "ready" | "error";
  bytes: Uint8Array | null;
  errorCode: string | null;
  filename: string;
  retry: () => void;
}

type Outcome =
  | { token: string; status: "ready"; bytes: Uint8Array }
  | { token: string; status: "error"; errorCode: string | null };

/**
 * Pre-generates the PDF as soon as the receipt sheet opens (plan §7.4 point 4), so the Save
 * button can call `savePdf` synchronously inside the tap. Redraws only when the snapshot's
 * content changes, not on every new object identity.
 */
export function usePreparedPdf(snapshot: ReceiptSnapshot): PreparedPdf {
  const key = JSON.stringify(snapshot);
  const stable = useMemo(() => JSON.parse(key) as ReceiptSnapshot, [key]);
  const [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const token = `${String(attempt)}:${key}`;

  useEffect(() => {
    let current = true;
    drawReceiptPdf(stable).then(
      (bytes) => {
        if (current) setOutcome({ token, status: "ready", bytes });
      },
      (err: unknown) => {
        if (!current) return;
        const errorCode = err instanceof ReceiptPdfError ? err.code : null;
        if (!(err instanceof ReceiptPdfError)) {
          console.error("Failed to prepare receipt PDF", err instanceof Error ? err.name : "error");
        }
        setOutcome({ token, status: "error", errorCode });
      },
    );
    return () => {
      current = false;
    };
  }, [stable, token]);

  const filename = useMemo(() => receiptFilename(stable), [stable]);
  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  const done = outcome?.token === token ? outcome : null;
  return {
    status: done?.status ?? "preparing",
    bytes: done?.status === "ready" ? done.bytes : null,
    errorCode: done?.status === "error" ? done.errorCode : null,
    filename,
    retry,
  };
}
