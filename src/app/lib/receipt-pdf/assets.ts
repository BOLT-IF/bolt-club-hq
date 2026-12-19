import { ReceiptPdfError } from "./errors";

/**
 * The asset seam (plan §7.1). A layout asks for its files by path relative to `public/receipts/`
 * (e.g. `v1/logo.png`, so every path carries the layout version and a later version can never
 * overwrite an asset an older one uses, §7.5). Production fetches them over HTTP; Node tests
 * pass `loadAssetsFromDisk` from `test-support.ts` instead.
 */
export type AssetLoader = (path: string) => Promise<Uint8Array>;

const cache = new Map<string, Promise<Uint8Array>>();

/** Default loader: `fetch('/receipts/<path>')`, cached in memory for the session. */
export const fetchAsset: AssetLoader = (path) => {
  const hit = cache.get(path);
  if (hit) return hit;
  const pending = (async () => {
    const res = await fetch(`/receipts/${path}`);
    if (!res.ok) {
      throw new ReceiptPdfError("receipt_asset_unavailable", `${path} (${String(res.status)})`);
    }
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/html")) {
      throw new ReceiptPdfError("receipt_asset_unavailable", `${path} (unexpected text/html)`);
    }
    return new Uint8Array(await res.arrayBuffer());
  })();
  // A failed load must not be remembered, or "Try Again" could never succeed.
  pending.catch(() => cache.delete(path));
  cache.set(path, pending);
  return pending;
};
