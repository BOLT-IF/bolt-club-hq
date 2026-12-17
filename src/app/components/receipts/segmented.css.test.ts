/// <reference types="node" />
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/**
 * jsdom does not lay out, so the real 320px / 375px one-line check lives in the visual harness
 * (test-results/s12.4/harness/shoot.mjs). This guards the CSS that makes it hold.
 */
const css = readFileSync("src/app/components/receipts/receipts.css", "utf8");
const block = (selector: string): string => {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
};

describe("segmented control CSS", () => {
  it("uses three equal-width columns and never wraps labels", () => {
    expect(block(".bcq-rcpt-seg")).toContain("repeat(3, minmax(0, 1fr))");
    expect(block(".bcq-rcpt-seg__label")).toContain("white-space: nowrap");
  });

  it("clamps the label font to no less than 14px", () => {
    const match = /font-size:\s*clamp\(\s*([\d.]+)rem/.exec(block(".bcq-rcpt-seg__label"));
    expect(Number(match?.[1]) * 16).toBeGreaterThanOrEqual(14);
  });
});
