/**
 * Canonical JSON and sha256 (plan §4.6 preview hash, §4.7 state hash). Uses Web Crypto
 * (`crypto.subtle`), available in Workers, browsers and Node ≥ 19, so these are async.
 */
import type { ReceiptPeriodRef } from "./types";

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** JSON with object keys sorted at every depth. Arrays keep their order: sort them first. */
export function canonicalJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map((v: Json) => canonicalJson(v)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as { readonly [key: string]: Json };
    const body = Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key] ?? null)}`)
      .join(",");
    return `{${body}}`;
  }
  return JSON.stringify(value);
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const byFirst = (
  a: readonly [string, ...unknown[]],
  b: readonly [string, ...unknown[]],
): number => {
  const x = a[0];
  const y = b[0];
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * sha256 of `{ period: "kind:key", entries: [[entryId, receiptableSek], …] }` with entries
 * sorted by id. Detects ledger changes between preview and issue (409 `preview_stale`).
 */
export async function previewHash(
  ref: ReceiptPeriodRef,
  entries: readonly { ledgerEntryId: string; receiptableSek: number }[],
): Promise<string> {
  const pairs = entries
    .map((e): readonly [string, number] => [e.ledgerEntryId, e.receiptableSek])
    .sort(byFirst);
  return sha256Hex(canonicalJson({ period: `${ref.kind}:${ref.key}`, entries: pairs }));
}

/** sha256 of the sorted `[entryId, status, receiptableSek]` triples (plan §4.7). */
export async function stateHash(
  states: readonly { ledgerEntryId: string; status: string; receiptableSek: number }[],
): Promise<string> {
  const triples = states
    .map((s): readonly [string, string, number] => [s.ledgerEntryId, s.status, s.receiptableSek])
    .sort(byFirst);
  return sha256Hex(canonicalJson(triples));
}
