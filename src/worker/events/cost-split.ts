/**
 * Result of splitting a fixed total event cost across confirmed attendees.
 * All monetary amounts are whole kronor (integers).
 */
export interface CostSplit {
  readonly attendees: number; // confirmed member seats + confirmed guest seats
  readonly shareSek: number; // ceil(total / attendees), 0 when attendees is 0
  readonly collectedSek: number; // shareSek * attendees
  readonly surplusSek: number; // collectedSek - total
}

function assertNonNegativeSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value === 0 ? 0 : value;
}

/**
 * Splits a fixed whole-krona cost evenly across confirmed attendees using integer
 * ceiling division (`ceil(totalSek / attendees)`). Returns all zeros when nobody
 * is confirmed (`attendees === 0`).
 */
export function splitTotalCost(totalSek: number, attendees: number): CostSplit {
  const total = assertNonNegativeSafeInteger(totalSek, "totalSek");
  const count = assertNonNegativeSafeInteger(attendees, "attendees");

  if (count === 0) {
    return {
      attendees: 0,
      shareSek: 0,
      collectedSek: 0,
      surplusSek: 0,
    };
  }

  const remainder = total % count;
  const shareSek = (total - remainder) / count + (remainder === 0 ? 0 : 1);
  const collectedSek = shareSek * count;
  if (!Number.isSafeInteger(collectedSek)) {
    throw new RangeError("collectedSek exceeds safe integer range");
  }
  const surplusSek = collectedSek - total;

  return {
    attendees: count,
    shareSek,
    collectedSek,
    surplusSek,
  };
}
