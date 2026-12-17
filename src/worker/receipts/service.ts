/**
 * Receipt writes (S12.5, plan §6.1). Each runs in ONE short transaction with no network calls
 * (Hyperdrive allows 2 connections). The ledger is never written: receipts only reference it.
 *
 * After insert, a receipt only ever changes `status`, `status_changed_*`, `void_reason` and
 * `review_ack_*`, and `receipt_entry.active` only flips true → false (`wiring.test.ts`).
 */
import { and, eq, sql } from "drizzle-orm";

import { receipt, receiptEntry, receiptNumberSeq } from "../../../db/schema";
import { formatReceiptNumber, receiptIssueDate, sha256Hex } from "../../domain/receipts";
import { CURRENT_LAYOUT_VERSION } from "../../domain/receipts/layout-version";
import type {
  ReceiptLine,
  ReceiptPeriodRef,
  ReceiptRecipient,
  ReceiptSnapshot,
} from "../../domain/receipts/types";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import type { CurrentMember } from "../core/ports";
import { createNotifyPort } from "../notifications/notify";
import { isUniqueViolation, Refused } from "./http";
import { snapshotOf, type ReceiptRow } from "./read";
import type { ValidPayer } from "./validate";

/** Takes the next gap-free number for `year` under a row lock (plan §6.1 step 4). */
async function nextNumber(tx: Tx, year: number): Promise<string> {
  await tx.insert(receiptNumberSeq).values({ year }).onConflictDoNothing();
  await tx
    .select({ year: receiptNumberSeq.year })
    .from(receiptNumberSeq)
    .where(eq(receiptNumberSeq.year, year))
    .for("update");
  const [row] = await tx
    .update(receiptNumberSeq)
    .set({ lastSeq: sql`${receiptNumberSeq.lastSeq} + 1` })
    .where(eq(receiptNumberSeq.year, year))
    .returning({ lastSeq: receiptNumberSeq.lastSeq });
  if (!row) throw new Error("receipts: sequence row missing");
  // Past 9999 this throws receipt_sequence_exhausted and the increment rolls back.
  return formatReceiptNumber(year, row.lastSeq);
}

/** `••76`: the last two digits only, as the UI shows it. Audit rows never hold the number. */
export function maskPersonnummer(pnr: string | null): string | null {
  return pnr === null ? null : `••${pnr.slice(-2)}`;
}

/** English period label for the inbox notice (same mapping as the UI kit's `periodLabelForUi`). */
export function uiPeriodLabel(swedish: string): string {
  const match = /^(Vårtermin|Hösttermin|Verksamhetsår|Kalenderår) (.+)$/.exec(swedish);
  if (!match) return swedish;
  const rest = match[2] ?? "";
  switch (match[1]) {
    case "Vårtermin":
      return `Spring ${rest}`;
    case "Hösttermin":
      return `Fall ${rest}`;
    case "Verksamhetsår":
      return `Club Year ${rest}`;
    default:
      return rest;
  }
}

/** The receipt's own idempotency key: actor + route + HTTP key. The id is derived from it. */
export async function receiptKeys(
  actorId: string,
  route: string,
  httpKey: string,
): Promise<{ id: string; idempotencyKey: string }> {
  const idempotencyKey = `${actorId}:${route}:${httpKey}`;
  return { id: `rcp_${(await sha256Hex(idempotencyKey)).slice(0, 32)}`, idempotencyKey };
}

interface NewReceipt {
  id: string;
  idempotencyKey: string;
  memberId: string;
  ref: ReceiptPeriodRef;
  periodLabel: string;
  payer: ValidPayer;
  recipient: ReceiptRecipient;
  lines: ReceiptLine[];
  entries: readonly { ledgerEntryId: string; amountSek: number }[];
  replacesReceiptId: string | null;
  reviewAckHash: string | null;
}

interface WriteDeps {
  db: Db;
  clock: Clock;
  actor: CurrentMember;
}

/** Inserts the receipt and its entries; numbers it; never touches the ledger. */
async function insertReceipt(
  tx: Tx,
  now: Date,
  actor: CurrentMember,
  input: NewReceipt,
): Promise<ReceiptRow> {
  // Year and issue date come from the one Clock reading the request took.
  const number = await nextNumber(tx, receiptIssueDate(now).year);
  const totalSek = input.lines.reduce((sum, line) => sum + line.sumSek, 0);
  const entrySum = input.entries.reduce((sum, e) => sum + e.amountSek, 0);
  if (totalSek !== entrySum) throw new Error("receipts: line total differs from entry total");
  const [row] = await tx
    .insert(receipt)
    .values({
      id: input.id,
      number,
      memberId: input.memberId,
      periodKind: input.ref.kind,
      periodKey: input.ref.key,
      periodLabel: input.periodLabel,
      issuedAt: now,
      issuedBy: actor.id,
      status: "active",
      replacesReceiptId: input.replacesReceiptId,
      reviewAckHash: input.reviewAckHash,
      reviewAckAt: input.reviewAckHash === null ? null : now,
      reviewAckBy: input.reviewAckHash === null ? null : actor.id,
      payerName: input.payer.name,
      payerAddress: input.payer.address,
      personnummer: input.payer.personnummer,
      recipientSnapshot: input.recipient,
      lines: input.lines,
      totalSek,
      layoutVersion: CURRENT_LAYOUT_VERSION,
      idempotencyKey: input.idempotencyKey,
    })
    .returning();
  if (!row) throw new Error("receipts: insert returned no row");
  await tx.insert(receiptEntry).values(
    input.entries.map((e) => ({
      receiptId: row.id,
      ledgerEntryId: e.ledgerEntryId,
      amountSek: e.amountSek,
      active: true,
    })),
  );
  return row;
}

/** Admin-issued for someone else: an inbox item only, never a push (D21, plan §6.1 step 8). */
async function notifyMember(tx: Tx, clock: Clock, actor: CurrentMember, row: ReceiptRow) {
  if (actor.id === row.memberId) return;
  await createNotifyPort({ db: tx, clock }).notify({
    memberId: row.memberId,
    category: "payment_status",
    title: `Receipt ${row.number} Ready`,
    body: `Your receipt for ${uiPeriodLabel(row.periodLabel)} is ready in Money.`,
    link: "/money/receipts",
    push: false,
    idempotencyKey: `receipt-ready:${row.id}`,
  });
}

function auditAfter(row: ReceiptRow) {
  return {
    number: row.number,
    memberId: row.memberId,
    periodKind: row.periodKind,
    periodKey: row.periodKey,
    totalSek: row.totalSek,
    lineCount: (row.lines as unknown[]).length,
    layoutVersion: row.layoutVersion,
    payerName: row.payerName,
    hasAddress: row.payerAddress !== null,
    personnummer: maskPersonnummer(row.personnummer),
  };
}

/** A replay whose HTTP record was lost: the receipt with this key already exists. */
async function existingByKey(db: Db, idempotencyKey: string): Promise<ReceiptSnapshot | null> {
  const [row] = await db.select().from(receipt).where(eq(receipt.idempotencyKey, idempotencyKey));
  return row && row.status === "active" ? snapshotOf(row) : null;
}

/** Maps the concurrency outcomes of an issue/reissue transaction (plan §6.1 step 6). */
async function guarded(
  db: Db,
  idempotencyKey: string,
  fn: () => Promise<ReceiptSnapshot>,
): Promise<ReceiptSnapshot> {
  try {
    return await fn();
  } catch (error) {
    // A concurrent issue took an entry: everything, including the number, rolled back.
    if (isUniqueViolation(error, "receipt_entry_one_active"))
      throw new Refused(409, "preview_stale");
    if (
      isUniqueViolation(error, "receipt_idempotency_key_unique") ||
      isUniqueViolation(error, "receipt_pkey")
    ) {
      const existing = await existingByKey(db, idempotencyKey);
      if (existing) return existing;
    }
    throw error;
  }
}

export interface IssueInput {
  keys: { id: string; idempotencyKey: string };
  memberId: string;
  /** `clock.now()`, read once per request: drives the number's year and `issued_at`. */
  now: Date;
  ref: ReceiptPeriodRef;
  periodLabel: string;
  payer: ValidPayer;
  recipient: ReceiptRecipient;
  lines: ReceiptLine[];
  entries: readonly { ledgerEntryId: string; receiptableSek: number }[];
}

/** Plan §6.1 steps 4–9: number, insert, audit, notify, commit. */
export function issueReceipt(deps: WriteDeps, input: IssueInput): Promise<ReceiptSnapshot> {
  const { db, clock, actor } = deps;
  return guarded(db, input.keys.idempotencyKey, () =>
    db.transaction(async (tx) => {
      const row = await insertReceipt(tx, input.now, actor, {
        ...input.keys,
        memberId: input.memberId,
        ref: input.ref,
        periodLabel: input.periodLabel,
        payer: input.payer,
        recipient: input.recipient,
        lines: input.lines,
        entries: input.entries.map((e) => ({
          ledgerEntryId: e.ledgerEntryId,
          amountSek: e.receiptableSek,
        })),
        replacesReceiptId: null,
        reviewAckHash: null,
      });
      await audit(
        tx,
        clock,
        {
          actorId: actor.id,
          action: "receipt.issue",
          entity: "receipt",
          entityId: row.id,
          after: auditAfter(row),
        },
        `aud_receipt-issue:${row.id}`,
      );
      await notifyMember(tx, clock, actor, row);
      return snapshotOf(row);
    }),
  );
}

/** Locks a receipt. `memberId` set (member routes): another member's receipt is 404. */
async function lockReceipt(tx: Tx, id: string, memberId: string | null): Promise<ReceiptRow> {
  const [row] = await tx.select().from(receipt).where(eq(receipt.id, id)).for("update");
  if (!row || (memberId !== null && row.memberId !== memberId)) {
    throw new Refused(404, "receipt_not_found");
  }
  if (row.status !== "active") throw new Refused(409, "not_active");
  return row;
}

async function deactivateEntries(tx: Tx, receiptId: string): Promise<void> {
  await tx
    .update(receiptEntry)
    .set({ active: false })
    .where(and(eq(receiptEntry.receiptId, receiptId), eq(receiptEntry.active, true)));
}

export interface ReissueInput {
  keys: { id: string; idempotencyKey: string };
  receiptId: string;
  /** Member routes: the caller's id (another member's receipt is 404). Admin: null. */
  ownerId: string | null;
  /** `clock.now()`, read once per request. */
  now: Date;
  payer: ValidPayer;
  recipient: ReceiptRecipient;
  /**
   * The old receipt's lines with the new, validated descriptions. Lines are frozen, so the
   * caller builds them from its read of the old receipt.
   */
  lines: ReceiptLine[];
}

/**
 * Reissue (plan §6.1): lock the old receipt (must be active), mark it `replaced`, free its
 * entries, and insert a new receipt with the SAME entries and amounts, a new number, the new
 * payer and descriptions, the current recipient block and the current layout version.
 */
export function reissueReceipt(deps: WriteDeps, input: ReissueInput): Promise<ReceiptSnapshot> {
  const { db, clock, actor } = deps;
  return guarded(db, input.keys.idempotencyKey, () =>
    db.transaction(async (tx) => {
      const old = await lockReceipt(tx, input.receiptId, input.ownerId);
      const oldEntries = await tx
        .select({ ledgerEntryId: receiptEntry.ledgerEntryId, amountSek: receiptEntry.amountSek })
        .from(receiptEntry)
        .where(eq(receiptEntry.receiptId, old.id));
      await tx
        .update(receipt)
        .set({ status: "replaced", statusChangedAt: input.now, statusChangedBy: actor.id })
        .where(eq(receipt.id, old.id));
      await deactivateEntries(tx, old.id);
      const row = await insertReceipt(tx, input.now, actor, {
        ...input.keys,
        memberId: old.memberId,
        ref: { kind: old.periodKind, key: old.periodKey },
        periodLabel: old.periodLabel,
        payer: input.payer,
        recipient: input.recipient,
        lines: input.lines,
        entries: oldEntries,
        replacesReceiptId: old.id,
        // Same entries and amounts → same review state: a "Keep As Is" stays kept.
        reviewAckHash: old.reviewAckHash,
      });
      await audit(
        tx,
        clock,
        {
          actorId: actor.id,
          action: "receipt.reissue",
          entity: "receipt",
          entityId: row.id,
          before: {
            receiptId: old.id,
            number: old.number,
            status: "active",
            personnummer: maskPersonnummer(old.personnummer),
          },
          after: { ...auditAfter(row), replacesReceiptId: old.id },
        },
        `aud_receipt-reissue:${row.id}`,
      );
      await notifyMember(tx, clock, actor, row);
      return snapshotOf(row);
    }),
  );
}

/** Void (plan §6.1): lock, mark `voided` with the reason, free the entries, audit. */
export async function voidReceipt(
  deps: WriteDeps,
  receiptId: string,
  reason: string,
): Promise<void> {
  const { db, clock, actor } = deps;
  await db.transaction(async (tx) => {
    const row = await lockReceipt(tx, receiptId, null);
    await tx
      .update(receipt)
      .set({
        status: "voided",
        statusChangedAt: clock.now(),
        statusChangedBy: actor.id,
        voidReason: reason,
      })
      .where(eq(receipt.id, row.id));
    await deactivateEntries(tx, row.id);
    await audit(
      tx,
      clock,
      {
        actorId: actor.id,
        action: "receipt.void",
        entity: "receipt",
        entityId: row.id,
        before: {
          number: row.number,
          status: "active",
          personnummer: maskPersonnummer(row.personnummer),
        },
        after: { number: row.number, status: "voided", reason },
      },
      `aud_receipt-void:${row.id}`,
    );
  });
}

/**
 * Keep As Is: record the current review state hash as acknowledged. The caller has already
 * checked the hash and the over-cash guard against one ledger read; this re-checks the status
 * under the lock. A repeat with the hash already stored writes nothing.
 */
export async function keepReceipt(
  deps: WriteDeps,
  receiptId: string,
  stateHash: string,
): Promise<void> {
  const { db, clock, actor } = deps;
  await db.transaction(async (tx) => {
    const row = await lockReceipt(tx, receiptId, null);
    if (row.reviewAckHash === stateHash) return;
    const now = clock.now();
    await tx
      .update(receipt)
      .set({ reviewAckHash: stateHash, reviewAckAt: now, reviewAckBy: actor.id })
      .where(eq(receipt.id, row.id));
    await audit(
      tx,
      clock,
      {
        actorId: actor.id,
        action: "receipt.keep",
        entity: "receipt",
        entityId: row.id,
        before: { number: row.number, reviewAckHash: row.reviewAckHash },
        after: { number: row.number, reviewAckHash: stateHash },
      },
      // A state can recur (h1 → h2 → h1), so the id carries the instant, not just the hash.
      `aud_receipt-keep:${row.id}:${String(now.getTime())}`,
    );
  });
}
