import type { ReceiptSnapshot } from "../../../domain/receipts/types";
import { fetchAsset, type AssetLoader } from "./assets";
import { isReceiptPrintable } from "./charset";
import { ReceiptPdfError } from "./errors";
import { LAYOUTS } from "./layouts";

export interface DrawOptions {
  /** Where layout assets come from. Defaults to `fetch('/receipts/...')`; Node tests read `public/`. */
  loadAssets?: AssetLoader;
}

/**
 * Draws one receipt (plan §7.2) with the layout it was issued with (D22). The same snapshot
 * always gives byte-identical output. pdf-lib and fontkit are loaded lazily by the layout.
 */
export async function drawReceiptPdf(
  snapshot: ReceiptSnapshot,
  options: DrawOptions = {},
): Promise<Uint8Array> {
  // ⚑4: only active receipts are ever drawn (the type says so; a stale cache might not).
  if ((snapshot.status as string) !== "active") throw new ReceiptPdfError("receipt_not_active");
  if (!Object.hasOwn(LAYOUTS, snapshot.layoutVersion)) {
    throw new ReceiptPdfError("unknown_layout_version");
  }
  const layout = LAYOUTS[snapshot.layoutVersion];
  if (!layout) throw new ReceiptPdfError("unknown_layout_version");
  // Defence in depth: the API validates text up front, but a glyph the font lacks would print
  // as a blank box on a legal document, so never draw it. Only `payer.address` may contain `\n`.
  if (
    !isReceiptPrintable(snapshot.payer.address ?? "") ||
    singleLineText(snapshot).some((t) => !isReceiptPrintable(t) || /\n/.test(t))
  ) {
    throw new ReceiptPdfError("unprintable_text");
  }
  return layout(snapshot, options.loadAssets ?? fetchAsset);
}

/** Every single-line string a layout may print (`payer.address` is checked separately). */
function singleLineText(s: ReceiptSnapshot): string[] {
  const { payer, recipient: r } = s;
  return [
    s.number,
    s.issuedOn,
    s.periodLabel,
    payer.name,
    payer.personnummer ?? "",
    r.orgName,
    r.orgNr,
    r.addressLine1,
    r.addressLine2,
    r.email,
    r.reference,
    ...s.lines.map((l) => l.description),
  ];
}
