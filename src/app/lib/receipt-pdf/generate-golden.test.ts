// @vitest-environment node
/**
 * Writes `golden/v{N}/*.pdf` for a NEW layout version. Skipped in normal runs.
 *
 *   GENERATE_GOLDEN=1 npx vitest run --project ui src/app/lib/receipt-pdf/generate-golden.test.ts
 *
 * It refuses to overwrite an existing file: released golden files are frozen (plan §7.5). To add
 * a layout version, add `layouts/v{N}.ts`, register it, set the fixtures' `layoutVersion`, change
 * `VERSION` below, run the command above, and add `golden/v{N}` to `golden.test.ts`.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { drawReceiptPdf } from "./draw";
import { GOLDEN_FIXTURES, type GoldenName } from "./golden/fixtures";
import { loadAssetsFromDisk } from "./test-support";

const VERSION = 2;

describe.runIf(process.env.GENERATE_GOLDEN === "1")("generate golden PDFs", () => {
  it.each(Object.keys(GOLDEN_FIXTURES) as GoldenName[])("v%s", async (name) => {
    const dir = new URL(`./golden/v${String(VERSION)}/`, import.meta.url);
    const file = new URL(`${name}.pdf`, dir);
    expect(existsSync(file), `${name}.pdf exists: golden files are frozen`).toBe(false);
    mkdirSync(dir, { recursive: true });
    const fixture = { ...GOLDEN_FIXTURES[name], layoutVersion: VERSION };
    writeFileSync(file, await drawReceiptPdf(fixture, { loadAssets: loadAssetsFromDisk }));
  });
});
