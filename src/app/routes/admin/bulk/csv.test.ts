import { describe, expect, it } from "vitest";

import { CsvError, normalizeHeader, parseCsv } from "./csv";

describe("parseCsv", () => {
  it("handles quotes, escaped quotes, CRLF, BOM and blank lines", () => {
    const parsed = parseCsv(
      '\uFEFFemail,note\r\na@x.se,"fees, ""fall"""\r\n\r\nb@x.se,"two\nlines"\n',
    );
    expect(parsed.headers).toEqual(["email", "note"]);
    expect(parsed.rows.map((r) => r.values)).toEqual([
      { email: "a@x.se", note: 'fees, "fall"' },
      { email: "b@x.se", note: "two\nlines" },
    ]);
    expect(parsed.rows.map((r) => r.line)).toEqual([2, 4]);
  });

  it("accepts semicolons (Swedish Excel)", () => {
    const parsed = parseCsv("email;amountSek\na@x.se;120");
    expect(parsed.headers).toEqual(["email", "amountSek"]);
    expect(parsed.rows[0]?.values).toEqual({ email: "a@x.se", amountSek: "120" });
  });

  it("keeps commas inside a semicolon file when the header has no comma", () => {
    const parsed = parseCsv("email;note\na@x.se;fees, fall");
    expect(parsed.rows[0]?.values.note).toBe("fees, fall");
  });

  it("returns headers as written and trims cells", () => {
    const parsed = parseCsv(" Display Name , Email \n  Anna Berg  , anna@x.se ");
    expect(parsed.headers).toEqual(["Display Name", "Email"]);
    expect(parsed.rows[0]?.values).toEqual({ "Display Name": "Anna Berg", Email: "anna@x.se" });
  });

  it("fills short rows with empty cells and ignores whitespace-only lines", () => {
    const parsed = parseCsv("a,b,c\n1\n , , \n2,3");
    expect(parsed.rows).toEqual([
      { line: 2, values: { a: "1", b: "", c: "" } },
      { line: 4, values: { a: "2", b: "3", c: "" } },
    ]);
  });

  it("returns no rows for a header-only file", () => {
    expect(parseCsv("email,note\n")).toEqual({ headers: ["email", "note"], rows: [] });
  });

  it("refuses an empty file", () => {
    expect(() => parseCsv("")).toThrow(CsvError);
    expect(() => parseCsv("  \r\n \n")).toThrow(/empty/i);
    expect(() => parseCsv("\uFEFF")).toThrow(/empty/i);
  });

  it("refuses an unterminated quote and says where it starts", () => {
    expect(() => parseCsv('email\n"a@x.se')).toThrow(CsvError);
    expect(() => parseCsv('email\n"a@x.se')).toThrow(/line 2/i);
  });

  it("refuses rows with more cells than the header", () => {
    expect(() => parseCsv("email\na@x.se,extra")).toThrow(CsvError);
    expect(() => parseCsv("email\na@x.se,extra")).toThrow(/line 2.*more cells/i);
  });
});

describe("normalizeHeader", () => {
  it("ignores case, spaces, underscores and hyphens", () => {
    for (const h of [
      "Display Name",
      "display_name",
      "displayname",
      "DISPLAY-NAME",
      " displayName ",
    ]) {
      expect(normalizeHeader(h)).toBe("displayname");
    }
  });
});
