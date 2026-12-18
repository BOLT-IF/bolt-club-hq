/**
 * Fixed snapshot fixtures behind the golden PDFs (plan §7.5). Part of the layout freeze: the
 * golden PDFs for a version are drawn from exactly these snapshots, so never edit a fixture
 * after its version has merged. A new layout version adds its own golden files and may reuse
 * these fixtures unchanged.
 */
import type {
  ReceiptLine,
  ReceiptRecipient,
  ReceiptSnapshot,
} from "../../../../domain/receipts/types";

const RECIPIENT: ReceiptRecipient = {
  orgName: "BOLT Idrottsförening",
  orgNr: "802552-8749",
  addressLine1: "Krögers Promenad 1",
  addressLine2: "Sollentuna 191 37",
  email: "styrelsen.boltif@gmail.com",
  reference: "Ashok Bommisetti",
};

function line(description: string, unitPriceSek: number, quantity = 1): ReceiptLine {
  return { description, unitPriceSek, quantity, sumSek: unitPriceSek * quantity };
}

function snapshot(
  base: Omit<ReceiptSnapshot, "recipient" | "totalSek" | "layoutVersion" | "status">,
): ReceiptSnapshot {
  return {
    ...base,
    recipient: RECIPIENT,
    totalSek: base.lines.reduce((sum, l) => sum + l.sumSek, 0),
    layoutVersion: 1,
    status: "active",
  };
}

/** One term-fee line; payer with address and personnummer; every optional field present. */
export const ONE_LINE_FIXTURE: ReceiptSnapshot = snapshot({
  id: "rcp-golden-one",
  number: "20270001",
  issuedOn: "2027-03-04",
  periodLabel: "Vårtermin 2027",
  payer: {
    name: "Åsa Öberg",
    address: "Storgatan 1\n191 37 Sollentuna",
    personnummer: "19900101-1239",
  },
  lines: [line("Terminsavgift för badmintonspel, Vårtermin 2027", 1330)],
});

/** Six lines: a long description that wraps, quantity > 1, no address, no personnummer, é À °. */
export const SIX_LINES_FIXTURE: ReceiptSnapshot = snapshot({
  id: "rcp-golden-six",
  number: "20270002",
  issuedOn: "2027-12-20",
  periodLabel: "Kalenderår 2027",
  payer: { name: "René Åkesson-Lindqvist", address: null, personnummer: null },
  lines: [
    line("Terminsavgift för badmintonspel, Vårtermin 2027", 1330),
    line("Terminsavgift för badmintonspel, Hösttermin 2027", 1490),
    line(
      "Terminsavgift för badmintonspel, Hösttermin 2027 (reducerad avgift för juniorer under 18 år)",
      990,
    ),
    line("Medlemsavgift för 2027", 160),
    line("Gästavgift för badmintonspel, Café Östra, 5° kväll À la carte", 60, 4),
    line("Övrig avgift", 25, 12),
  ],
});

/** Forty lines: forces a second page (repeated header row, totals on the last page, "Sida n av N"). */
export const FORTY_LINES_FIXTURE: ReceiptSnapshot = snapshot({
  id: "rcp-golden-forty",
  number: "20270003",
  issuedOn: "2027-07-01",
  periodLabel: "Verksamhetsår 2026/2027",
  payer: {
    name: "Anna Andersson",
    address: "Björkvägen 12\n191 40 Sollentuna",
    personnummer: "19850315-0000",
  },
  lines: Array.from({ length: 40 }, (_, i) =>
    line(`Drop-in badmintonspel, vecka ${String(i + 1)}`, 80 + (i % 5) * 10, 1 + (i % 3)),
  ),
});

export const GOLDEN_FIXTURES = {
  "one-line": ONE_LINE_FIXTURE,
  "six-lines": SIX_LINES_FIXTURE,
  "forty-lines": FORTY_LINES_FIXTURE,
} as const;

export type GoldenName = keyof typeof GOLDEN_FIXTURES;
