/**
 * Receipt writes (S12.5, plan §6.1). Each runs in ONE short transaction with no network calls
 * (Hyperdrive allows 2 connections). The ledger is never written: receipts only reference it.
 *
 * After insert, a receipt only ever changes `status`, `status_changed_*`, `void_reason` and
 * `review_ack_*`, and `receipt_entry.active` only flips true → false (`wiring.test.ts`).
 */
import { and, eq, sql } from "drizzle-orm";

import { member, receipt, receiptEntry, receiptNumberSeq } from "../../../db/schema";
import {
  formatReceiptNumber,
  indexMemberLedger,
  MAX_RECEIPT_SEQ,
  ReceiptError,
  receiptIssueDate,
  reviewStateFromIndex,
  sha256Hex,
  uiPeriodLabel,
  withinCashFromIndex,
} from "../../domain/receipts";
import { CURRENT_LAYOUT_VERSION } from "../../domain/receipts/layout-version";
import type { ReceiptLine, ReceiptPeriodRef, ReceiptRecipient } from "../../domain/receipts/types";
import { audit } from "../core/audit";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";
import { isUniqueViolation } from "../core/db/errors";
import type { CurrentMember } from "../core/ports";
import { createNotifyPort } from "../notifications/notify";
import { Refused } from "./http";
import { activeEntriesOf, findReceiptForReply, ledgerSummaryRowsOf, type ReceiptRow } from "./read";
import type { ValidPayer } from "./validate";

/** Takes the next gap-free number for `year` atomically via `UPDATE ... RETURNING`. */
async function nextNumber(tx: Tx, year: number): Promise<string> {
  await tx.insert(receiptNumberSeq).values({ year }).onConflictDoNothing();
  const [row] = await tx
    .update(receiptNumberSeq)
    .set({ lastSeq: sql`${receiptNumberSeq.lastSeq} + 1` })
    .where(
      and(eq(receiptNumberSeq.year, year), sql`${receiptNumberSeq.lastSeq} < ${MAX_RECEIPT_SEQ}`),
    )
    .returning({ lastSeq: receiptNumberSeq.lastSeq });
  if (!row) {
    // At 9999 this throws before the CHECK constraint fires, rolling back cleanly as 409.
    throw new ReceiptError(
      "receipt_sequence_exhausted",
      `year ${String(year)} is past ${String(MAX_RECEIPT_SEQ)} receipts`,
    );
  }
  return formatReceiptNumber(year, row.lastSeq);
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
  /** Reissue copies the old receipt's acknowledgement (hash, when and by whom) unchanged. */
  reviewAck: { hash: string; at: Date | null; by: string | null } | null;
}

interface WriteDeps {
  db: Db;
  clock: Clock;
  actor: CurrentMember;
}

/** Inserts the receipt and its entries; numbers it; never touches the ledger. */
/**
 * Inserts the receipt and its entries under `number`. Lock order, the same on every path
 * (reviewer B, F3): the old receipt (reissue only), then the number row, then `receipt_entry`.
 */
async function insertReceipt(
  tx: Tx,
  now: Date,
  actor: CurrentMember,
  number: string,
  input: NewReceipt,
): Promise<ReceiptRow> {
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
      reviewAckHash: input.reviewAck?.hash ?? null,
      reviewAckAt: input.reviewAck?.at ?? null,
      reviewAckBy: input.reviewAck?.by ?? null,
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
  const [target] = await tx
    .select({ status: member.status })
    .from(member)
    .where(eq(member.id, row.memberId));
  if (!target || target.status === "erased") return;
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
    // Never the personnummer, not even masked (S12.5 item 14): only whether one was given.
    hasPersonnummer: row.personnummer !== null,
  };
}

/** Outcome of an issue or reissue: a new receipt, or the one already stored under the key. */
export type WriteResult =
  | { created: true; row: ReceiptRow }
  | { created: false; row: ReceiptRow; replacement: { id: string; number: string } | undefined };

/**
 * A database error from a receipts write, stripped of its text. Drizzle's error message lists
 * every insert parameter (payer, address, personnummer), so it must never reach a log line
 * (review of #234, fix 3). The Postgres code and constraint are kept for diagnosis.
 */
export class ReceiptWriteError extends Error {
  constructor(error: unknown) {
    const pg = pgFields(error);
    super(
      `receipts: write failed (${pg.code ?? "unknown"}${pg.constraint ? `, ${pg.constraint}` : ""})`,
    );
    this.name = "ReceiptWriteError";
  }
}

function pgFields(error: unknown): { code?: string; constraint?: string } {
  for (let e: unknown = error, depth = 0; e && depth < 3; depth++) {
    const pg = e as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (typeof pg.code === "string") {
      return {
        code: pg.code,
        ...(typeof pg.constraint === "string" ? { constraint: pg.constraint } : {}),
      };
    }
    e = pg.cause;
  }
  return {};
}

/** Runs a write and never lets a raw database error (and its parameters) escape. */
async function scrubbed<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Refused || error instanceof ReceiptError) throw error;
    if (isRetryable(error)) throw new Refused(409, "retry");
    throw new ReceiptWriteError(error);
  }
}

/** Deadlock (40P01) or serialization failure (40001): nothing was written; try again. */
function isRetryable(error: unknown): boolean {
  const { code } = pgFields(error);
  return code === "40P01" || code === "40001";
}

/** Maps the concurrency outcomes of an issue/reissue transaction (plan §6.1 step 6). */
async function guarded(
  db: Db,
  idempotencyKey: string,
  fn: () => Promise<ReceiptRow>,
): Promise<WriteResult> {
  try {
    return { created: true, row: await fn() };
  } catch (error) {
    if (error instanceof Refused || error instanceof ReceiptError) throw error;
    if (isRetryable(error)) throw new Refused(409, "retry");
    // A concurrent issue took an entry: everything, including the number, rolled back.
    if (isUniqueViolation(error, "receipt_entry_one_active")) {
      throw new Refused(409, "preview_stale");
    }
    // The same request already wrote its receipt (its HTTP record was lost, or two copies of
    // one request raced): answer with that receipt, active or not.
    if (
      isUniqueViolation(error, "receipt_idempotency_key_unique") ||
      isUniqueViolation(error, "receipt_pkey")
    ) {
      const found = await findReceiptForReply(db, { idempotencyKey });
      if (found) return { created: false, row: found.row, replacement: found.replacement };
    }
    throw new ReceiptWriteError(error);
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
export function issueReceipt(deps: WriteDeps, input: IssueInput): Promise<WriteResult> {
  const { db, clock, actor } = deps;
  return guarded(db, input.keys.idempotencyKey, () =>
    db.transaction(async (tx) => {
      // Year and issue date come from the one Clock reading the request took.
      const number = await nextNumber(tx, receiptIssueDate(input.now).year);
      const row = await insertReceipt(tx, input.now, actor, number, {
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
        reviewAck: null,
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
      return row;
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
export function reissueReceipt(deps: WriteDeps, input: ReissueInput): Promise<WriteResult> {
  const { db, clock, actor } = deps;
  return guarded(db, input.keys.idempotencyKey, () =>
    db.transaction(async (tx) => {
      const old = await lockReceipt(tx, input.receiptId, input.ownerId);
      // The number BEFORE touching receipt_entry, the same order as issue: issue holds the
      // number lock while it inserts entries, so taking it after deactivating entries here
      // deadlocked against a parallel issue (reviewer B, F3).
      const number = await nextNumber(tx, receiptIssueDate(input.now).year);
      const oldEntries = await tx
        .select({ ledgerEntryId: receiptEntry.ledgerEntryId, amountSek: receiptEntry.amountSek })
        .from(receiptEntry)
        .where(eq(receiptEntry.receiptId, old.id));
      await tx
        .update(receipt)
        .set({ status: "replaced", statusChangedAt: input.now, statusChangedBy: actor.id })
        .where(eq(receipt.id, old.id));
      await deactivateEntries(tx, old.id);
      const row = await insertReceipt(tx, input.now, actor, number, {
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
        reviewAck:
          old.reviewAckHash === null
            ? null
            : { hash: old.reviewAckHash, at: old.reviewAckAt, by: old.reviewAckBy },
      });
      await audit(
        tx,
        clock,
        {
          actorId: actor.id,
          action: "receipt.reissue",
          entity: "receipt",
          entityId: row.id,
          before: { receiptId: old.id, number: old.number, status: "active" },
          after: { ...auditAfter(row), replacesReceiptId: old.id },
        },
        `aud_receipt-reissue:${row.id}`,
      );
      await notifyMember(tx, clock, actor, row);
      return row;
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
  await scrubbed(() =>
    db.transaction(async (tx) => {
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
          },
          after: { number: row.number, status: "voided", reason },
        },
        `aud_receipt-void:${row.id}`,
      );
    }),
  );
}

/**
 * Keep As Is: locks the receipt and verifies both `stateHash` (409 `review_state_changed`) and
 * the over-cash guard (409 `over_cash`) in one REPEATABLE READ transaction without extra context
 * queries. A repeat with the hash already stored writes nothing (still refuses over-cash).
 */
export async function keepReceipt(
  deps: WriteDeps,
  receiptId: string,
  stateHash: string,
): Promise<void> {
  const { db, clock, actor } = deps;
  await scrubbed(() =>
    db.transaction(
      async (tx) => {
        const row = await lockReceipt(tx, receiptId, null);
        const rows = (await ledgerSummaryRowsOf(tx, [row.memberId])).get(row.memberId) ?? [];
        const activeEntries = await activeEntriesOf(tx, row.memberId);
        const entries = activeEntries.filter((e) => e.receiptId === row.id);
        const index = indexMemberLedger(rows);
        const state = await reviewStateFromIndex(index, entries, row.reviewAckHash);
        if (state.stateHash !== stateHash) throw new Refused(409, "review_state_changed");
        if (!withinCashFromIndex(index, activeEntries).ok) throw new Refused(409, "over_cash");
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
      },
      { isolationLevel: "repeatable read" },
    ),
  );
}
