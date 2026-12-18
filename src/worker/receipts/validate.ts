/**
 * Payer and line text for issue and reissue: the domain bounds (plan §4.6), then the PDF's
 * printable set (integrator rule: 400 `unprintable_text` with the field name).
 */
import {
  applyLineDescriptions,
  normalizePersonnummer,
  validateAddress,
  validatePayerName,
} from "../../domain/receipts";
import type { ReceiptLine } from "../../domain/receipts/types";
// The PDF engine's printable set (S12.3). Pure module with no browser imports, shared on purpose.
import { isReceiptPrintable } from "../../app/lib/receipt-pdf/charset";
import { Refused, type PayerInput } from "./http";

export interface ValidPayer {
  name: string;
  address: string | null;
  personnummer: string | null;
}

function printable(text: string | null, field: string): void {
  if (text !== null && !isReceiptPrintable(text)) {
    throw new Refused(400, "unprintable_text", { field });
  }
}

/** Throws `invalid_payer`, `personnummer_invalid` (domain) or `unprintable_text`. */
export function validPayer(payer: PayerInput, issuedOn: string): ValidPayer {
  const name = validatePayerName(payer.name);
  const address = validateAddress(payer.address);
  const personnummer = normalizePersonnummer(payer.personnummer, issuedOn);
  printable(name, "payer.name");
  printable(address, "payer.address");
  return { name, address, personnummer };
}

/** The server's lines with the issuer's descriptions; amounts always come from the server. */
export function describedLines(
  lines: readonly ReceiptLine[],
  descriptions: string[],
): ReceiptLine[] {
  const described = applyLineDescriptions(lines, descriptions);
  described.forEach((line, i) => {
    printable(line.description, `lineDescriptions[${String(i)}]`);
  });
  return described;
}
