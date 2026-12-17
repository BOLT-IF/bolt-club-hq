/**
 * Canonical JSON and sha256 (plan §4.6 preview hash, §4.7 state hash). Uses Web Crypto
 * (`crypto.subtle`), available in Workers, browsers and Node ≥ 19, so these are async.
 */
import type { ReceiptLine, ReceiptPeriodRef } from "./types";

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

/** What a preview hash covers: the period, its frozen label, the entries and the line layout. */
export interface PreviewHashInput {
  ref: ReceiptPeriodRef;
  periodLabel: string;
  entries: readonly { ledgerEntryId: string; receiptableSek: number }[];
  /** The server's DEFAULT lines, in order (before the issuer edits descriptions). */
  lines: readonly ReceiptLine[];
}

/**
 * sha256 of `{ period: "kind:key", label, entries: [[entryId, receiptableSek], …] sorted by
 * id, lines: [[description, unitPriceSek, quantity], …] in order }`. Detects any change
 * between preview and issue (409 `preview_stale`), including term edits that regroup,
 * reorder or relabel lines, so edited descriptions always land on the lines they were typed for.
 */
export async function previewHash(input: PreviewHashInput): Promise<string> {
  const entries = input.entries
    .map((e): readonly [string, number] => [e.ledgerEntryId, e.receiptableSek])
    .sort(byFirst);
  const lines = input.lines.map((l): readonly [string, number, number] => [
    l.description,
    l.unitPriceSek,
    l.quantity,
  ]);
  return sha256Hex(
    canonicalJson({
      period: `${input.ref.kind}:${input.ref.key}`,
      label: input.periodLabel,
      entries,
      lines,
    }),
  );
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
