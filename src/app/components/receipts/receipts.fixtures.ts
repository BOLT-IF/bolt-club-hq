import type {
  ReceiptLine,
  ReceiptListItem,
  ReceiptPeriodOption,
  ReceiptSnapshot,
} from "../../../domain/receipts/types";

/** Realistic fixtures shared by the kit's tests and the visual-review harness (tests/e2e/s12.4-harness). */

export const PERIODS: readonly ReceiptPeriodOption[] = [
  {
    ref: { kind: "calendar_year", key: "2027" },
    label: "2027",
    availableCount: 14,
    availableSek: 1230,
    alreadyOnReceipts: [{ number: "20270004", count: 3 }],
    excluded: { unpaidCount: 1, unpaidSek: 120, partlyPaidCount: 1 },
  },
  {
    ref: { kind: "calendar_year", key: "2026" },
    label: "2026",
    availableCount: 0,
    availableSek: 0,
    alreadyOnReceipts: [{ number: "20260012", count: 9 }],
    excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
  },
  {
    ref: { kind: "calendar_year", key: "2025" },
    label: "2025",
    availableCount: 0,
    availableSek: 0,
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
  },
  {
    ref: { kind: "calendar_year", key: "2024" },
    label: "2024",
    availableCount: 1,
    availableSek: 120,
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
  },
];

export const LINES: readonly ReceiptLine[] = [
  {
    description: "Medlemsavgift, Vårtermin 2027",
    unitPriceSek: 150,
    quantity: 1,
    sumSek: 150,
  },
  {
    description: "Terminsavgift för badmintonspel, Vårtermin 2027",
    unitPriceSek: 120,
    quantity: 9,
    sumSek: 1080,
  },
];

export const SNAPSHOT: ReceiptSnapshot = {
  id: "rcp_4",
  number: "20270004",
  issuedOn: "2026-12-17",
  periodLabel: "Vårtermin 2027",
  payer: {
    name: "Anna Lindqvist",
    address: "Storgatan 12\n411 38 Göteborg",
    personnummer: "19850314-1234",
  },
  recipient: {
    orgName: "BOLT IF",
    orgNr: "802000-0000",
    addressLine1: "Idrottsvägen 1",
    addressLine2: "123 45 Stockholm",
    email: "kassor@boltif.eu",
    reference: "BC-MUEV9J",
  },
  lines: LINES,
  totalSek: 1230,
  layoutVersion: 1,
  status: "active",
};

const base: ReceiptListItem = {
  id: "rcp_4",
  number: "20270004",
  periodLabel: "Vårtermin 2027",
  periodKind: "term",
  issuedOn: "2026-12-17",
  totalSek: 1230,
  status: "active",
  needsReview: false,
  memberId: "mem_1",
  memberName: "Anna Lindqvist",
  replacedById: null,
  replacedByNumber: null,
  voidReason: null,
};

export const RECEIPT_ITEMS: readonly ReceiptListItem[] = [
  base,
  {
    ...base,
    id: "rcp_3",
    number: "20260012",
    periodLabel: "Hösttermin 2026",
    issuedOn: "2026-11-02",
    totalSek: 960,
    needsReview: true,
  },
  {
    ...base,
    id: "rcp_2",
    number: "20260008",
    periodLabel: "Verksamhetsår 2025/26",
    periodKind: "club_year",
    issuedOn: "2026-06-12",
    totalSek: 2100,
    status: "replaced",
    replacedById: "rcp_9",
    replacedByNumber: "20270009",
  },
  {
    ...base,
    id: "rcp_1",
    number: "20260003",
    periodLabel: "Kalenderår 2026",
    periodKind: "calendar_year",
    issuedOn: "2026-03-01",
    totalSek: 480,
    status: "voided",
    voidReason: "Issued to the wrong member",
  },
];
