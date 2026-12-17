import type { LedgerRow } from "./types";

export type ItemStatus =
  /** A charge (or positive adjustment): how much of it is covered. */
  | "unpaid"
  | "partly_paid"
  | "paid"
  /** A payment, waiver or credit entry: how much of it has been used up. */
  | "unapplied"
  | "partly_applied"
  | "applied"
  /** Cancelled by an exact reversal; the pair drops out of the allocation. */
  | "reversed"
  | "reversal";

export interface Item<R extends LedgerRow> {
  entry: R;
  status: ItemStatus;
  /** Kronor of this entry matched against the other side. */
  allocatedSek: number;
  /** Kronor still owed (charge) or still unused as credit (payment). Always >= 0. */
  outstandingSek: number;
}

export interface ItemizeResult<R extends LedgerRow> {
  /** Σ amount. Positive: the member owes. Negative: credit. */
  balanceSek: number;
  owedSek: number;
  creditSek: number;
  /** Every entry, oldest first by (createdAt, id). */
  items: Array<Item<R>>;
}

/** The balance is the sum of the entries (PLAN §5.2 invariant 1). */
export function balanceOf(rows: readonly Pick<LedgerRow, "amountSek">[]): number {
  return rows.reduce((sum, row) => sum + row.amountSek, 0);
}

function byTimeThenId(a: LedgerRow, b: LedgerRow): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Sort by (createdAt, id), then drop exactly-cancelled pairs — the preprocessing
 * `itemize`, `waiverCoverSek` and `chargeCovers` share, so they can never drift apart.
 */
function sortedLiveRows<R extends LedgerRow>(
  rows: readonly R[],
): {
  sorted: R[];
  cancelledBy: Map<string, string>;
  cancellingIds: Set<string>;
  live: R[];
} {
  const sorted = [...rows].sort(byTimeThenId);
  const byId = new Map(sorted.map((row) => [row.id, row]));

  const cancelledBy = new Map<string, string>();
  for (const row of sorted) {
    if (row.kind !== "reversal" || row.reversesEntryId === null) continue;
    const target = byId.get(row.reversesEntryId);
    if (
      target === undefined ||
      target.kind === "reversal" ||
      cancelledBy.has(target.id) ||
      target.amountSek !== -row.amountSek
    ) {
      continue;
    }
    cancelledBy.set(target.id, row.id);
  }
  const cancellingIds = new Set(cancelledBy.values());
  const live = sorted.filter((row) => !cancelledBy.has(row.id) && !cancellingIds.has(row.id));
  return { sorted, cancelledBy, cancellingIds, live };
}

/**
 * Kronor of WAIVER-sourced credit — a waiver adjustment, or a reversal stamped
 * reason "waiver" — that the FIFO allocation applied to the charge `targetId`.
 * Waived debt is forgiven: it must never be reversed back into credit when the
 * charge is undone another way (pass revocation, F-I2-001 / issue #198).
 *
 * Mirrors itemize's walk exactly: both sides allocate the same `matched` kronor
 * in (createdAt, id) order, so the k-th debit-kronor is covered by the k-th
 * credit-kronor; a cursor over the credits tracks which kronor land on the target.
 */
export function waiverCoverSek(rows: readonly LedgerRow[], targetId: string): number {
  const { sorted, live } = sortedLiveRows(rows);
  const target = sorted.find((row) => row.id === targetId);
  if (target === undefined || target.amountSek <= 0) return 0;

  const isWaiver = (row: LedgerRow) => row.amountSek < 0 && row.reason === "waiver";
  const debits = live.filter((row) => row.amountSek > 0);
  const credits = live.filter((row) => row.amountSek < 0);
  const debitTotal = debits.reduce((sum, row) => sum + row.amountSek, 0);
  const creditTotal = credits.reduce((sum, row) => sum - row.amountSek, 0);
  const matched = Math.min(debitTotal, creditTotal);

  let toAllocate = matched;
  let ci = 0;
  let cu = 0; // kronor of credits[ci] already consumed by the cursor
  let waiverCover = 0;
  const advance = (kronor: number, countWaiver: boolean): void => {
    let left = kronor;
    while (left > 0 && ci < credits.length) {
      const credit = credits[ci];
      if (credit === undefined) break;
      const avail = -credit.amountSek - cu;
      const use = Math.min(avail, left);
      if (countWaiver && isWaiver(credit)) waiverCover += use;
      left -= use;
      cu += use;
      if (cu >= -credit.amountSek) {
        ci += 1;
        cu = 0;
      }
    }
  };
  for (const debit of debits) {
    const take = Math.min(debit.amountSek, toAllocate);
    advance(take, debit.id === targetId);
    toAllocate -= take;
    if (toAllocate === 0) break;
  }
  return Math.min(waiverCover, target.amountSek);
}

/** How a debit's allocated kronor were covered (S12.1 receipts; cash = `kind: "payment"` only). */
export interface ChargeCover {
  /** Kronor of credit the FIFO allocation matched to this debit (equals itemize's allocatedSek). */
  allocatedSek: number;
  /** Of those, kronor from non-cash credit: waivers, partial reversals, negative adjustments. */
  nonCashSek: number;
  /** createdAt of the payment that supplied the debit's last cash kronor, or null if none did. */
  lastCashAt: number | null;
}

const isCash = (row: LedgerRow): boolean => row.kind === "payment";

/**
 * One FIFO walk over the live rows — the same `sortedLiveRows` and credit cursor as
 * `waiverCoverSek` — recording which credits cover each live debit. Entries cancelled by an
 * exact reversal (and the reversals themselves) have no entry in the map.
 */
export function chargeCovers(rows: readonly LedgerRow[]): Map<string, ChargeCover> {
  const { live } = sortedLiveRows(rows);
  const debits = live.filter((row) => row.amountSek > 0);
  const credits = live.filter((row) => row.amountSek < 0);
  const debitTotal = debits.reduce((sum, row) => sum + row.amountSek, 0);
  const creditTotal = credits.reduce((sum, row) => sum - row.amountSek, 0);
  let toAllocate = Math.min(debitTotal, creditTotal);

  const covers = new Map<string, ChargeCover>();
  let ci = 0;
  let cu = 0; // kronor of credits[ci] already consumed by the cursor
  for (const debit of debits) {
    const cover: ChargeCover = { allocatedSek: 0, nonCashSek: 0, lastCashAt: null };
    covers.set(debit.id, cover);
    let left = Math.min(debit.amountSek, toAllocate);
    toAllocate -= left;
    while (left > 0 && ci < credits.length) {
      const credit = credits[ci];
      if (credit === undefined) break;
      const use = Math.min(-credit.amountSek - cu, left);
      cover.allocatedSek += use;
      if (isCash(credit)) cover.lastCashAt = credit.createdAt;
      else cover.nonCashSek += use;
      left -= use;
      cu += use;
      if (cu >= -credit.amountSek) {
        ci += 1;
        cu = 0;
      }
    }
  }
  return covers;
}

/**
 * Kronor of NON-cash credit the FIFO allocation applied to the charge `targetId`: waivers,
 * partial reversals (e.g. a pass revocation), negative manual or opening-balance
 * adjustments. Only `kind: "payment"` is cash, so a receipt carries
 * `amountSek − nonCashCoverSek` (DECISIONS 2026-12-17, "S12.1 receipts count cash payments only").
 */
export function nonCashCoverSek(rows: readonly LedgerRow[], targetId: string): number {
  return chargeCovers(rows).get(targetId)?.nonCashSek ?? 0;
}

/**
 * When a charge became paid, for receipts (D14): `max(charge.createdAt, createdAt of the
 * payment that supplied its last cash kronor)` — prepaid credit counts from the moment the
 * charge exists. Null unless the charge is fully settled (itemize status `paid`) and at
 * least one kronor of it was cash.
 */
export function paidAt(rows: readonly LedgerRow[], chargeId: string): number | null {
  const target = rows.find((row) => row.id === chargeId);
  if (target === undefined) return null;
  return paidAtFromCover(target, chargeCovers(rows).get(chargeId));
}

/** `paidAt` for a charge whose cover is already known (one `chargeCovers` walk for many charges). */
export function paidAtFromCover(
  target: Pick<LedgerRow, "amountSek" | "createdAt">,
  cover: ChargeCover | undefined,
): number | null {
  if (cover === undefined || cover.lastCashAt === null) return null;
  if (cover.allocatedSek !== target.amountSek) return null;
  return Math.max(target.createdAt, cover.lastCashAt);
}

/**
 * FIFO allocation (PLAN §9). Money in (payments, waivers, reversals of charges) is matched
 * against money owed (charges, positive adjustments) oldest first, so a partial payment
 * covers the oldest charge and spills into the next, and credit left over is consumed by
 * later charges. Both sides are ordered by (createdAt, id), so the result does not depend
 * on the order the rows are passed in.
 *
 * An entry cancelled by an exact reversal (same member, opposite amount) and its reversal
 * drop out of the allocation entirely: a reversed charge is never "paid", and a reversed
 * payment stops covering charges. A reversal that does not cancel its target exactly is
 * treated as an ordinary entry, so the balance is always the plain sum.
 */
export function itemize<R extends LedgerRow>(rows: readonly R[]): ItemizeResult<R> {
  const { sorted, cancelledBy, cancellingIds, live } = sortedLiveRows(rows);
  const debitTotal = live.reduce((sum, row) => (row.amountSek > 0 ? sum + row.amountSek : sum), 0);
  const creditTotal = live.reduce((sum, row) => (row.amountSek < 0 ? sum - row.amountSek : sum), 0);
  const matched = Math.min(debitTotal, creditTotal);

  let debitLeft = matched;
  let creditLeft = matched;
  const items = sorted.map((entry): Item<R> => {
    if (cancelledBy.has(entry.id)) {
      return { entry, status: "reversed", allocatedSek: 0, outstandingSek: 0 };
    }
    if (cancellingIds.has(entry.id)) {
      return { entry, status: "reversal", allocatedSek: 0, outstandingSek: 0 };
    }
    const size = Math.abs(entry.amountSek);
    if (entry.amountSek > 0) {
      const allocatedSek = Math.min(size, debitLeft);
      debitLeft -= allocatedSek;
      const status = allocatedSek === size ? "paid" : allocatedSek === 0 ? "unpaid" : "partly_paid";
      return { entry, status, allocatedSek, outstandingSek: size - allocatedSek };
    }
    const allocatedSek = Math.min(size, creditLeft);
    creditLeft -= allocatedSek;
    const status =
      allocatedSek === size ? "applied" : allocatedSek === 0 ? "unapplied" : "partly_applied";
    return { entry, status, allocatedSek, outstandingSek: size - allocatedSek };
  });

  const balanceSek = balanceOf(rows);
  return {
    balanceSek,
    owedSek: Math.max(balanceSek, 0),
    creditSek: Math.max(-balanceSek, 0),
    items,
  };
}
