/**
 * Receipts API (S12.5, RECEIPTS-PLAN-v6 §6). Every route is under /api/v1 and needs both
 * FLAG_RECEIPTS and FLAG_MONEY (404 otherwise). Member routes take the member guard with
 * `allowInactive` (exited members keep their receipts); admin routes take the admin guard.
 * Every POST needs an `Idempotency-Key`. Another member's receipt is 404, never 403.
 *
 * Each request reads the ledger at most once (`read.ts`, one snapshot transaction) and then
 * writes in one short transaction (`service.ts`). Docs: docs/areas/receipts.md.
 */
import { and, desc, eq, ilike, inArray, or, type SQL } from "drizzle-orm";
import { Hono, type Context, type MiddlewareHandler } from "hono";

import { member, receipt } from "../../../db/schema";
import {
  assertHasEntries,
  buildStatement,
  indexMemberLedger,
  isWellFormed,
  listPeriodOptions,
  memberReceiptedWithinCash,
  parsePeriodRef,
  receiptIssueDate,
  reviewStateFromIndex,
  statementHash,
  withinCashFromIndex,
} from "../../domain/receipts";
import type {
  AdminReceiptView,
  ReceiptLine,
  ReceiptPeriodKind,
  ReceiptListItem,
  ReceiptPreview,
} from "../../domain/receipts/types";
import { flagsFromEnv } from "../config/flags";
import { contextMiddleware } from "../core/context";
import { idempotent as createIdempotent, SKIP_IDEMPOTENCY_STORE_HEADER } from "../core/idempotency";
import { requireActor, requireGuard } from "../core/permissions";
import type { Tx } from "../core/db/client";
import type { AppEnv } from "../types";
import {
  jsonBody,
  parseIssueBody,
  parseReissueBody,
  parseStateHash,
  parseVoidReason,
  Refused,
  respond,
} from "./http";
import {
  activeEntriesOf,
  combineReview,
  entriesOf,
  findMember,
  findReceiptForReply,
  issuedOn,
  ledgerSummaryRowsOf,
  LIST_RECEIPT_COLUMNS,
  listItemOf,
  loadMemberData,
  loadMemberInputInTx,
  loadRecipient,
  notActiveBody,
  overCashDetail,
  receiptsOfMember,
  replacementsOf,
  reviewDetailOf,
  reviewStates,
  snapshotOf,
  snapshotRead,
  type ReceiptListRow,
  type ReceiptRow,
} from "./read";
import { issueReceipt, keepReceipt, receiptKeys, reissueReceipt, voidReceipt } from "./service";
import {
  describedLines,
  printableLines,
  printablePeriodLabel,
  printableRecipient,
  validPayer,
} from "./validate";

/**
 * Both flags on, else 404. Runs right after the guard, so signed-out (401) and pending (403)
 * callers are refused first, like every other /api/v1 route (`members/join.db.test.ts` sweep);
 * any caller the guard admits gets 404 while the area is off.
 */
const flagGate: MiddlewareHandler<AppEnv> = async (c, next) => {
  const flags = flagsFromEnv(c.env as unknown as Record<string, unknown>);
  if (flags.receipts !== true || flags.money !== true) return c.json({ error: "not_found" }, 404);
  await next();
};

const context = contextMiddleware();
const memberGuard = requireGuard("member", { allowInactive: true });
const adminGuard = requireGuard("admin");
/**
 * Scoped per actor and concrete path, so one key can't replay across receipts or members.
 * Receipts POSTs (review of #234, fix 2):
 * - a 4xx is not kept: the claim is released, so the same key (e.g. S12.8's deterministic
 *   `bulk-receipt:{kind}:{key}:{memberId}`) can retry once the problem is fixed;
 * - a 201 snapshot is stored as a PII-free locator `{ receiptId }`, never the payer, address,
 *   personnummer or lines, and a replay rebuilds the answer from the database: the snapshot
 *   while the receipt is active, 410 `receipt_not_active` (status only) once it isn't (⚑4).
 */
const idempotent = createIdempotent((c) => `POST ${c.req.path}`, {
  cacheClientErrors: false,
  storeResponse: storeLocator,
  replayResponse: replayLocator,
});

/** The stored form of a receipts POST answer: `{ receiptId }` for a snapshot, else the body. */
async function storeLocator(res: Response): Promise<string> {
  const text = await res.text();
  if (res.status !== 201) return text;
  const body = JSON.parse(text) as { id?: unknown };
  if (typeof body.id !== "string") throw new Error("receipts: 201 without a receipt id");
  return JSON.stringify({ receiptId: body.id });
}

/** Rebuilds a replay from a locator; anything else (void, keep) replays as stored. */
async function replayLocator(c: Context<AppEnv>, stored: string): Promise<Response | null> {
  const parsed = JSON.parse(stored) as { receiptId?: unknown };
  if (typeof parsed.receiptId !== "string") return null;
  const found = await findReceiptForReply(c.var.db, { id: parsed.receiptId });
  if (!found) return c.json({ error: "receipt_not_found" }, 404);
  return receiptReply(c, found.row, found.replacement);
}

/** Plan §6 "within the last 3 years": the current Stockholm year and the two before. */
const minYear = (c: Context<AppEnv>) => receiptIssueDate(c.var.clock.now()).year - 2;

const idempotencyKeyOf = (c: Context<AppEnv>) => c.req.header("Idempotency-Key") ?? "";

/** Status order for lists: active first, then replaced / voided; newest first within. */
function byStatusThenNewest(a: ReceiptListRow, b: ReceiptListRow): number {
  const rank = (r: ReceiptListRow) => (r.status === "active" ? 0 : 1);
  return (
    rank(a) - rank(b) ||
    b.issuedAt.getTime() - a.issuedAt.getTime() ||
    (a.number < b.number ? 1 : a.number > b.number ? -1 : 0)
  );
}

const hasBadChars = (value: string): boolean => value.includes("\u0000") || !isWellFormed(value);

// ---------------------------------------------------------------- shared handlers

async function periods(c: Context<AppEnv>, memberId: string): Promise<Response> {
  const data = await loadMemberData(c.var.db, memberId);
  if (!data) throw new Refused(404, "member_not_found");
  const cash = memberReceiptedWithinCash(data.input.rows, data.activeEntries);
  const options = listPeriodOptions(data.input, { minYear: minYear(c) }).map((option) => {
    if (option.availableCount === 0) return option;
    if (!cash.ok || cash.receiptedSek + option.availableSek > cash.cashSek) {
      return { ...option, availableCount: 0, availableSek: 0 };
    }
    return option;
  });
  return c.json({ periods: options });
}

async function preview(c: Context<AppEnv>, memberId: string): Promise<Response> {
  const data = await loadMemberData(c.var.db, memberId, loadRecipient);
  if (!data) throw new Refused(404, "member_not_found");
  // Shown before the member types anything: who must fix what (review of #234, fix 4).
  printableRecipient(data.extra);
  const key = c.req.query("key") ?? "";
  if (hasBadChars(key)) throw new Refused(400, "invalid_period");
  const ref = parsePeriodRef(c.req.query("kind") ?? "", key, data.input.context);
  const statement = buildStatement(data.input, ref);
  printablePeriodLabel(statement.periodLabel);
  assertHasEntries(statement);
  const withNew = [
    ...data.activeEntries,
    ...statement.entries.map((e) => ({ amountSek: e.receiptableSek })),
  ];
  if (!memberReceiptedWithinCash(data.input.rows, withNew).ok) {
    throw new Refused(409, "over_cash");
  }
  const body: ReceiptPreview = {
    ref,
    periodLabel: statement.periodLabel,
    lines: statement.lines,
    totalSek: statement.totalSek,
    previewHash: await statementHash(statement),
    alreadyOnReceipts: statement.alreadyOnReceipts,
    excluded: statement.excluded,
    payerDefaults: { name: data.member.displayName },
  };
  return c.json(body);
}

/**
 * A receipt already written under this request's idempotency key (the HTTP record was lost):
 * answer from the database instead of running again (review of #234, fix 3).
 */
async function existingReply(c: Context<AppEnv>, idempotencyKey: string): Promise<Response | null> {
  const found = await findReceiptForReply(c.var.db, { idempotencyKey });
  return found ? receiptReply(c, found.row, found.replacement, true) : null;
}

/** Replayed answer for a stored receipt: 201 snapshot while active, else 410 status only (⚑4). */
function receiptReply(
  c: Context<AppEnv>,
  row: ReceiptRow,
  replacement: { id: string; number: string } | undefined,
  skipStore = false,
): Response {
  c.header("Idempotent-Replayed", "true");
  if (skipStore) c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
  return row.status === "active"
    ? c.json(snapshotOf(row), 201)
    : c.json(notActiveBody(row, replacement), 410);
}

/**
 * Plan §6.1, in order. Steps 1–3 and validation here; 4–9 in `issueReceipt`.
 * Member routes (`allowCustomDetails = false`) lock payer name to `member.displayName` and keep
 * canonical server-generated line descriptions; admin routes allow editing both.
 */
async function issue(
  c: Context<AppEnv>,
  memberId: string,
  allowCustomDetails: boolean,
): Promise<Response> {
  const body = parseIssueBody(await jsonBody(c), allowCustomDetails);
  const actor = requireActor(c);
  const keys = await receiptKeys(actor.id, `POST ${c.req.path}`, idempotencyKeyOf(c));
  const replay = await existingReply(c, keys.idempotencyKey);
  if (replay) return replay;
  const now = c.var.clock.now();
  const { issuedOn: today } = receiptIssueDate(now);
  // 1. One short read: ledger rows, context, active entries and the recipient block.
  const data = await loadMemberData(c.var.db, memberId, loadRecipient);
  if (!data) throw new Refused(404, "member_not_found");
  if (data.member.status === "erased") throw new Refused(409, "member_erased");
  const recipient = data.extra;
  printableRecipient(recipient);
  // 2. Entries, lines and hash, recomputed by the server.
  const ref = parsePeriodRef(body.kind, body.key, data.input.context);
  const statement = buildStatement(data.input, ref);
  printablePeriodLabel(statement.periodLabel);
  if ((await statementHash(statement)) !== body.previewHash)
    throw new Refused(409, "preview_stale");
  assertHasEntries(statement);
  // The member's receipts, with this one, must stay within the cash they paid (fix 1).
  const withNew = [
    ...data.activeEntries,
    ...statement.entries.map((e) => ({ amountSek: e.receiptableSek })),
  ];
  if (!memberReceiptedWithinCash(data.input.rows, withNew).ok) {
    throw new Refused(409, "over_cash");
  }
  // 3. Lines & payer: members get locked profile name and canonical lines; admins can edit both.
  const lines = allowCustomDetails
    ? describedLines(statement.lines, body.lineDescriptions ?? [])
    : printableLines(statement.lines);
  const payer = allowCustomDetails
    ? validPayer(body.payer, today)
    : validPayer(
        {
          name: data.member.displayName,
          address: body.payer.address,
          personnummer: body.payer.personnummer,
        },
        today,
        { lockedName: true },
      );
  if (recipient.orgName.trim() === "" || recipient.orgNr.trim() === "") {
    throw new Refused(409, "receipt_details_missing");
  }
  const result = await issueReceipt(
    { db: c.var.db, clock: c.var.clock, actor },
    {
      keys,
      memberId,
      now,
      ref,
      periodLabel: statement.periodLabel,
      payer,
      recipient,
      lines,
      entries: statement.entries,
    },
  );
  return result.created
    ? c.json(snapshotOf(result.row), 201)
    : receiptReply(c, result.row, result.replacement, true);
}

/**
 * Reissue: same frozen entries & amounts, new receipt number. Member routes (`ownerId !== null`)
 * lock payer name to the member's current profile name and keep existing line descriptions; admin
 * routes (`ownerId === null`) allow editing both. The receipt is resolved before the body is read,
 * so another member's id is 404 whatever is sent.
 */
async function reissue(c: Context<AppEnv>, ownerId: string | null): Promise<Response> {
  const allowCustomDetails = ownerId === null;
  const actor = requireActor(c);
  // The key embeds the actor and the receipt id, so a stored answer is always the caller's own.
  const keys = await receiptKeys(actor.id, `POST ${c.req.path}`, idempotencyKeyOf(c));
  const replay = await existingReply(c, keys.idempotencyKey);
  if (replay) return replay;
  const now = c.var.clock.now();
  const id = c.req.param("id") ?? "";
  // One snapshot read: check ownership and status before loading ledger/recipient rows.
  const found = await snapshotRead(c.var.db, async (tx) => {
    const [row] = await tx.select().from(receipt).where(eq(receipt.id, id));
    if (!row || (ownerId !== null && row.memberId !== ownerId)) return null;
    if (row.status !== "active") return { old: row, active: false as const };
    const rows = (await ledgerSummaryRowsOf(tx, [row.memberId])).get(row.memberId) ?? [];
    const active = await activeEntriesOf(tx, row.memberId);
    const owner = allowCustomDetails ? null : await findMember(tx, row.memberId);
    return {
      old: row,
      active: true as const,
      owner,
      recipient: await loadRecipient(tx),
      cash: { rows, active },
    };
  });
  if (!found) {
    throw new Refused(404, "receipt_not_found");
  }
  const body = parseReissueBody(await jsonBody(c), allowCustomDetails);
  if (!found.active) throw new Refused(409, "not_active");
  const { old, owner, recipient, cash } = found;
  printableRecipient(recipient);
  printablePeriodLabel(old.periodLabel, true);
  // Same guard as Keep As Is: an over-stated set of receipts can't be refreshed into a clean
  // new number. A receipt that is only flagged (within cash) may be reissued; it stays flagged.
  if (!memberReceiptedWithinCash(cash.rows, cash.active).ok) throw new Refused(409, "over_cash");
  const lines = allowCustomDetails
    ? describedLines(old.lines as ReceiptLine[], body.lineDescriptions ?? [])
    : printableLines(old.lines as ReceiptLine[]);
  const issuedOnToday = receiptIssueDate(now).issuedOn;
  const payer = allowCustomDetails
    ? validPayer(body.payer, issuedOnToday)
    : validPayer(
        {
          name: owner?.displayName ?? old.payerName,
          address: body.payer.address,
          personnummer: body.payer.personnummer,
        },
        issuedOnToday,
        { lockedName: true },
      );
  if (recipient.orgName.trim() === "" || recipient.orgNr.trim() === "") {
    throw new Refused(409, "receipt_details_missing");
  }
  // The transaction re-locks the old receipt and re-checks ownership and status.
  const result = await reissueReceipt(
    { db: c.var.db, clock: c.var.clock, actor },
    {
      keys,
      receiptId: id,
      ownerId,
      now,
      payer,
      recipient,
      lines,
    },
  );
  return result.created
    ? c.json(snapshotOf(result.row), 201)
    : receiptReply(c, result.row, result.replacement, true);
}

/**
 * List items with review flags, from ONE snapshot read: the receipts to show, every active
 * receipt whose review state is needed (`reviewRows`), their entries and their members'
 * ledgers.
 */
async function listItems(
  c: Context<AppEnv>,
  load: (tx: Tx) => Promise<{ rows: ReceiptListRow[]; reviewRows: ReceiptListRow[] }>,
): Promise<{ items: ReceiptListItem[]; flagged: Set<string> }> {
  const { rows, reviewRows, names, entries, ledger, replacements } = await snapshotRead(
    c.var.db,
    async (tx) => {
      const loaded = await load(tx);
      const memberIds = [...new Set(loaded.rows.map((r) => r.memberId))];
      const active = loaded.reviewRows.filter((r) => r.status === "active");
      return {
        ...loaded,
        names:
          memberIds.length === 0
            ? []
            : await tx
                .select({ id: member.id, displayName: member.displayName })
                .from(member)
                .where(inArray(member.id, memberIds)),
        entries: await entriesOf(
          tx,
          active.map((r) => r.id),
        ),
        ledger: await ledgerSummaryRowsOf(tx, [...new Set(active.map((r) => r.memberId))]),
        replacements: await replacementsOf(
          tx,
          loaded.rows.filter((r) => r.status === "replaced").map((r) => r.id),
        ),
      };
    },
  );
  const nameOf = new Map(names.map((n) => [n.id, n.displayName]));
  const states = await reviewStates(reviewRows, entries, ledger);
  const flagged = new Set([...states].flatMap(([id, s]) => (s.needsReview ? [id] : [])));
  return {
    items: rows.map((r) =>
      listItemOf(r, nameOf.get(r.memberId) ?? "", flagged.has(r.id), replacements.get(r.id)),
    ),
    flagged,
  };
}

// ---------------------------------------------------------------- routes

const receiptsRoutes = new Hono<AppEnv>();

// Scoped to this area's paths (never "*"). "/x/*" also matches "/x", so one entry per prefix.
// Only a member's receipts sub-paths, so other areas' /admin/members/* stay untouched.
for (const path of ["/me/receipts/*", "/admin/receipts/*", "/admin/members/:memberId/receipts/*"]) {
  receiptsRoutes.use(path, context);
}

receiptsRoutes.get("/me/receipts", memberGuard, flagGate, async (c) => {
  const { items } = await listItems(c, async (tx) => {
    const rows = (await receiptsOfMember(tx, requireActor(c).id)).sort(byStatusThenNewest);
    return { rows, reviewRows: rows };
  });
  return c.json({ receipts: items });
});

receiptsRoutes.get("/me/receipts/periods", memberGuard, flagGate, (c) =>
  respond(c, () => periods(c, requireActor(c).id)),
);

receiptsRoutes.get("/me/receipts/preview", memberGuard, flagGate, (c) =>
  respond(c, () => preview(c, requireActor(c).id)),
);

receiptsRoutes.post("/me/receipts", memberGuard, flagGate, idempotent, (c) =>
  respond(c, () => issue(c, requireActor(c).id, false)),
);

/** Active only (⚑4). Non-active: 410 with status fields and no drawable data. */
receiptsRoutes.get("/me/receipts/:id", memberGuard, flagGate, async (c) => {
  const id = c.req.param("id");
  const { row, replacement } = await snapshotRead(c.var.db, async (tx) => {
    const [found] = await tx
      .select()
      .from(receipt)
      .where(and(eq(receipt.id, id), eq(receipt.memberId, requireActor(c).id)));
    return {
      row: found,
      replacement:
        found?.status === "replaced"
          ? (await replacementsOf(tx, [found.id])).get(found.id)
          : undefined,
    };
  });
  if (!row) return c.json({ error: "receipt_not_found" }, 404);
  if (row.status !== "active") return c.json(notActiveBody(row, replacement), 410);
  return c.json(snapshotOf(row));
});

receiptsRoutes.post("/me/receipts/:id/reissue", memberGuard, flagGate, idempotent, (c) =>
  respond(c, () => reissue(c, requireActor(c).id)),
);

const STATUSES = new Set(["all", "active", "needs_review", "replaced", "voided"]);
const KINDS = new Set<string>(["term", "club_year", "calendar_year"]);

/** The register: `status`, `q` (number or member name), `kind` + `key`. Needs review first. */
receiptsRoutes.get("/admin/receipts", adminGuard, flagGate, async (c) => {
  const status = c.req.query("status") ?? "all";
  if (!STATUSES.has(status)) return c.json({ error: "invalid_status" }, 400);
  const q = (c.req.query("q") ?? "").trim();
  const kind = c.req.query("kind");
  const key = c.req.query("key");
  if (hasBadChars(q) || (key !== undefined && hasBadChars(key))) {
    return c.json({ error: "invalid_query" }, 400);
  }
  const where: SQL[] = [];
  if (status === "active" || status === "needs_review") where.push(eq(receipt.status, "active"));
  if (status === "replaced" || status === "voided") where.push(eq(receipt.status, status));
  if (kind !== undefined && !KINDS.has(kind)) return c.json({ error: "invalid_kind" }, 400);
  if (kind !== undefined) where.push(eq(receipt.periodKind, kind as ReceiptPeriodKind));
  if (key !== undefined && key !== "") where.push(eq(receipt.periodKey, key));
  if (q !== "") {
    const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const match = or(ilike(receipt.number, like), ilike(member.displayName, like));
    if (match) where.push(match);
  }
  const hasFilter = kind !== undefined || (key !== undefined && key !== "") || q !== "";
  const { items, flagged } = await listItems(c, async (tx) => {
    const rows = await tx
      .select(LIST_RECEIPT_COLUMNS)
      .from(receipt)
      .innerJoin(member, eq(member.id, receipt.memberId))
      .where(where.length === 0 ? undefined : and(...where))
      .orderBy(desc(receipt.issuedAt), desc(receipt.number));
    // needsReviewCount is club-wide whatever the filter, so every active receipt is reviewed.
    const reviewRows =
      !hasFilter && (status === "all" || status === "active" || status === "needs_review")
        ? rows
        : await tx.select(LIST_RECEIPT_COLUMNS).from(receipt).where(eq(receipt.status, "active"));
    return { rows, reviewRows };
  });
  const shown = status === "needs_review" ? items.filter((i) => i.needsReview) : items;
  // Needs review first, then active, then replaced/voided; newest first within (stable sort).
  const rank = (i: ReceiptListItem) => (i.needsReview ? 0 : i.status === "active" ? 1 : 2);
  shown.sort((a, b) => rank(a) - rank(b));
  return c.json({ receipts: shown, needsReviewCount: flagged.size });
});

/** Read-only view of any receipt in any status (⚑4: never drawn when not active). */
receiptsRoutes.get("/admin/receipts/:id", adminGuard, flagGate, async (c) => {
  const id = c.req.param("id");
  const found = await snapshotRead(c.var.db, async (tx) => {
    const [row] = await tx.select().from(receipt).where(eq(receipt.id, id));
    if (!row) return null;
    const owner = await findMember(tx, row.memberId);
    const issuer = await findMember(tx, row.issuedBy);
    const replacement =
      row.status === "replaced" ? (await replacementsOf(tx, [row.id])).get(row.id) : undefined;
    const reviewData = row.status === "active" ? await loadMemberInputInTx(tx, row.memberId) : null;
    return { row, owner, issuer, replacement, reviewData };
  });
  if (!found) return c.json({ error: "receipt_not_found" }, 404);
  const { row, owner, issuer, replacement, reviewData } = found;
  let review: Pick<AdminReceiptView, "needsReview" | "stateHash" | "reviewDetail"> = {
    needsReview: false,
    stateHash: null,
    reviewDetail: [],
  };
  if (reviewData !== null) {
    const index = indexMemberLedger(reviewData.input.rows);
    const entries = reviewData.activeEntries.filter((e) => e.receiptId === row.id);
    const state = await reviewStateFromIndex(index, entries, row.reviewAckHash);
    const cash = withinCashFromIndex(index, reviewData.activeEntries);
    const combined = combineReview(state, cash);
    review = {
      needsReview: combined.needsReview,
      stateHash: state.stateHash,
      reviewDetail: [
        ...(cash.ok ? [] : [overCashDetail(cash)]),
        ...(state.changed ? reviewDetailOf(state, reviewData.input) : []),
      ],
    };
  }
  const view: AdminReceiptView = {
    ...snapshotOf(row),
    issuedOn: issuedOn(row),
    // Overrides the snapshot's "active": the admin view shows every status, never drawn (⚑4).
    status: row.status,
    memberId: row.memberId,
    memberName: owner?.displayName ?? "",
    issuedByName: issuer?.displayName ?? "",
    replacedById: replacement?.id ?? null,
    replacedByNumber: replacement?.number ?? null,
    voidReason: row.status === "voided" ? row.voidReason : null,
    ...review,
  };
  return c.json(view);
});

receiptsRoutes.get("/admin/members/:memberId/receipts/periods", adminGuard, flagGate, (c) =>
  respond(c, () => periods(c, c.req.param("memberId"))),
);

receiptsRoutes.get("/admin/members/:memberId/receipts/preview", adminGuard, flagGate, (c) =>
  respond(c, () => preview(c, c.req.param("memberId"))),
);

receiptsRoutes.post("/admin/members/:memberId/receipts", adminGuard, flagGate, idempotent, (c) =>
  respond(c, () => issue(c, c.req.param("memberId"), true)),
);

receiptsRoutes.post("/admin/receipts/:id/reissue", adminGuard, flagGate, idempotent, (c) =>
  respond(c, () => reissue(c, null)),
);

receiptsRoutes.post("/admin/receipts/:id/void", adminGuard, flagGate, idempotent, (c) =>
  respond(c, async () => {
    const reason = parseVoidReason(await jsonBody(c));
    await voidReceipt(
      { db: c.var.db, clock: c.var.clock, actor: requireActor(c) },
      c.req.param("id"),
      reason,
    );
    return c.json({ status: "voided" as const }, 200);
  }),
);

/**
 * Keep As Is: the hash must be the current review state (409 `review_state_changed`), and the
 * member's active receipts must stay within the cash they paid (409 `over_cash`).
 */
receiptsRoutes.post("/admin/receipts/:id/keep", adminGuard, flagGate, idempotent, (c) =>
  respond(c, async () => {
    const stateHash = parseStateHash(await jsonBody(c));
    await keepReceipt(
      { db: c.var.db, clock: c.var.clock, actor: requireActor(c) },
      c.req.param("id"),
      stateHash,
    );
    return c.json({ needsReview: false }, 200);
  }),
);

export default receiptsRoutes;
