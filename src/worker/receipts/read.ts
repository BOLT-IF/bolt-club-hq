/**
 * Reads for the receipts API (S12.5). Every request reads the ledger at most once: one short
 * REPEATABLE READ, READ ONLY transaction, so every query in it sees the same snapshot. The
 * domain then works on plain data (`ReceiptInput`); writes happen afterwards in their own
 * short transaction (`service.ts`).
 */
import { and, desc, eq, inArray } from "drizzle-orm";

import {
  clubFee,
  clubSettings,
  event,
  ledgerEntry,
  member,
  pass,
  receipt,
  receiptEntry,
  series,
  term,
} from "../../../db/schema";
import {
  attributeCharge,
  classifyCharges,
  formatCurrency,
  indexMemberLedger,
  memberReceiptedWithinCash,
  reviewStateFromIndex,
  termLabelEnglish,
  withinCashFromIndex,
  type ActiveReceiptEntry,
  type ReceiptContext,
  type ReceiptInput,
  type ReceiptLedgerRow,
  type ReceiptedWithinCash,
  type ReviewState,
} from "../../domain/receipts";
import type { LedgerRow } from "../../domain/ledger/types";
import type {
  AdminReceiptView,
  ReceiptLine,
  ReceiptListItem,
  ReceiptRecipient,
  ReceiptSnapshot,
} from "../../domain/receipts/types";
import { stockholmDate } from "../../domain/stockholm";
import type { Db, Tx } from "../core/db/client";
import { DEFAULT_SETTINGS } from "../settings/model";

export type ReceiptRow = typeof receipt.$inferSelect;
/** Columns projected for receipt list views (never payer PII, recipient snapshot, or lines). */
export const LIST_RECEIPT_COLUMNS = {
  id: receipt.id,
  number: receipt.number,
  memberId: receipt.memberId,
  periodKind: receipt.periodKind,
  periodKey: receipt.periodKey,
  periodLabel: receipt.periodLabel,
  issuedAt: receipt.issuedAt,
  status: receipt.status,
  replacesReceiptId: receipt.replacesReceiptId,
  voidReason: receipt.voidReason,
  reviewAckHash: receipt.reviewAckHash,
  totalSek: receipt.totalSek,
};
export type ReceiptListRow = Pick<
  ReceiptRow,
  | "id"
  | "number"
  | "memberId"
  | "periodKind"
  | "periodKey"
  | "periodLabel"
  | "issuedAt"
  | "status"
  | "replacesReceiptId"
  | "voidReason"
  | "reviewAckHash"
  | "totalSek"
>;
type MemberRow = Pick<typeof member.$inferSelect, "id" | "displayName" | "status">;

/** Runs `fn` in one read-only snapshot transaction (one short read per request). */
export function snapshotRead<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function findMember(tx: Db | Tx, memberId: string): Promise<MemberRow | null> {
  const [row] = await tx
    .select({ id: member.id, displayName: member.displayName, status: member.status })
    .from(member)
    .where(eq(member.id, memberId));
  return row ?? null;
}

/** The recipient block from club settings (S12.2); the seeded defaults before any save. */
export async function loadRecipient(tx: Db | Tx): Promise<ReceiptRecipient> {
  const [row] = await tx
    .select({
      orgName: clubSettings.receiptOrgName,
      orgNr: clubSettings.receiptOrgNr,
      addressLine1: clubSettings.receiptAddressLine1,
      addressLine2: clubSettings.receiptAddressLine2,
      email: clubSettings.receiptEmail,
      reference: clubSettings.receiptReference,
    })
    .from(clubSettings);
  return row ?? DEFAULT_SETTINGS.receipt;
}

/** Minimal `LedgerRow` columns needed for review-state and over-cash checks (no note/refs). */
export async function ledgerSummaryRowsOf(
  tx: Db | Tx,
  memberIds: readonly string[],
): Promise<Map<string, LedgerRow[]>> {
  const byMember = new Map<string, LedgerRow[]>(memberIds.map((id) => [id, []]));
  if (memberIds.length === 0) return byMember;
  const rows = await tx
    .select({
      memberId: ledgerEntry.memberId,
      id: ledgerEntry.id,
      kind: ledgerEntry.kind,
      amountSek: ledgerEntry.amountSek,
      reason: ledgerEntry.reason,
      createdAt: ledgerEntry.createdAt,
      reversesEntryId: ledgerEntry.reversesEntryId,
    })
    .from(ledgerEntry)
    .where(inArray(ledgerEntry.memberId, [...memberIds]))
    .orderBy(ledgerEntry.createdAt, ledgerEntry.id);
  for (const row of rows) {
    byMember.get(row.memberId)?.push({
      id: row.id,
      kind: row.kind,
      amountSek: row.amountSek,
      reason: row.reason,
      createdAt: row.createdAt.getTime(),
      reversesEntryId: row.reversesEntryId,
    });
  }
  return byMember;
}

/** Every ledger row of the given members, in FIFO order, grouped by member. */
export async function ledgerRowsOf(
  tx: Db | Tx,
  memberIds: readonly string[],
): Promise<Map<string, ReceiptLedgerRow[]>> {
  const byMember = new Map<string, ReceiptLedgerRow[]>(memberIds.map((id) => [id, []]));
  if (memberIds.length === 0) return byMember;
  const rows = await tx
    .select({
      memberId: ledgerEntry.memberId,
      id: ledgerEntry.id,
      kind: ledgerEntry.kind,
      amountSek: ledgerEntry.amountSek,
      reason: ledgerEntry.reason,
      createdAt: ledgerEntry.createdAt,
      reversesEntryId: ledgerEntry.reversesEntryId,
      note: ledgerEntry.note,
      eventId: ledgerEntry.eventId,
      passId: ledgerEntry.passId,
    })
    .from(ledgerEntry)
    .where(inArray(ledgerEntry.memberId, [...memberIds]))
    .orderBy(ledgerEntry.createdAt, ledgerEntry.id);
  for (const row of rows) {
    byMember.get(row.memberId)?.push({
      id: row.id,
      kind: row.kind,
      amountSek: row.amountSek,
      reason: row.reason,
      createdAt: row.createdAt.getTime(),
      reversesEntryId: row.reversesEntryId,
      note: row.note,
      eventId: row.eventId,
      passId: row.passId,
    });
  }
  return byMember;
}

/** The member's active `receipt_entry` rows with their receipt numbers and amounts. */
export async function activeEntriesOf(
  tx: Db | Tx,
  memberId: string,
): Promise<(ActiveReceiptEntry & { receiptId: string; amountSek: number })[]> {
  return tx
    .select({
      receiptId: receiptEntry.receiptId,
      ledgerEntryId: receiptEntry.ledgerEntryId,
      amountSek: receiptEntry.amountSek,
      receiptNumber: receipt.number,
    })
    .from(receiptEntry)
    .innerJoin(receipt, eq(receipt.id, receiptEntry.receiptId))
    .where(and(eq(receipt.memberId, memberId), eq(receiptEntry.active, true)));
}

const date = (value: string | Date): string =>
  typeof value === "string" ? value : value.toISOString().slice(0, 10);

/** Terms (all), and the series, events, passes and club fees the member's rows point at. */
async function contextFor(
  tx: Tx,
  memberId: string,
  rows: readonly ReceiptLedgerRow[],
): Promise<ReceiptContext> {
  const eventIds = [...new Set(rows.flatMap((r) => (r.eventId ? [r.eventId] : [])))];
  const passIds = [...new Set(rows.flatMap((r) => (r.passId ? [r.passId] : [])))];
  const terms = await tx.select().from(term);
  const events =
    eventIds.length === 0
      ? []
      : await tx
          .select({ id: event.id, seriesId: event.seriesId, startsAt: event.startsAt })
          .from(event)
          .where(inArray(event.id, eventIds));
  const passes =
    passIds.length === 0
      ? []
      : await tx
          .select({ id: pass.id, seriesId: pass.seriesId })
          .from(pass)
          .where(inArray(pass.id, passIds));
  const seriesIds = [
    ...new Set([
      ...events.flatMap((e) => (e.seriesId ? [e.seriesId] : [])),
      ...passes.map((p) => p.seriesId),
    ]),
  ];
  const seriesRows =
    seriesIds.length === 0
      ? []
      : await tx
          .select({ id: series.id, termId: series.termId })
          .from(series)
          .where(inArray(series.id, seriesIds));
  const fees = await tx
    .select({
      ledgerEntryId: clubFee.ledgerEntryId,
      clubYear: clubFee.clubYear,
      season: clubFee.season,
    })
    .from(clubFee)
    .where(eq(clubFee.memberId, memberId));
  return {
    terms: terms.map((t) => ({
      id: t.id,
      name: t.name,
      startsOn: date(t.startsOn),
      endsOn: date(t.endsOn),
      season: t.season,
      clubYear: t.clubYear,
    })),
    series: seriesRows,
    events: events.map((e) => ({ id: e.id, seriesId: e.seriesId, startsAt: e.startsAt.getTime() })),
    passes,
    clubFees: fees.flatMap((f) =>
      f.ledgerEntryId === null
        ? []
        : [{ ledgerEntryId: f.ledgerEntryId, clubYear: f.clubYear, season: f.season }],
    ),
  };
}

export interface MemberReceiptData {
  member: MemberRow;
  input: ReceiptInput;
  /** Active entries with amounts (for `memberReceiptedWithinCash`). */
  activeEntries: (ActiveReceiptEntry & { receiptId: string; amountSek: number })[];
}

/** Loads one member's receipt input inside an existing snapshot transaction. */
export async function loadMemberInputInTx(
  tx: Tx,
  memberId: string,
): Promise<{
  input: ReceiptInput;
  activeEntries: (ActiveReceiptEntry & { receiptId: string; amountSek: number })[];
}> {
  const rows = (await ledgerRowsOf(tx, [memberId])).get(memberId) ?? [];
  const activeEntries = await activeEntriesOf(tx, memberId);
  const context = await contextFor(tx, memberId, rows);
  return {
    input: { rows, context, activeReceiptEntries: activeEntries },
    activeEntries,
  };
}

/**
 * The domain input for one member, in one snapshot read (plan §6.1 step 1). Null when the
 * member doesn't exist. `extra` runs in the same snapshot (e.g. the recipient block).
 */
export async function loadMemberData<T = undefined>(
  db: Db,
  memberId: string,
  extra?: (tx: Tx) => Promise<T>,
): Promise<(MemberReceiptData & { extra: T }) | null> {
  return snapshotRead(db, async (tx) => {
    const who = await findMember(tx, memberId);
    if (!who) return null;
    const { input, activeEntries } = await loadMemberInputInTx(tx, memberId);
    const extraValue = (extra ? await extra(tx) : undefined) as T;
    return { member: who, input, activeEntries, extra: extraValue };
  });
}

/** Every `receipt_entry` row of the given receipts, grouped by receipt. */
export async function entriesOf(
  tx: Db | Tx,
  receiptIds: readonly string[],
): Promise<Map<string, { ledgerEntryId: string; amountSek: number }[]>> {
  const byReceipt = new Map<string, { ledgerEntryId: string; amountSek: number }[]>();
  if (receiptIds.length === 0) return byReceipt;
  const rows = await tx
    .select()
    .from(receiptEntry)
    .where(inArray(receiptEntry.receiptId, [...receiptIds]));
  for (const row of rows) {
    const list = byReceipt.get(row.receiptId) ?? [];
    list.push({ ledgerEntryId: row.ledgerEntryId, amountSek: row.amountSek });
    byReceipt.set(row.receiptId, list);
  }
  return byReceipt;
}

/** The receipt (any status) that replaced each given receipt id, keyed by the old id. */
export async function replacementsOf(
  tx: Db | Tx,
  receiptIds: readonly string[],
): Promise<Map<string, { id: string; number: string }>> {
  const map = new Map<string, { id: string; number: string }>();
  if (receiptIds.length === 0) return map;
  const rows = await tx
    .select({ id: receipt.id, number: receipt.number, replaces: receipt.replacesReceiptId })
    .from(receipt)
    .where(inArray(receipt.replacesReceiptId, [...receiptIds]));
  for (const row of rows)
    if (row.replaces) map.set(row.replaces, { id: row.id, number: row.number });
  return map;
}

export const issuedOn = (row: Pick<ReceiptRow, "issuedAt">): string => stockholmDate(row.issuedAt);

/** The frozen, drawable snapshot. Only ever built for an active receipt (⚑4). */
export function snapshotOf(row: ReceiptRow): ReceiptSnapshot {
  return {
    id: row.id,
    number: row.number,
    issuedOn: issuedOn(row),
    periodLabel: row.periodLabel,
    payer: { name: row.payerName, address: row.payerAddress, personnummer: row.personnummer },
    recipient: row.recipientSnapshot as ReceiptRecipient,
    lines: row.lines as ReceiptLine[],
    totalSek: row.totalSek,
    layoutVersion: row.layoutVersion,
    status: "active",
  };
}

export function listItemOf(
  row: ReceiptListRow,
  memberName: string,
  needsReview: boolean,
  replacement: { id: string; number: string } | undefined,
): ReceiptListItem {
  return {
    id: row.id,
    number: row.number,
    periodLabel: row.periodLabel,
    periodKind: row.periodKind,
    issuedOn: issuedOn(row),
    totalSek: row.totalSek,
    status: row.status,
    needsReview: row.status === "active" && needsReview,
    memberId: row.memberId,
    memberName,
    replacedById: row.status === "replaced" ? (replacement?.id ?? null) : null,
    replacedByNumber: row.status === "replaced" ? (replacement?.number ?? null) : null,
    voidReason: row.status === "voided" ? row.voidReason : null,
  };
}

/**
 * Over-cash check per member (review of #234, fix 1): the member's ACTIVE receipts must never
 * state more kronor than they paid in cash. `rows` must hold every active receipt of each
 * member it covers, with its entries in `entries`.
 */
export function cashByMember(
  rows: readonly Pick<ReceiptRow, "id" | "memberId" | "status">[],
  entries: ReadonlyMap<string, { ledgerEntryId: string; amountSek: number }[]>,
  ledger: ReadonlyMap<string, LedgerRow[]>,
): Map<string, ReceiptedWithinCash> {
  const activeByMember = new Map<string, { amountSek: number }[]>();
  for (const row of rows) {
    if (row.status !== "active") continue;
    const list = activeByMember.get(row.memberId) ?? [];
    list.push(...(entries.get(row.id) ?? []));
    activeByMember.set(row.memberId, list);
  }
  return new Map(
    [...activeByMember].map(([memberId, active]) => [
      memberId,
      memberReceiptedWithinCash(ledger.get(memberId) ?? [], active),
    ]),
  );
}

/** Review state of one active receipt plus the member's over-cash result. */
export interface ReceiptReview {
  state: ReviewState;
  cash: ReceiptedWithinCash;
  /**
   * Changed and not acknowledged, OR the member's receipts exceed their cash. Over-cash is
   * never silenced by an acknowledgement.
   */
  needsReview: boolean;
}

export function combineReview(state: ReviewState, cash: ReceiptedWithinCash): ReceiptReview {
  return { state, cash, needsReview: state.needsReview || !cash.ok };
}

/**
 * Review of each ACTIVE receipt in `rows`, from its member's ledger rows and active entries.
 * Indexes each member's ledger (`assertUniqueRowIds`, `itemize`, `chargeCovers`) once.
 */
export async function reviewStates(
  rows: readonly Pick<ReceiptRow, "id" | "memberId" | "status" | "reviewAckHash">[],
  entries: ReadonlyMap<string, { ledgerEntryId: string; amountSek: number }[]>,
  ledger: ReadonlyMap<string, LedgerRow[]>,
): Promise<Map<string, ReceiptReview>> {
  const activeByMember = new Map<
    string,
    Pick<ReceiptRow, "id" | "memberId" | "status" | "reviewAckHash">[]
  >();
  for (const row of rows) {
    if (row.status !== "active") continue;
    const list = activeByMember.get(row.memberId) ?? [];
    list.push(row);
    activeByMember.set(row.memberId, list);
  }
  const reviews = new Map<string, ReceiptReview>();
  for (const [memberId, memberRows] of activeByMember) {
    const index = indexMemberLedger(ledger.get(memberId) ?? []);
    const memberEntries = memberRows.flatMap((row) => entries.get(row.id) ?? []);
    const cash = withinCashFromIndex(index, memberEntries);
    for (const row of memberRows) {
      const state = await reviewStateFromIndex(index, entries.get(row.id) ?? [], row.reviewAckHash);
      reviews.set(row.id, combineReview(state, cash));
    }
  }
  return reviews;
}

/** The detail row the admin sheet shows while the member's receipts exceed their cash. */
export function overCashDetail(
  cash: ReceiptedWithinCash,
): AdminReceiptView["reviewDetail"][number] {
  return {
    entryId: "over_cash",
    label: "Receipts exceed cash paid",
    was: `${formatCurrency(cash.receiptedSek)} receipted`,
    now: `${formatCurrency(cash.cashSek)} paid`,
  };
}

/** `410 receipt_not_active` body: status fields only, never lines, payer or recipient (⚑4). */
export function notActiveBody(
  row: ReceiptRow,
  replacement: { id: string; number: string } | undefined,
) {
  return {
    error: "receipt_not_active" as const,
    status: row.status,
    replacedById: row.status === "replaced" ? (replacement?.id ?? null) : null,
    replacedByNumber: row.status === "replaced" ? (replacement?.number ?? null) : null,
    voidReason: row.status === "voided" ? row.voidReason : null,
  };
}

/** A receipt found by id or by its idempotency key, with its replacement (if replaced). */
export async function findReceiptForReply(
  db: Db,
  by: { id: string } | { idempotencyKey: string },
): Promise<{ row: ReceiptRow; replacement: { id: string; number: string } | undefined } | null> {
  return snapshotRead(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(receipt)
      .where("id" in by ? eq(receipt.id, by.id) : eq(receipt.idempotencyKey, by.idempotencyKey));
    if (!row) return null;
    const replacement =
      row.status === "replaced" ? (await replacementsOf(tx, [row.id])).get(row.id) : undefined;
    return { row, replacement };
  });
}

/** A member's receipts (list columns only), newest first (callers re-sort). */
export function receiptsOfMember(tx: Db | Tx, memberId: string): Promise<ReceiptListRow[]> {
  return tx
    .select(LIST_RECEIPT_COLUMNS)
    .from(receipt)
    .where(eq(receipt.memberId, memberId))
    .orderBy(desc(receipt.issuedAt), desc(receipt.number));
}

const REASON_LABEL: Record<string, string> = {
  pass: "Pass",
  adhoc: "Drop-in",
  guest: "Guest",
  club_fee: "Club fee",
  manual: "Fee",
};

const STATUS_TEXT: Record<string, string> = {
  reversed: "reversed",
  unpaid: "unpaid",
  partly_paid: "partly paid",
  missing: "missing from the ledger",
};

/** `reviewDetail` rows for the admin sheet: `Pass Spring 2027: was 1 200 kr paid, now reversed`. */
export function reviewDetailOf(
  state: ReviewState,
  input: ReceiptInput,
): AdminReceiptView["reviewDetail"] {
  const byId = new Map(classifyCharges(input).map((c) => [c.entry.id, c]));
  const terms = new Map(input.context.terms.map((t) => [t.id, t]));
  return state.detail
    .filter((d) => d.changed)
    .map((d) => {
      const charge = byId.get(d.ledgerEntryId);
      let label = "Charge";
      if (charge) {
        const reason = REASON_LABEL[charge.entry.reason] ?? "Charge";
        const termId = attributeCharge(charge, input.context).termId;
        const t = termId === null ? undefined : terms.get(termId);
        label =
          charge.entry.reason === "manual" && charge.entry.note.trim() !== ""
            ? charge.entry.note.trim()
            : t
              ? `${reason} ${termLabelEnglish(t)}`
              : reason;
      }
      return {
        entryId: d.ledgerEntryId,
        label,
        was: `${formatCurrency(d.wasSek)} paid`,
        now:
          d.status === "paid"
            ? `${formatCurrency(d.nowSek)} paid`
            : (STATUS_TEXT[d.status] ?? d.status),
      };
    });
}
