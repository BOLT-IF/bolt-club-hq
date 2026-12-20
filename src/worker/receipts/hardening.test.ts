import { describe, expect, it } from "vitest";
import { Hono } from "hono";

import {
  indexMemberLedger,
  reviewStateFromIndex,
  withinCashFromIndex,
} from "../../domain/receipts";
import { makeLedger } from "../../domain/receipts/test-fixtures";
import { jsonBody, parseVoidReason, Refused, respond } from "./http";
import { ReceiptWriteError } from "./service";
import { printablePeriodLabel, printableRecipient } from "./validate";
import type { AppEnv } from "../types";

const RECIPIENT = {
  orgName: "BOLT IF",
  orgNr: "802552-8749",
  addressLine1: "Krögers Promenad 1",
  addressLine2: "Sollentuna 191 37",
  email: "styrelsen.boltif@gmail.com",
  reference: "Ashok Bommisetti",
};

describe("receipts hardening (unit)", () => {
  it("parseVoidReason rejects control characters and lone surrogates", () => {
    for (const reason of ["a\u0000b", "line1\nline2", "tab\there", "bad\uD800pair", "   "]) {
      expect(() => parseVoidReason({ reason })).toThrow(Refused);
      try {
        parseVoidReason({ reason });
      } catch (error) {
        expect(error).toBeInstanceOf(Refused);
        expect((error as Refused).status).toBe(400);
        expect((error as Refused).error).toBe("invalid_reason");
      }
    }
    expect(parseVoidReason({ reason: "  Fel person  " })).toBe("Fel person");
  });

  it("jsonBody returns 400 invalid_body on malformed or non-object JSON", async () => {
    const app = new Hono<AppEnv>().post("/x", (c) =>
      respond(c, async () => c.json(await jsonBody(c))),
    );
    for (const raw of ["{broken", "[]", '"str"', "123", "null"]) {
      const res = await app.request("/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      });
      expect(res.status, raw).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_body" });
    }
  });

  it("printableRecipient and printablePeriodLabel reject newlines", () => {
    expect(() => {
      printablePeriodLabel("Vårtermin\n2027");
    }).toThrow(Refused);
    expect(() => {
      printableRecipient({ ...RECIPIENT, orgName: "BOLT\nIF" });
    }).toThrow(Refused);
    expect(() => {
      printableRecipient({ ...RECIPIENT, addressLine1: "Line1\nLine2" });
    }).toThrow(Refused);
    expect(() => {
      printableRecipient(RECIPIENT);
    }).not.toThrow();
  });

  it("ReceiptWriteError strips query parameters and PII, keeping Postgres code and constraint", () => {
    const raw = Object.assign(
      new Error(
        'insert failed: params: "Anna Andersson", "Hemgatan 1", "19811218-9876", "key_secret"',
      ),
      { code: "23514", constraint: "receipt_layout_version_positive" },
    );
    const wrapped = new ReceiptWriteError(raw);
    expect(wrapped.name).toBe("ReceiptWriteError");
    expect(wrapped.message).toBe("receipts: write failed (23514, receipt_layout_version_positive)");
    for (const needle of ["Anna", "Hemgatan", "19811218", "9876", "key_secret"]) {
      expect(wrapped.message).not.toContain(needle);
    }

    const nested = new Error("outer params: 19811218-9876", {
      cause: Object.assign(new Error("inner params: Anna"), { code: "23505" }),
    });
    expect(new ReceiptWriteError(nested).message).toBe("receipts: write failed (23505)");
    expect(new ReceiptWriteError(new Error("params: 19811218-9876")).message).toBe(
      "receipts: write failed (unknown)",
    );
  });

  it("indexMemberLedger computes review state and multi-receipt over-cash once per member", async () => {
    const L = makeLedger();
    const a = L.charge("adhoc", 100, "2027-01-10T10:00:00Z");
    const b = L.charge("adhoc", 100, "2027-01-11T10:00:00Z");
    L.pay(200, "2027-01-12T10:00:00Z");
    L.reverse(a, "2027-01-13T10:00:00Z");
    const c = L.charge("adhoc", 100, "2027-01-14T10:00:00Z");

    const index = indexMemberLedger(L.rows);
    expect(
      withinCashFromIndex(index, [{ amountSek: 100 }, { amountSek: 100 }, { amountSek: 100 }]),
    ).toEqual({ receiptedSek: 300, cashSek: 200, ok: false });

    const rA = await reviewStateFromIndex(index, [{ ledgerEntryId: a.id, amountSek: 100 }], null);
    const rBC = await reviewStateFromIndex(
      index,
      [
        { ledgerEntryId: b.id, amountSek: 100 },
        { ledgerEntryId: c.id, amountSek: 100 },
      ],
      null,
    );
    expect(rA.needsReview).toBe(true);
    expect(rBC.needsReview).toBe(false);
  });
});
