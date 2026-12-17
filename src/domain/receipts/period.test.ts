import { describe, expect, it } from "vitest";

import { attributeCharge, inPeriod } from "./period";
import { classifyCharges } from "./charges";
import {
  FALL_2026,
  FALL_2027,
  SPRING_2027,
  at,
  baseContext,
  input,
  makeLedger,
} from "./test-fixtures";

function attributionOf(L: ReturnType<typeof makeLedger>, id: string, ctx = baseContext()) {
  const charge = classifyCharges(input(L.rows, ctx)).find((c) => c.entry.id === id);
  if (!charge) throw new Error(`no charge ${id}`);
  return attributeCharge(charge, ctx);
}

describe("period attribution (S12.1 test 4)", () => {
  it("adhoc: event → series → term", () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2026-09-10T19:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2027-01-05T10:00:00Z");
    expect(attributionOf(L, fee.id)).toEqual({
      termId: FALL_2026.id,
      clubYear: 2026,
      paidYear: 2027,
    });
  });

  it("guest: event → series → term", () => {
    const L = makeLedger();
    const fee = L.charge("guest", 120, "2027-02-10T19:00:00Z", { eventId: "ev-vt27" });
    L.pay(120, "2027-02-11T10:00:00Z");
    expect(attributionOf(L, fee.id)).toEqual({
      termId: SPRING_2027.id,
      clubYear: 2026,
      paidYear: 2027,
    });
  });

  it("one-off event without a series: the term whose dates contain the event's Stockholm date", () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 150, "2027-03-05T20:00:00Z", { eventId: "ev-oneoff" });
    L.pay(150, "2027-03-06T10:00:00Z");
    expect(attributionOf(L, fee.id)).toMatchObject({ termId: SPRING_2027.id, clubYear: 2026 });
  });

  it("one-off event between terms: no term, club year inferred from the event date", () => {
    const ctx = baseContext({
      events: [{ id: "ev-summer", seriesId: null, startsAt: at("2027-07-01T15:00:00Z") }],
    });
    const L = makeLedger();
    const fee = L.charge("adhoc", 150, "2027-07-01T20:00:00Z", { eventId: "ev-summer" });
    L.pay(150, "2027-07-02T10:00:00Z");
    expect(attributionOf(L, fee.id, ctx)).toEqual({ termId: null, clubYear: 2027, paidYear: 2027 });
  });

  it("one-off event on the Stockholm date, not the UTC date (term ends 2026-12-20)", () => {
    // 23:30Z on Dec 19 is 00:30 on Dec 20 in Stockholm: inside Fall 2026.
    const ctx = baseContext({
      events: [{ id: "ev-late", seriesId: null, startsAt: at("2026-12-20T23:30:00Z") }],
    });
    const L = makeLedger();
    const fee = L.charge("adhoc", 150, "2026-12-21T08:00:00Z", { eventId: "ev-late" });
    L.pay(150, "2026-12-22T10:00:00Z");
    // 2026-12-20T23:30Z = 2026-12-21 00:30 Stockholm → after the term's end: no term.
    expect(attributionOf(L, fee.id, ctx).termId).toBeNull();
    const ctx2 = baseContext({
      events: [{ id: "ev-late", seriesId: null, startsAt: at("2026-12-20T22:30:00Z") }],
    });
    expect(attributionOf(L, fee.id, ctx2).termId).toBe(FALL_2026.id);
  });

  it("pass: pass → series → term", () => {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    L.pay(1200, "2027-01-16T10:00:00Z");
    expect(attributionOf(L, pass.id)).toEqual({
      termId: SPRING_2027.id,
      clubYear: 2026,
      paidYear: 2027,
    });
  });

  it("club_fee: the term with the fee's club year and season", () => {
    const L = makeLedger();
    const fee = L.charge("club_fee", 200, "2027-01-20T10:00:00Z");
    L.pay(200, "2027-01-21T10:00:00Z");
    const ctx = baseContext({
      clubFees: [{ ledgerEntryId: fee.id, clubYear: 2026, season: "spring" }],
    });
    expect(attributionOf(L, fee.id, ctx)).toEqual({
      termId: SPRING_2027.id,
      clubYear: 2026,
      paidYear: 2027,
    });
  });

  it("club_fee with no matching term: termId null, club year from the fee", () => {
    const L = makeLedger();
    const fee = L.charge("club_fee", 200, "2028-01-20T10:00:00Z");
    L.pay(200, "2028-01-21T10:00:00Z");
    const ctx = baseContext({
      clubFees: [{ ledgerEntryId: fee.id, clubYear: 2027, season: "spring" }],
    });
    expect(attributionOf(L, fee.id, ctx)).toEqual({ termId: null, clubYear: 2027, paidYear: 2028 });
  });

  it("club_fee matches a term whose season and club year are inferred from startsOn", () => {
    const legacy = { ...FALL_2027, id: "t-legacy", season: null, clubYear: null };
    const ctx0 = baseContext({ terms: [FALL_2026, SPRING_2027, legacy] });
    const L = makeLedger();
    const fee = L.charge("club_fee", 200, "2027-09-01T10:00:00Z");
    L.pay(200, "2027-09-02T10:00:00Z");
    const ctx = {
      ...ctx0,
      clubFees: [{ ledgerEntryId: fee.id, clubYear: 2027, season: "fall" as const }],
    };
    expect(attributionOf(L, fee.id, ctx)).toMatchObject({ termId: "t-legacy", clubYear: 2027 });
  });

  it("manual: the term containing the Stockholm date of createdAt", () => {
    const L = makeLedger();
    const m = L.charge("manual", 300, "2027-04-01T10:00:00Z", { note: "Shuttles" });
    L.pay(300, "2027-04-02T10:00:00Z");
    expect(attributionOf(L, m.id)).toEqual({
      termId: SPRING_2027.id,
      clubYear: 2026,
      paidYear: 2027,
    });
  });

  it("manual outside any term: no term, club year inferred from createdAt", () => {
    const L = makeLedger();
    const m = L.adjust(300, "2027-07-10T10:00:00Z", "manual", "Summer camp");
    L.pay(300, "2027-07-11T10:00:00Z");
    expect(attributionOf(L, m.id)).toEqual({ termId: null, clubYear: 2027, paidYear: 2027 });
  });

  it("calendar year goes by the last CASH payment: Dec payment + Jan waiver → 2026", () => {
    const L = makeLedger();
    const pass = L.charge("pass", 1200, "2026-11-20T10:00:00Z", { passId: "p-vt27" });
    L.pay(1000, "2026-12-10T10:00:00Z");
    L.adjust(-200, "2027-01-08T10:00:00Z", "waiver");
    expect(attributionOf(L, pass.id)).toMatchObject({ paidYear: 2026 });
  });

  it("prepaid credit counts from when the charge exists: Dec 2026 payment, Jan 2027 charges → 2027", () => {
    const L = makeLedger();
    L.pay(2000, "2026-12-28T10:00:00Z");
    const a = L.charge("adhoc", 120, "2027-01-14T19:00:00Z", { eventId: "ev-vt27" });
    const b = L.charge("pass", 1200, "2027-01-15T10:00:00Z", { passId: "p-vt27" });
    expect(attributionOf(L, a.id).paidYear).toBe(2027);
    expect(attributionOf(L, b.id).paidYear).toBe(2027);
  });

  it("a charge created 2026-12-20 and paid 2027-01-05 lands in calendar year 2027", () => {
    const L = makeLedger();
    const fee = L.charge("adhoc", 120, "2026-12-20T10:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2027-01-05T10:00:00Z");
    expect(attributionOf(L, fee.id).paidYear).toBe(2027);
  });

  it("period membership: term, club year and calendar year", () => {
    const a = { termId: SPRING_2027.id, clubYear: 2026, paidYear: 2027 };
    expect(inPeriod(a, { kind: "term", key: SPRING_2027.id })).toBe(true);
    expect(inPeriod(a, { kind: "term", key: FALL_2026.id })).toBe(false);
    expect(inPeriod(a, { kind: "club_year", key: "2026" })).toBe(true);
    expect(inPeriod(a, { kind: "club_year", key: "2027" })).toBe(false);
    expect(inPeriod(a, { kind: "calendar_year", key: "2027" })).toBe(true);
    expect(inPeriod(a, { kind: "calendar_year", key: "2026" })).toBe(false);
    const noTerm = { termId: null, clubYear: 2027, paidYear: 2027 };
    expect(inPeriod(noTerm, { kind: "term", key: "null" })).toBe(false);
    expect(inPeriod(noTerm, { kind: "club_year", key: "2027" })).toBe(true);
  });
});

describe("calendar-year boundary in Stockholm time (S12.1 test 5)", () => {
  it("22:30Z on Dec 31 (23:30 Stockholm) is 2026; 23:30Z (00:30 on Jan 1) is 2027", () => {
    const L = makeLedger();
    const a = L.charge("adhoc", 120, "2026-12-01T10:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2026-12-31T22:30:00Z");
    const b = L.charge("adhoc", 120, "2026-12-02T10:00:00Z", { eventId: "ev-ht26" });
    L.pay(120, "2026-12-31T23:30:00Z");
    expect(attributionOf(L, a.id).paidYear).toBe(2026);
    expect(attributionOf(L, b.id).paidYear).toBe(2027);
  });
});
