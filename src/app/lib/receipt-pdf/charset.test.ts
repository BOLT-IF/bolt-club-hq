// @vitest-environment node
import fontkit from "@pdf-lib/fontkit";
import { describe, expect, it } from "vitest";

import { RECEIPT_CHARSET_RANGES, isReceiptPrintable } from "./charset";
import { loadAssetsFromDisk } from "./test-support";

const codePoints = RECEIPT_CHARSET_RANGES.flatMap(([from, to]) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i),
);

describe("RECEIPT_CHARSET_RANGES", () => {
  it("is exactly the contract set", () => {
    expect(RECEIPT_CHARSET_RANGES).toEqual([
      [0x20, 0x7e],
      [0xa0, 0xac],
      [0xae, 0x148],
      [0x14a, 0x17e],
      [0x2013, 0x2014],
      [0x2018, 0x2019],
      [0x201c, 0x201d],
      [0x2022, 0x2022],
      [0x2026, 0x2026],
      [0x20ac, 0x20ac],
    ]);
  });
});

describe("isReceiptPrintable", () => {
  it.each([
    "René Åkesson-Lindqvist",
    "Zoë Ørsted",
    "Łukasz Ąbć",
    "Gästavgift 5° 60 kr",
    "Anna – “Café” ‘x’ • 5 € …",
    "",
    "Storgatan 1\n191 37 Sollentuna",
  ])("accepts %j", (text) => {
    expect(isReceiptPrintable(text)).toBe(true);
  });

  it.each([
    "王小明",
    "Anna 😀",
    "tab\there",
    "\u0000",
    "\u00ad",
    "\u0149",
    "\u017f",
    "Ǆ",
    "ZWJ\u200d",
    "Ω",
    "−5",
  ])("rejects %j", (text) => {
    expect(isReceiptPrintable(text)).toBe(false);
  });
});

describe("Source Sans 3 (layout v1) covers the whole set", () => {
  it.each(["SourceSans3-Regular.ttf", "SourceSans3-Bold.ttf"])(
    "%s has a glyph for every code point in the set",
    async (file) => {
      const bytes = await loadAssetsFromDisk(`v1/fonts/${file}`);
      const font = fontkit.create(Buffer.from(bytes));
      const missing = codePoints.filter((cp) => !font.hasGlyphForCodePoint(cp));
      expect(missing.map((cp) => cp.toString(16))).toEqual([]);
      expect(font.hasGlyphForCodePoint(0x738b)).toBe(false);
    },
  );
});

describe("Plus Jakarta Sans (layout v2) covers the whole set", () => {
  it.each(["PlusJakartaSans-Regular.ttf", "PlusJakartaSans-Bold.ttf"])(
    "%s has a glyph for every code point in the set",
    async (file) => {
      const bytes = await loadAssetsFromDisk(`v2/fonts/${file}`);
      const font = fontkit.create(Buffer.from(bytes));
      const missing = codePoints.filter((cp) => !font.hasGlyphForCodePoint(cp));
      expect(missing.map((cp) => cp.toString(16))).toEqual([]);
      expect(font.hasGlyphForCodePoint(0x738b)).toBe(false);
    },
  );
});
