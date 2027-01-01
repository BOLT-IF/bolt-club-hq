/**
 * The functions S12.5 calls directly: buildPreview, parsePeriodRef, applyLineDescriptions,
 * listPeriodOptions, plus the `excluded` / `alreadyOnReceipts` info and input guards.
 */
import { describe, expect, it } from "vitest";

import { chargeCovers } from "../ledger/itemize";
import { classifyCharges } from "./charges";
import { ReceiptError } from "./errors";
import { applyLineDescriptions } from "./lines";
import { listPeriodOptions } from "./options";
import { parsePeriodRef } from "./period";
import { buildPreview, buildStatement, statementHash } from "./statement";
import { FALL_2026, SPRING_2027, baseContext, input, makeLedger } from "./test-fixtures";
import { validateLineDescription } from "./validation";

function code(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof ReceiptError) return error.code;
    throw error;
  }
}

const VT27 = { kind: "term" as const, key: SPRING_2027.id };

/** Spring 2027: 2×120 adhoc and a 1200 pass paid; one 120 unpaid; one 120 partly paid. */
function springLedger() {
  const L = makeLedger();
  const a = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
  const b = L.charge("adhoc", 120, "2027-02-17T19:00:00Z", { eventId: "ev-vt27" });
  const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
  L.pay(1440, "2027-02-20T10:00:00Z");
  const partly = L.charge("adhoc", 120, "2027-03-03T19:00:00Z", { eventId: "ev-vt27" });
  L.pay(50, "2027-03-04T10:00:00Z");
  const unpaid = L.charge("adhoc", 120, "2027-03-10T19:00:00Z", { eventId: "ev-vt27" });
  return { L, a, b, pass, partly, unpaid };
}

describe("buildPreview", () => {
  it("returns the ReceiptPreview payload and the statement entries to insert", async () => {
    const { L, a, b, pass } = springLedger();
    const { preview, statement } = await buildPreview(input(L.rows), VT27, "Anna Andersson");
    expect(preview).toMatchObject({
      ref: VT27,
      periodLabel: "Vårtermin 2027",
      totalSek: 1440,
      payerDefaults: { name: "Anna Andersson" },
      alreadyOnReceipts: [],
      excluded: { unpaidCount: 1, partlyPaidCount: 1, unpaidSek: 70 + 120 },
    });
    expect(preview.lines).toEqual(statement.lines);
    expect(preview.previewHash).toBe(await statementHash(statement));
    expect(statement.entries.map((e) => e.ledgerEntryId).sort()).toEqual(
      [a.id, b.id, pass.id].sort(),
    );
  });

  it("throws nothing_to_receipt when no paid items are available", async () => {
    const L = makeLedger();
    L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    await expect(buildPreview(input(L.rows), VT27, "Anna")).rejects.toMatchObject({
      code: "nothing_to_receipt",
    });
  });

  it("everything already on a receipt → nothing_to_receipt, with alreadyOnReceipts filled", async () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(120, "2027-02-11T10:00:00Z");
    const data = input(L.rows, undefined, [{ ledgerEntryId: fee.id, receiptNumber: "20270004" }]);
    await expect(buildPreview(data, VT27, "Anna")).rejects.toMatchObject({
      code: "nothing_to_receipt",
    });
    expect(buildStatement(data, VT27).alreadyOnReceipts).toEqual([
      { number: "20270004", count: 1 },
    ]);
  });
});

describe("excluded and alreadyOnReceipts", () => {
  it("counts receipted entries per receipt number and leaves them off the new statement", () => {
    const { L, a, b } = springLedger();
    const data = input(L.rows, undefined, [
      { ledgerEntryId: b.id, receiptNumber: "20270009" },
      { ledgerEntryId: a.id, receiptNumber: "20270002" },
    ]);
    const s = buildStatement(data, VT27);
    expect(s.alreadyOnReceipts).toEqual([
      { number: "20270002", count: 1 },
      { number: "20270009", count: 1 },
    ]);
    expect(s.totalSek).toBe(1200);
  });

  it("calendar-year statements count unpaid charges in the year they were created", () => {
    const L = makeLedger();
    L.charge("adhoc", 120, "2026-12-15T19:00:00Z", { eventId: "ev-ht26" });
    L.charge("adhoc", 120, "2027-01-20T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(60, "2027-01-21T10:00:00Z");
    const y2026 = buildStatement(input(L.rows), { kind: "calendar_year", key: "2026" });
    const y2027 = buildStatement(input(L.rows), { kind: "calendar_year", key: "2027" });
    expect(y2026.excluded).toEqual({ unpaidCount: 0, unpaidSek: 60, partlyPaidCount: 1 });
    expect(y2027.excluded).toEqual({ unpaidCount: 1, unpaidSek: 120, partlyPaidCount: 0 });
  });
});

describe("parsePeriodRef", () => {
  const ctx = baseContext();
  it("accepts known terms and 4-digit calendar years", () => {
    expect(parsePeriodRef("term", SPRING_2027.id, ctx)).toEqual(VT27);
    expect(parsePeriodRef("calendar_year", "2027", ctx)).toEqual({
      kind: "calendar_year",
      key: "2027",
    });
  });

  it("throws invalid_period for club_year, unknown terms, bad years and bad kinds", () => {
    expect(code(() => parsePeriodRef("club_year", "2026", ctx))).toBe("invalid_period");
    expect(code(() => parsePeriodRef("term", "t-nope", ctx))).toBe("invalid_period");
    expect(code(() => parsePeriodRef("club_year", "26", ctx))).toBe("invalid_period");
    expect(code(() => parsePeriodRef("calendar_year", "2027 ", ctx))).toBe("invalid_period");
    expect(code(() => parsePeriodRef("month", "2027", ctx))).toBe("invalid_period");
  });
});

describe("applyLineDescriptions", () => {
  const lines = [
    { description: "A", unitPriceSek: 1200, quantity: 1, sumSek: 1200 },
    { description: "B", unitPriceSek: 120, quantity: 2, sumSek: 240 },
  ];
  it("replaces descriptions (trimmed) and keeps the server's amounts", () => {
    expect(applyLineDescriptions(lines, [" Pass VT27 ", "Drop-in"])).toEqual([
      { description: "Pass VT27", unitPriceSek: 1200, quantity: 1, sumSek: 1200 },
      { description: "Drop-in", unitPriceSek: 120, quantity: 2, sumSek: 240 },
    ]);
  });

  it("throws invalid_lines on a count mismatch or a text out of bounds", () => {
    expect(code(() => applyLineDescriptions(lines, ["only one"]))).toBe("invalid_lines");
    expect(code(() => applyLineDescriptions(lines, ["ok", " "]))).toBe("invalid_lines");
    expect(code(() => applyLineDescriptions(lines, ["ok", "x".repeat(121)]))).toBe("invalid_lines");
  });
});

describe("default descriptions always pass the validator (bulk issue sends them back)", () => {
  it("an 89-character season-less term name is clamped to 120 code points", () => {
    const name = `Träningsgrupp ${"🏸 Sollentuna ".repeat(5)}`.padEnd(89, "x").slice(0, 89);
    expect(name).toHaveLength(89);
    const ctx = baseContext({ terms: [{ ...FALL_2026, season: null, name }, SPRING_2027] });
    const L = makeLedger();
    L.charge("adhoc", 120, "2026-09-10T19:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2026-09-11T10:00:00Z");
    const s = buildStatement(input(L.rows, ctx), { kind: "term", key: FALL_2026.id });
    const description = s.lines[0]!.description;
    expect(Array.from(description).length).toBeLessThanOrEqual(120);
    expect(description.startsWith("Terminsavgift för badmintonspel, Träningsgrupp")).toBe(true);
    expect(
      applyLineDescriptions(
        s.lines,
        s.lines.map((l) => l.description),
      ),
    ).toEqual(s.lines);
  });

  it("a manual charge with emoji/newlines in its note still gets the clean term default", () => {
    const L = makeLedger();
    const note = `Racketsträngar\nnya ${"🏸".repeat(130)} \uD83D`;
    L.charge("manual", 300, "2027-03-01T10:00:00Z", { note });
    L.pay(300, "2027-03-02T10:00:00Z");
    const s = buildStatement(input(L.rows), VT27);
    const description = s.lines[0]!.description;
    expect(validateLineDescription(description)).toBe(description);
    expect(description).toBe("Terminsavgift för badmintonspel, Vårtermin 2027");
  });
});

describe("listPeriodOptions", () => {
  function multiPeriodLedger() {
    const L = makeLedger();
    L.charge("adhoc", 120, "2026-09-10T19:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2026-09-11T10:00:00Z");
    L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    L.pay(1200, "2027-01-16T10:00:00Z");
    L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    return L;
  }

  it("lists terms and calendar years (no club_year), newest first within each kind, with English labels", () => {
    const options = listPeriodOptions(input(multiPeriodLedger().rows));
    expect(options.map((o) => [o.ref.kind, o.ref.key, o.label])).toEqual([
      ["term", SPRING_2027.id, "Spring 2027"],
      ["term", FALL_2026.id, "Fall 2026"],
      ["calendar_year", "2027", "2027"],
      ["calendar_year", "2026", "2026"],
    ]);
    const spring = options[0]!;
    expect(spring).toMatchObject({
      availableCount: 1,
      availableSek: 1200,
      alreadyOnReceipts: [],
      excluded: { unpaidCount: 1, unpaidSek: 120, partlyPaidCount: 0 },
    });
  });

  it("distinguishes duplicate legacy term labels with dates in individual Kvitto options", () => {
    const data = input(multiPeriodLedger().rows);
    const legacy = {
      ...FALL_2026,
      startsOn: "2027-08-20",
      endsOn: "2027-12-10",
      season: "spring" as const,
    };
    const options = listPeriodOptions({
      ...data,
      context: { ...data.context, terms: [SPRING_2027, legacy] },
    });
    expect(options.find((o) => o.ref.key === legacy.id)?.label).toContain(legacy.startsOn);
    expect(options.find((o) => o.ref.key === SPRING_2027.id)?.label).toContain(
      SPRING_2027.startsOn,
    );
  });

  it("minYear drops periods that ended before it", () => {
    const options = listPeriodOptions(input(multiPeriodLedger().rows), { minYear: 2027 });
    expect(options.map((o) => `${o.ref.kind}:${o.ref.key}`)).toEqual([
      `term:${SPRING_2027.id}`,
      "calendar_year:2027",
    ]);
  });

  it("lists periods whose items are all receipted, but never waived-only or unpaid-only ones", () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2026-09-10T19:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2026-09-11T10:00:00Z");
    L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.adjust(-120, "2027-02-11T10:00:00Z", "waiver");
    L.charge("adhoc", 120, "2027-08-20T19:00:00Z", { eventId: "ev-ht26" }); // unpaid
    const options = listPeriodOptions(
      input(L.rows, undefined, [{ ledgerEntryId: fee.id, receiptNumber: "20260003" }]),
    );
    expect(options.map((o) => `${o.ref.kind}:${o.ref.key}`)).toEqual([
      `term:${FALL_2026.id}`,
      "calendar_year:2026",
    ]);
    expect(options[0]).toMatchObject({
      availableCount: 0,
      alreadyOnReceipts: [{ number: "20260003", count: 1 }],
    });
  });
});

describe("input guards and chargeCovers", () => {
  it("classifyCharges throws duplicate_row_id when two rows share an id", () => {
    const L = makeLedger();
    L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    const rows = [...L.rows, { ...L.rows[0]!, amountSek: 80 }];
    expect(code(() => classifyCharges(input(rows)))).toBe("duplicate_row_id");
  });

  it("chargeCovers reports allocated, non-cash and last cash instant per live debit", () => {
    const L = makeLedger();
    const a = L.charge("adhoc", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    const b = L.charge("adhoc", 200, "2027-02-11T19:00:00Z", { eventId: "ev-vt27" });
    const c = L.charge("adhoc", 100, "2027-02-12T19:00:00Z", { eventId: "ev-vt27" });
    L.adjust(-50, "2027-02-13T10:00:00Z", "waiver");
    const pay = L.pay(200, "2027-02-14T10:00:00Z");
    const reversed = L.charge("adhoc", 80, "2027-02-15T19:00:00Z", { eventId: "ev-vt27" });
    L.reverse(reversed, "2027-02-16T10:00:00Z");
    const covers = chargeCovers(L.rows);
    expect(covers.get(a.id)).toEqual({
      allocatedSek: 120,
      nonCashSek: 50,
      waiverSek: 50,
      lastCashAt: pay.createdAt,
    });
    expect(covers.get(b.id)).toEqual({
      allocatedSek: 130,
      nonCashSek: 0,
      waiverSek: 0,
      lastCashAt: pay.createdAt,
    });
    expect(covers.get(c.id)).toEqual({
      allocatedSek: 0,
      nonCashSek: 0,
      waiverSek: 0,
      lastCashAt: null,
    });
    expect(covers.has(reversed.id)).toBe(false);
  });
});
