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
import type { ReceiptLine, ReceiptRecipient } from "../../domain/receipts/types";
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

/**
 * Text the issuer can't fix on the issue sheet is refused with 409 and guidance on who can
 * (review of #234, fix 4), so an undrawable receipt is never numbered.
 */
function unfixable(field: string, message: string): Refused {
  return new Refused(409, "unprintable_text", { field, message });
}

export const UNPRINTABLE_MESSAGES = {
  periodLabel: "This period's name can't be printed on a receipt. Ask an admin to rename the term.",
  frozenPeriodLabel:
    "This receipt's period name can't be printed. Void it and issue a new receipt.",
  recipient:
    "The club's receipt details can't be printed. An admin can fix them in Settings under Receipt Details.",
  defaultLine: "This line's text can't be printed. Edit it on the issue sheet.",
  memberLine: "An item description can't be printed on a receipt. Ask an admin to issue it.",
  memberName: "Your profile name can't be printed on a receipt. Update it in Profile first.",
} as const;

const isSingleLinePrintable = (text: string): boolean =>
  !text.includes("\n") && isReceiptPrintable(text);

/** The Swedish period label (from the term name): 409 `unprintable_text`, `periodLabel`. */
export function printablePeriodLabel(label: string, frozen = false): void {
  if (!isSingleLinePrintable(label)) {
    throw unfixable(
      "periodLabel",
      frozen ? UNPRINTABLE_MESSAGES.frozenPeriodLabel : UNPRINTABLE_MESSAGES.periodLabel,
    );
  }
}

/** The recipient block from Receipt Details: 409 `unprintable_text`, `recipient.<field>`. */
export function printableRecipient(recipient: ReceiptRecipient): void {
  for (const key of RECIPIENT_FIELDS) {
    if (!isSingleLinePrintable(recipient[key])) {
      throw unfixable(`recipient.${key}`, UNPRINTABLE_MESSAGES.recipient);
    }
  }
}

const RECIPIENT_FIELDS = [
  "orgName",
  "orgNr",
  "addressLine1",
  "addressLine2",
  "email",
  "reference",
] as const satisfies readonly (keyof ReceiptRecipient)[];

/** Throws `invalid_payer`, `personnummer_invalid` (domain) or `unprintable_text`. */
export function validPayer(
  payer: PayerInput,
  issuedOn: string,
  options?: { readonly lockedName?: boolean },
): ValidPayer {
  const name = validatePayerName(payer.name);
  const address = validateAddress(payer.address);
  const personnummer = normalizePersonnummer(payer.personnummer, issuedOn);
  if (options?.lockedName) {
    if (!isSingleLinePrintable(name)) {
      throw unfixable("payer.name", UNPRINTABLE_MESSAGES.memberName);
    }
  } else {
    printable(name, "payer.name");
  }
  printable(address, "payer.address");
  return { name, address, personnummer };
}

/** Validates canonical server-owned lines (member routes: descriptions are read-only). */
export function printableLines(lines: readonly ReceiptLine[]): ReceiptLine[] {
  lines.forEach((line, i) => {
    if (!isSingleLinePrintable(line.description)) {
      throw unfixable(`lineDescriptions[${String(i)}]`, UNPRINTABLE_MESSAGES.memberLine);
    }
  });
  return lines.map((line) => ({ ...line }));
}

/**
 * The server's lines with the issuer's descriptions; amounts always come from the server.
 * Unprintable text the issuer typed is a 400; an unprintable line sent back UNCHANGED (the
 * server's default, or the old receipt's text on reissue) is a 409 telling them to edit it.
 */
export function describedLines(
  lines: readonly ReceiptLine[],
  descriptions: string[],
): ReceiptLine[] {
  const described = applyLineDescriptions(lines, descriptions);
  described.forEach((line, i) => {
    if (isReceiptPrintable(line.description)) return;
    const field = `lineDescriptions[${String(i)}]`;
    if (line.description === lines[i]?.description.trim()) {
      throw unfixable(field, UNPRINTABLE_MESSAGES.defaultLine);
    }
    printable(line.description, field);
  });
  return described;
}
