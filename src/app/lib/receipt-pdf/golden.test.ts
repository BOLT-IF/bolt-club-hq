// @vitest-environment node
/**
 * Layout freeze (plan §7.5, D22). Every layout version has committed golden PDFs under
 * `golden/v{N}/`, drawn from the fixed fixtures in `golden/fixtures.ts`, and this test requires
 * byte equality. DO NOT regenerate or edit a golden file to make this pass: any visual or
 * dependency change that alters the output ships as a NEW layout version (`layouts/v{N+1}.ts`,
 * `public/receipts/v{N+1}/`, new golden files). Old receipts must always redraw identically.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { drawReceiptPdf } from "./draw";
import { GOLDEN_FIXTURES, type GoldenName } from "./golden/fixtures";
import { loadAssetsFromDisk } from "./test-support";

describe.each(Object.keys(GOLDEN_FIXTURES) as GoldenName[])("golden v1: %s", (name) => {
  it("redraws byte-equal to golden/v1 (test 4)", async () => {
    const golden = readFileSync(new URL(`./golden/v1/${name}.pdf`, import.meta.url));
    const bytes = await drawReceiptPdf(GOLDEN_FIXTURES[name], { loadAssets: loadAssetsFromDisk });
    expect(Buffer.from(bytes).equals(golden)).toBe(true);
  });
});

describe.each(Object.keys(GOLDEN_FIXTURES) as GoldenName[])("golden v2: %s", (name) => {
  it("redraws byte-equal to golden/v2", async () => {
    const golden = readFileSync(new URL(`./golden/v2/${name}.pdf`, import.meta.url));
    const bytes = await drawReceiptPdf(
      { ...GOLDEN_FIXTURES[name], layoutVersion: 2 },
      { loadAssets: loadAssetsFromDisk },
    );
    expect(Buffer.from(bytes).equals(golden)).toBe(true);
  });
});
