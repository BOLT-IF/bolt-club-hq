import { describe, expect, it } from "vitest";

import { canonicalJson, previewHash } from "./hash";
import { buildStatement, statementHash } from "./statement";
import { FALL_2026, SPRING_2027, baseContext, input, makeLedger } from "./test-fixtures";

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
  const lines = [
    { description: "Terminsavgift", unitPriceSek: 1200, quantity: 1, sumSek: 1200 },
    { description: "Terminsavgift", unitPriceSek: 120, quantity: 2, sumSek: 240 },
  ];
  const base = { ref, periodLabel: "Vårtermin 2027", entries, lines };

  it("is a 64-char hex sha256 and stable under entry order", async () => {
    const a = await previewHash(base);
    const b = await previewHash({ ...base, entries: [...entries].reverse() });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it("changes when an amount changes, an entry is added, or the period changes", async () => {
    const h = await previewHash(base);
    const changed = entries.map((e) =>
      e.ledgerEntryId === "e002" ? { ...e, receiptableSek: 100 } : e,
    );
    expect(await previewHash({ ...base, entries: changed })).not.toBe(h);
    expect(
      await previewHash({
        ...base,
        entries: [...entries, { ledgerEntryId: "e004", receiptableSek: 120 }],
      }),
    ).not.toBe(h);
    expect(await previewHash({ ...base, ref: { kind: "club_year", key: "2026" } })).not.toBe(h);
  });

  it("covers the label and the line layout: order, descriptions and quantities", async () => {
    const h = await previewHash(base);
    expect(await previewHash({ ...base, periodLabel: "VT 2027" })).not.toBe(h);
    expect(await previewHash({ ...base, lines: [...lines].reverse() })).not.toBe(h);
    const relabelled = lines.map((l, i) => (i === 0 ? { ...l, description: "Annat" } : l));
    expect(await previewHash({ ...base, lines: relabelled })).not.toBe(h);
    const split = [
      lines[0]!,
      { ...lines[1]!, quantity: 1, sumSek: 120 },
      { ...lines[1]!, quantity: 1, sumSek: 120 },
    ];
    expect(await previewHash({ ...base, lines: split })).not.toBe(h);
  });

  it("moving a term's dates so lines regroup changes the statement hash", async () => {
    // A one-off event on 2027-01-05 sits in no term, so on the club-year statement it is a
    // separate "Badmintonspel" line; moving Spring 2027's start to 2027-01-01 merges it.
    const ctx = baseContext({
      events: [
        { id: "ev-vt27", seriesId: "s-vt27", startsAt: Date.parse("2027-02-10T17:00:00Z") },
        { id: "ev-jan", seriesId: null, startsAt: Date.parse("2027-01-05T17:00:00Z") },
      ],
    });
    const L = makeLedger();
    L.charge("adhoc", 120, "2027-01-05T19:00:00Z", { eventId: "ev-jan" });
    L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(240, "2027-02-11T10:00:00Z");
    const clubYear = { kind: "club_year" as const, key: "2026" };

    const before = buildStatement(input(L.rows, ctx), clubYear);
    const moved = {
      ...ctx,
      terms: ctx.terms.map((t) => (t.id === SPRING_2027.id ? { ...t, startsOn: "2027-01-01" } : t)),
    };
    const after = buildStatement(input(L.rows, moved), clubYear);
    // Same entries and amounts, different layout.
    expect(after.entries).toEqual(before.entries);
    expect(before.lines).toHaveLength(2);
    expect(after.lines).toHaveLength(1);
    expect(await statementHash(after)).not.toBe(await statementHash(before));
  });

  it("renaming a season-less term changes the statement hash", async () => {
    const ctx = baseContext({ terms: [{ ...FALL_2026, season: null }, SPRING_2027] });
    const L = makeLedger();
    L.charge("adhoc", 120, "2026-09-10T19:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2026-09-11T10:00:00Z");
    const term = { kind: "term" as const, key: FALL_2026.id };
    const before = buildStatement(input(L.rows, ctx), term);
    const renamed = {
      ...ctx,
      terms: ctx.terms.map((t) => (t.id === FALL_2026.id ? { ...t, name: "Höst 2026" } : t)),
    };
    const after = buildStatement(input(L.rows, renamed), term);
    expect(after.entries).toEqual(before.entries);
    expect(await statementHash(after)).not.toBe(await statementHash(before));
  });
});
