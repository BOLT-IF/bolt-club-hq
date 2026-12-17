import { describe, expect, it } from "vitest";

import { canonicalJson, previewHash } from "./hash";

describe("canonical JSON", () => {
  it("sorts object keys at every depth", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: "x" } })).toBe(
      '{"a":{"c":"x","d":[2,1]},"b":1}',
    );
  });
});

describe("previewHash (S12.1 test 10)", () => {
  const ref = { kind: "term" as const, key: "t-vt27" };
  const entries = [
    { ledgerEntryId: "e003", receiptableSek: 120 },
    { ledgerEntryId: "e001", receiptableSek: 1200 },
    { ledgerEntryId: "e002", receiptableSek: 120 },
  ];

  it("is a 64-char hex sha256 and stable under input order", async () => {
    const a = await previewHash(ref, entries);
    const b = await previewHash(ref, [...entries].reverse());
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it("changes when an amount changes, an entry is added, or the period changes", async () => {
    const base = await previewHash(ref, entries);
    const changed = entries.map((e) =>
      e.ledgerEntryId === "e002" ? { ...e, receiptableSek: 100 } : e,
    );
    expect(await previewHash(ref, changed)).not.toBe(base);
    expect(
      await previewHash(ref, [...entries, { ledgerEntryId: "e004", receiptableSek: 120 }]),
    ).not.toBe(base);
    expect(await previewHash({ kind: "club_year", key: "2026" }, entries)).not.toBe(base);
  });
});
