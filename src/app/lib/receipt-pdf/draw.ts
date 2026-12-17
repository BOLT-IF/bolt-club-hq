import type { ReceiptSnapshot } from "../../../domain/receipts/types";
import { fetchAsset, type AssetLoader } from "./assets";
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
  return layout(snapshot, options.loadAssets ?? fetchAsset);
}
