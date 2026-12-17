/**
 * Swedish receipt text (plan §7.3), ported from `kvittoMaker/lib/strings.ts` minus `RECIPIENT`
 * (the "Betalningsmottagare" block now comes from club settings). `dateLabel` is Swedish
 * (⚑2) and `avserLabel` prints the period under the date (⚑3).
 */
export const RECEIPT_STRINGS = {
  title: "KVITTO",
  receiptNumberLabel: "N°:",
  dateLabel: "Datum:",
  avserLabel: "Avser:",
  payerLabel: "Betalare",
  personnummerLabel: "Personnummer:",
  recipientLabel: "Betalningsmottagare",
  orgNrPrefix: "Org.nr:",
  emailPrefix: "E-post:",
  referencePrefix: "Vår referens:",
  tableDescription: "Beskrivning",
  tableUnitPrice: "À pris",
  tableQuantity: "Antal",
  tableSum: "Summa",
  totalExclVat: "Totalt exkl moms",
  moms: "Moms",
  momsZero: "0%",
  momsAmount: "0,00 kr",
  momsFreeLine: "Momsbefriad verksamhet enligt mervärdesskattelagen (ML)",
  paidBadge: "Betald",
  sumLabel: "Summa",
  currencySuffix: "kr",
} as const;

/** Swedish words for generated line descriptions and period labels (plan §4.4, §4.5). */
export const RECEIPT_TEXT = {
  fallTerm: "Hösttermin",
  springTerm: "Vårtermin",
  termFee: "Terminsavgift för badmintonspel",
  noTermFee: "Badmintonspel",
  clubFee: "Medlemsavgift",
  otherFee: "Övrig avgift",
  clubYear: "Verksamhetsår",
  calendarYear: "Kalenderår",
} as const;
