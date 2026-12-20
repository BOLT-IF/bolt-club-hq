/**
 * Layout registry (plan §7.5): `layoutVersion` → drawing function. Released layouts are frozen;
 * a visual change is a new `vN.ts` plus an entry here, then a bump of `CURRENT_LAYOUT_VERSION`.
 */
import type { ReceiptSnapshot } from "../../../../domain/receipts/types";
import type { AssetLoader } from "../assets";
import { drawV1 } from "./v1";
import { drawV2 } from "./v2";

export type LayoutFn = (snapshot: ReceiptSnapshot, loadAsset: AssetLoader) => Promise<Uint8Array>;

export const LAYOUTS: Readonly<Record<number, LayoutFn>> = {
  1: drawV1,
  2: drawV2,
};
