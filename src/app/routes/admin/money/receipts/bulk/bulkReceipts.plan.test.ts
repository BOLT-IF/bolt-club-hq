import { describe, expect, it } from "vitest";

import {
  MAX_CSV_ROWS,
  buildBulkPeriodOptions,
  bulkReceiptIdempotencyKey,
  bulkZipFilename,
  classifyReviewRow,
  parsePayerCsv,
  runWithConcurrency,
  slugifyPeriod,
  type BulkMember,
  type BulkTerm,
} from "./plan";
import { ApiError } from "../../../../../api/client";
import type { ReceiptPreview } from "../../../../../../domain/receipts/types";

const MEMBERS: BulkMember[] = [
  { id: "m1", displayName: "Anna Andersson", email: "anna@example.com", status: "active" },
  { id: "m2", displayName: "Bo Berg", email: "bo@example.com", status: "active" },
  { id: "m3", displayName: "Carin Carlsson", email: "carin@example.com", status: "inactive" },
  { id: "m4", displayName: "Deleted User", email: "gone@example.com", status: "erased" },
  { id: "m5", displayName: "No Email Member", email: null, status: "active" },
];

const TERMS: BulkTerm[] = [
  {
    id: "t_spring_27",
    name: "Spring Term",
    startsOn: "2027-01-17",
    endsOn: "2027-05-16",
    season: "spring",
    clubYear: 2026,
    status: "open",
  },
  {
    id: "t_fall_26",
    name: "Fall Term",
    startsOn: "2026-08-20",
    endsOn: "2026-12-15",
    season: "fall",
    clubYear: 2026,
    status: "closed",
  },
  {
    id: "t_custom",
    name: "Summer Camp 2025",
    startsOn: "2025-06-15",
    endsOn: "2025-06-22",
    season: null,
    clubYear: null,
    status: "closed",
  },
];

const ISSUED_ON = "2027-02-01";
const VALID_PNR = "19850709-9805";

describe("parsePayerCsv", () => {
  it("treats blank input as no CSV provided", () => {
    const res = parsePayerCsv("   \n\t  ", MEMBERS, ISSUED_ON);
    expect(res.hasInput).toBe(false);
    expect(res.fileErrors).toEqual([]);
    expect(res.rowErrors).toEqual([]);
    expect(res.payersByMemberId.size).toBe(0);
    expect(res.rowCount).toBe(0);
  });

  it("parses UTF-8 BOM, semicolon delimiter, and normalized headers", () => {
    const csv = [
      "\uFEFFE-mail; _Address_ ; Person-Nummer ",
      "ANNA@example.com;Storgatan 1, 111 22 Stockholm;19811218-9876",
      "bo@example.com;;",
    ].join("\r\n");

    const res = parsePayerCsv(csv, MEMBERS, ISSUED_ON);
    expect(res.hasInput).toBe(true);
    expect(res.fileErrors).toEqual([]);
    expect(res.rowErrors).toEqual([]);
    expect(res.rowCount).toBe(2);

    expect(res.payersByMemberId.get("m1")).toEqual({
      memberId: "m1",
      email: "ANNA@example.com",
      address: "Storgatan 1, 111 22 Stockholm",
      personnummer: "19811218-9876",
      line: 2,
    });
    expect(res.payersByMemberId.get("m2")).toEqual({
      memberId: "m2",
      email: "bo@example.com",
      address: null,
      personnummer: null,
      line: 3,
    });
  });

  it("accepts email-only header with blank optional fields", () => {
    const csv = "email\nanna@example.com\ncarin@example.com\n";
    const res = parsePayerCsv(csv, MEMBERS, ISSUED_ON);
    expect(res.fileErrors).toEqual([]);
    expect(res.rowErrors).toEqual([]);
    expect(res.payersByMemberId.size).toBe(2);
    expect(res.payersByMemberId.get("m1")?.address).toBeNull();
    expect(res.payersByMemberId.get("m3")?.personnummer).toBeNull();
  });

  it("normalizes short personnummer format using issuedOn", () => {
    const csv = "email,personnummer\nanna@example.com,811218-9876\n";
    const res = parsePayerCsv(csv, MEMBERS, ISSUED_ON);
    expect(res.rowErrors).toEqual([]);
    expect(res.payersByMemberId.get("m1")?.personnummer).toBe("19811218-9876");
  });

  it("reports missing required email header and unknown headers", () => {
    const missing = parsePayerCsv("address,personnummer\nFoo,19811218-9876", MEMBERS, ISSUED_ON);
    expect(missing.fileErrors.some((e) => /email/i.test(e))).toBe(true);

    const unknown = parsePayerCsv("email,phone\nanna@example.com,123", MEMBERS, ISSUED_ON);
    expect(unknown.fileErrors.some((e) => /phone/i.test(e))).toBe(true);

    const duplicate = parsePayerCsv(
      "email, EMAIL\nanna@example.com,anna@example.com",
      MEMBERS,
      ISSUED_ON,
    );
    expect(duplicate.fileErrors.some((e) => /duplicate/i.test(e))).toBe(true);
  });

  it("ignores non-erased members with email: null without crashing", () => {
    const csv = "email,address\nanna@example.com,Storgatan 1\n";
    const res = parsePayerCsv(csv, MEMBERS, ISSUED_ON);
    expect(res.fileErrors).toEqual([]);
    expect(res.rowErrors).toEqual([]);
    expect(res.payersByMemberId.size).toBe(1);
    expect(res.payersByMemberId.get("m5")).toBeUndefined();
  });

  it("reports unknown emails and erased member emails", () => {
    const csv = ["email,address,personnummer", "nobody@example.com,,", "gone@example.com,,"].join(
      "\n",
    );
    const res = parsePayerCsv(csv, MEMBERS, ISSUED_ON);
    expect(res.fileErrors).toEqual([]);
    expect(res.rowErrors).toHaveLength(2);
    expect(res.rowErrors[0]?.line).toBe(2);
    expect(res.rowErrors[0]?.message).toMatch(/nobody@example\.com/i);
    expect(res.rowErrors[1]?.line).toBe(3);
    expect(res.rowErrors[1]?.message).toMatch(/gone@example\.com/i);
  });

  it("reports duplicate emails (case-insensitive)", () => {
    const csv = ["email,address", "anna@example.com,First", "ANNA@example.com,Second"].join("\n");
    const res = parsePayerCsv(csv, MEMBERS, ISSUED_ON);
    expect(res.rowErrors).toHaveLength(1);
    expect(res.rowErrors[0]?.line).toBe(3);
    expect(res.rowErrors[0]?.message).toMatch(/duplicate/i);
  });

  it("reports invalid personnummer", () => {
    const csv = `email,personnummer\nanna@example.com,${VALID_PNR.slice(0, -1)}0\n`;
    const res = parsePayerCsv(csv, MEMBERS, ISSUED_ON);
    expect(res.rowErrors).toHaveLength(1);
    expect(res.rowErrors[0]?.line).toBe(2);
    expect(res.rowErrors[0]?.message).toMatch(/personnummer/i);
  });

  it("reports unprintable characters and invalid addresses (> 3 lines)", () => {
    const csv = [
      "email,address",
      'anna@example.com,"Gatan 1 🏸"',
      'bo@example.com,"Line 1\nLine 2\nLine 3\nLine 4"',
    ].join("\n");
    const res = parsePayerCsv(csv, MEMBERS, ISSUED_ON);
    expect(res.rowErrors).toHaveLength(2);
    expect(res.rowErrors[0]?.line).toBe(2);
    expect(res.rowErrors[0]?.message).toMatch(/character|print/i);
    expect(res.rowErrors[1]?.line).toBe(3);
    expect(res.rowErrors[1]?.message).toMatch(/3 lines|address/i);
  });

  it("rejects files with more than 500 data rows", () => {
    const lines = ["email"];
    for (let i = 0; i < MAX_CSV_ROWS + 1; i++) {
      lines.push(`user${String(i)}@example.com`);
    }
    const res = parsePayerCsv(lines.join("\n"), MEMBERS, ISSUED_ON);
    expect(res.fileErrors.some((e) => /500/.test(e))).toBe(true);
  });

  it("surfaces malformed CSV errors cleanly", () => {
    const res = parsePayerCsv('email,address\nanna@example.com,"unclosed', MEMBERS, ISSUED_ON);
    expect(res.fileErrors.length).toBeGreaterThan(0);
  });
});

describe("buildBulkPeriodOptions", () => {
  const now = new Date("2027-02-01T10:00:00Z");

  it("builds term options newest first with English UI labels and Swedish slug source", () => {
    const options = buildBulkPeriodOptions(TERMS, "term", now);
    expect(options.map((o) => o.ref.key)).toEqual(["t_spring_27", "t_fall_26", "t_custom"]);
    expect(options[0]?.label).toBe("Spring 2027");
    expect(options[0]?.slugSource).toBe("Vårtermin 2027");
    expect(options[1]?.label).toBe("Fall 2026");
    expect(options[1]?.slugSource).toBe("Hösttermin 2026");
    expect(options[2]?.label).toBe("Summer Camp 2025");
    expect(options[2]?.slugSource).toBe("Summer Camp 2025");
  });

  it("derives deduplicated club years from terms plus current/previous club year", () => {
    const options = buildBulkPeriodOptions(TERMS, "club_year", now);
    // now = 2027-02 (spring 2027) -> current clubYear = 2026, prev = 2025; t_custom -> 2024
    expect(options.map((o) => o.ref.key)).toEqual(["2026", "2025", "2024"]);
    expect(options[0]?.label).toBe("Club Year 2026/27");
    expect(options[0]?.slugSource).toBe("Verksamhetsår 2026/27");
  });

  it("builds last 3 Stockholm calendar years", () => {
    // 2026-12-31T23:30Z is 2027-01-01 00:30 in Stockholm!
    const rollover = new Date("2026-12-31T23:30:00Z");
    const options = buildBulkPeriodOptions(TERMS, "calendar_year", rollover);
    expect(options.map((o) => o.ref.key)).toEqual(["2027", "2026", "2025"]);
    expect(options[0]?.label).toBe("2027");
    expect(options[0]?.slugSource).toBe("Kalenderår 2027");
  });
});

describe("slugifyPeriod & bulkZipFilename", () => {
  it("slugifies Swedish period labels into lowercase ASCII filenames", () => {
    expect(slugifyPeriod("Vårtermin 2027")).toBe("vartermin-2027");
    expect(slugifyPeriod("Hösttermin 2026")).toBe("hosttermin-2026");
    expect(slugifyPeriod("Verksamhetsår 2026/27")).toBe("verksamhetsar-2026-27");
    expect(bulkZipFilename("Vårtermin 2027")).toBe("kvitton-vartermin-2027.zip");
    expect(bulkZipFilename("Verksamhetsår 2026/27")).toBe("kvitton-verksamhetsar-2026-27.zip");
    expect(bulkZipFilename("Summer Camp (2027)!")).toBe("kvitton-summer-camp-2027.zip");
    expect(bulkZipFilename("///")).toBe("kvitton-period.zip");
  });
});

describe("bulkReceiptIdempotencyKey", () => {
  it("formats deterministic keys as bulk-receipt:{kind}:{key}:{memberId}", () => {
    expect(bulkReceiptIdempotencyKey({ kind: "term", key: "t1" }, "m42")).toBe(
      "bulk-receipt:term:t1:m42",
    );
    expect(bulkReceiptIdempotencyKey({ kind: "club_year", key: "2026" }, "m9")).toBe(
      "bulk-receipt:club_year:2026:m9",
    );
  });
});

describe("runWithConcurrency", () => {
  it("never exceeds the specified concurrency limit and preserves order", async () => {
    let active = 0;
    let peak = 0;
    const items = [10, 20, 30, 40, 50, 60];

    const results = await runWithConcurrency(items, 2, async (item, index) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, index % 2 === 0 ? 15 : 5));
      active -= 1;
      return item * 2;
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual([20, 40, 60, 80, 100, 120]);
  });
});

describe("classifyReviewRow", () => {
  const preview: ReceiptPreview = {
    ref: { kind: "term", key: "t1" },
    periodLabel: "Vårtermin 2027",
    lines: [
      { description: "Pass", unitPriceSek: 1200, quantity: 1, sumSek: 1200 },
      { description: "Drop-in", unitPriceSek: 120, quantity: 2, sumSek: 240 },
    ],
    totalSek: 1440,
    previewHash: "hash1",
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
    payerDefaults: { name: "Anna Andersson" },
  };
  const member = MEMBERS[0]!;

  it("classifies ready, already receipted, nothing to receipt, and errors", () => {
    const ready = classifyReviewRow(
      member,
      {
        memberId: "m1",
        email: "anna@example.com",
        address: "Street 1",
        personnummer: null,
        line: 2,
      },
      new Set(["m1"]),
      { ok: true, preview },
    );
    expect(ready.status).toBe("ready");
    expect(ready.itemsCount).toBe(3);
    expect(ready.totalSek).toBe(1440);
    expect(ready.payerSource).toBe("csv");

    const blankCsv = classifyReviewRow(
      member,
      { memberId: "m1", email: "anna@example.com", address: null, personnummer: null, line: 2 },
      new Set(),
      { ok: true, preview },
    );
    expect(blankCsv.payerSource).toBe("name_only");

    const already = classifyReviewRow(member, undefined, new Set(["m1"]), {
      ok: false,
      error: new ApiError(409, { error: "nothing_to_receipt" }),
    });
    expect(already.status).toBe("already_receipted");
    expect(already.payerSource).toBe("name_only");

    const nothing = classifyReviewRow(member, undefined, new Set(), {
      ok: false,
      error: new ApiError(409, { error: "nothing_to_receipt" }),
    });
    expect(nothing.status).toBe("nothing_to_receipt");

    const failed = classifyReviewRow(member, undefined, new Set(), {
      ok: false,
      error: new ApiError(409, { error: "unprintable_text", message: "Bad character in term" }),
    });
    expect(failed.status).toBe("error");
    expect(failed.errorMessage).toBe("Bad character in term");
  });
});
