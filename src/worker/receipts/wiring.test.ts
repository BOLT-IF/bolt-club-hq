/**
 * S12.5 tests first, item 16: receipt immutability, checked statically over the module's SQL
 * builders (like `ledger/production-wiring.test.ts`). After insert only `status`,
 * `status_changed_*`, `void_reason` and `review_ack_*` may change on `receipt`, only
 * `active` (true → false) on `receipt_entry`, and nothing is ever deleted. Receipts never
 * write the ledger.
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";

import type { AppEnv } from "../types";
import receiptsRoutes from "./routes";

const sources = import.meta.glob<string>(["./*.ts", "!./*.test.ts", "!./test-fixtures.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const RECEIPT_MUTABLE = new Set([
  "status",
  "statusChangedAt",
  "statusChangedBy",
  "voidReason",
  "reviewAckHash",
  "reviewAckAt",
  "reviewAckBy",
]);

/** The text between the `{` at `start` and its matching `}`. */
function braced(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(start + 1, i);
  }
  throw new Error("unbalanced braces");
}

/** Top-level keys of an object literal body (`a: 1, b, c: f({ x })`). */
function topLevelKeys(body: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let segment = "";
  const flush = () => {
    const m = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)/.exec(segment);
    if (m?.[1]) keys.push(segment.trim().startsWith("...") ? `...${m[1]}` : m[1]);
    segment = "";
  };
  for (const ch of body) {
    if ("{([".includes(ch)) depth++;
    if ("})]".includes(ch)) depth--;
    if (ch === "," && depth === 0) flush();
    else segment += ch;
  }
  flush();
  return keys;
}

/** Every `.update(<table>)…set({…})` in the sources, with its file and set keys. */
function updatesOf(table: string): { file: string; keys: string[] }[] {
  const found: { file: string; keys: string[] }[] = [];
  const pattern = new RegExp(`\\.update\\(\\s*${table}\\s*\\)`, "g");
  for (const [file, text] of Object.entries(sources)) {
    for (const match of text.matchAll(pattern)) {
      const setAt = text.indexOf(".set(", match.index);
      const braceAt = text.indexOf("{", setAt);
      if (setAt < 0 || braceAt < 0) throw new Error(`${file}: update without set`);
      found.push({ file, keys: topLevelKeys(braced(text, braceAt)) });
    }
  }
  return found;
}

describe("receipts immutability (S12.5 item 16)", () => {
  it("has production sources to check", () => {
    expect(Object.keys(sources)).toEqual(
      expect.arrayContaining(["./routes.ts", "./service.ts", "./read.ts"]),
    );
  });

  it("updates on `receipt` only touch status, status_changed_*, void_reason and review_ack_*", () => {
    const updates = updatesOf("receipt");
    // replace (reissue), void and keep: the check is not vacuous.
    expect(updates.length).toBeGreaterThanOrEqual(3);
    for (const { file, keys } of updates) {
      expect(keys.length, file).toBeGreaterThan(0);
      for (const key of keys) expect(RECEIPT_MUTABLE.has(key), `${file}: set ${key}`).toBe(true);
    }
  });

  it("updates on `receipt_entry` only set active = false", () => {
    const updates = updatesOf("receiptEntry");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    for (const { file, keys } of updates) expect(keys, file).toEqual(["active"]);
    for (const [file, text] of Object.entries(sources)) {
      const sets = [...text.matchAll(/\.update\(\s*receiptEntry\s*\)\s*\.set\(\s*\{([^}]*)\}/g)];
      for (const s of sets) expect(s[1]?.replace(/\s/g, ""), file).toBe("active:false");
    }
  });

  it("no raw SQL updates or deletes receipts, and nothing deletes receipt rows", () => {
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/update\s+"?receipt(_entry)?"?\s+set/i);
      expect(text, file).not.toMatch(/delete\s+from\s+"?receipt/i);
      expect(text, file).not.toMatch(/\.delete\(\s*receipt(Entry)?\s*\)/);
      // The frozen columns never appear as an update target via a spread or computed set.
      expect(text, file).not.toMatch(/\.update\(\s*receipt\s*\)\s*\.set\(\s*[a-z]/i);
    }
  });

  it("never writes the ledger and never imports test support", () => {
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/createLedgerService|\.insert\(\s*ledgerEntry\s*\)/);
      expect(text, file).not.toMatch(/\.update\(\s*ledgerEntry\s*\)|\.delete\(\s*ledgerEntry\s*\)/);
      expect(text, file).not.toMatch(/test-support|test-fixtures|FakeNotify/);
      expect(text, file).not.toMatch(/Date\.now\(|new Date\(\)/);
    }
  });
});

describe("receipts context middleware scope", () => {
  it("does not leak onto routes mounted after it (they never open the database)", async () => {
    const env = { ENV: "test", FLAG_RECEIPTS: "on", FLAG_MONEY: "on" } as unknown as Cloudflare.Env;
    const app = new Hono<AppEnv>()
      .route("/api/v1", receiptsRoutes)
      .get("/api/v1/other-area", (c) => c.json({ ok: true }))
      .get("/api/v1/members/x", (c) => c.json({ ok: true }));
    expect((await app.request("/api/v1/other-area", {}, env)).status).toBe(200);
    expect((await app.request("/api/v1/members/x", {}, env)).status).toBe(200);
  });
});
