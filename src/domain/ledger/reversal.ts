import { LedgerError, type LedgerKind } from "./types";

/**
 * A partial reversal of `original` for `amountSek` kronor (F-I2-001 / #198: a pass
 * charge partly covered by a waiver is reversed only for the un-waived part, so
 * forgiven debt is never handed back as credit). Same guards as `planReversal`;
 * the amount must be a positive whole-kronor part of the original. A partial
 * reversal does not cancel its target in the FIFO itemization (amounts differ),
 * so it behaves as ordinary credit there.
 */
export function planPartialReversal(
  original: { id: string; kind: LedgerKind; amountSek: number },
  reversedByIds: readonly string[],
  amountSek: number,
): number {
  if (original.kind === "reversal") {
    throw new LedgerError("cannot_reverse_reversal", `entry ${original.id} is a reversal`);
  }
  if (reversedByIds.length > 0) {
    throw new LedgerError("already_reversed", `entry ${original.id} is already reversed`);
  }
  if (!Number.isSafeInteger(amountSek) || amountSek <= 0 || amountSek > original.amountSek) {
    throw new LedgerError(
      "invalid_amount",
      `partial reversal of ${original.id} must be 1..${String(original.amountSek)} kr`,
    );
  }
  return -amountSek;
}

/**
 * The amount of the reversal of `original`, or a refusal. `reversedByIds` are the ids of
 * entries that already reverse it. A reversal is never itself reversed (undo it by
 * charging again), and an entry is reversed at most once.
 */
export function planReversal(
  original: { id: string; kind: LedgerKind; amountSek: number },
  reversedByIds: readonly string[],
): number {
  if (original.kind === "reversal") {
    throw new LedgerError("cannot_reverse_reversal", `entry ${original.id} is a reversal`);
  }
  if (reversedByIds.length > 0) {
    throw new LedgerError("already_reversed", `entry ${original.id} is already reversed`);
  }
  return -original.amountSek;
}
