import { describe, expect, it } from "vitest";

import {
  alreadyOnReceiptsText,
  formatIssuedDate,
  formatKr,
  periodLabelForUi,
  pluralItems,
} from "./format";

describe("periodLabelForUi", () => {
  it("maps Vårtermin to Spring", () => {
    expect(periodLabelForUi("Vårtermin 2027")).toBe("Spring 2027");
  });
  it("maps Hösttermin to Fall", () => {
    expect(periodLabelForUi("Hösttermin 2026")).toBe("Fall 2026");
  });
  it("maps Verksamhetsår to Club Year", () => {
    expect(periodLabelForUi("Verksamhetsår 2026/27")).toBe("Club Year 2026/27");
  });
  it("maps Kalenderår to the bare year", () => {
    expect(periodLabelForUi("Kalenderår 2027")).toBe("2027");
  });
  it("passes custom term names through unchanged", () => {
    expect(periodLabelForUi("Sommarturnering 2027")).toBe("Sommarturnering 2027");
    expect(periodLabelForUi("")).toBe("");
  });
});

describe("formatKr", () => {
  it("groups thousands with a space and appends kr", () => {
    expect(formatKr(1080)).toBe("1\u00a0080\u00a0kr");
    expect(formatKr(120)).toBe("120\u00a0kr");
    expect(formatKr(0)).toBe("0\u00a0kr");
    expect(formatKr(1234567)).toBe("1\u00a0234\u00a0567\u00a0kr");
  });
});

describe("formatIssuedDate", () => {
  it("formats YYYY-MM-DD as a readable US date without timezone drift", () => {
    expect(formatIssuedDate("2026-12-17")).toBe("Dec 17, 2026");
    expect(formatIssuedDate("2027-01-01")).toBe("Jan 1, 2027");
  });
});

describe("pluralItems", () => {
  it("pluralises", () => {
    expect(pluralItems(1)).toBe("1 item");
    expect(pluralItems(0)).toBe("0 items");
    expect(pluralItems(14)).toBe("14 items");
  });
});

describe("alreadyOnReceiptsText", () => {
  it("handles one receipt, singular and plural", () => {
    expect(alreadyOnReceiptsText([{ number: "20270004", count: 3 }])).toBe(
      "3 items are already on receipt 20270004 and aren't included.",
    );
    expect(alreadyOnReceiptsText([{ number: "20270004", count: 1 }])).toBe(
      "1 item is already on receipt 20270004 and isn't included.",
    );
  });
  it("lists several receipts", () => {
    expect(
      alreadyOnReceiptsText([
        { number: "20270004", count: 3 },
        { number: "20270005", count: 2 },
      ]),
    ).toBe("5 items are already on receipts 20270004 and 20270005 and aren't included.");
  });
  it("returns null when there are none", () => {
    expect(alreadyOnReceiptsText([])).toBeNull();
  });
});
