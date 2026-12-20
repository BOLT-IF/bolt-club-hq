import { useCallback, useState } from "react";

/** Address and personnummer are remembered on this device only (D9); the profile never stores them. */
export const REMEMBERED_PAYER_KEY = "bcq.receipt-payer.v1";

export interface RememberedPayer {
  readonly address: string;
  readonly personnummer: string;
}

interface StoredRememberedPayer extends RememberedPayer {
  readonly memberId: string;
}

export function readRememberedPayer(memberId?: string | null): RememberedPayer | null {
  try {
    const raw = window.localStorage.getItem(REMEMBERED_PAYER_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { memberId: storedMemberId, address, personnummer } = parsed as Record<string, unknown>;
    if (typeof address !== "string" || typeof personnummer !== "string") return null;
    // Unscoped legacy entries or entries from another member must never leak on a shared device.
    if (typeof storedMemberId !== "string" || storedMemberId === "") {
      clearRememberedPayer();
      return null;
    }
    if (!memberId) return null;
    if (storedMemberId !== memberId) {
      clearRememberedPayer();
      return null;
    }
    return { address, personnummer };
  } catch {
    return null;
  }
}

export function writeRememberedPayer(payer: RememberedPayer, memberId?: string | null): void {
  if (!memberId) return;
  try {
    const entry: StoredRememberedPayer = {
      memberId,
      address: payer.address,
      personnummer: payer.personnummer,
    };
    window.localStorage.setItem(REMEMBERED_PAYER_KEY, JSON.stringify(entry));
  } catch {
    // Storage can be full or blocked (private mode). Remembering is a convenience only.
  }
}

/** Also called on sign-out, so a shared phone never keeps the previous user's details. */
export function clearRememberedPayer(): void {
  try {
    window.localStorage.removeItem(REMEMBERED_PAYER_KEY);
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}

export interface UseRememberedPayer {
  readonly payer: RememberedPayer | null;
  readonly save: (payer: RememberedPayer) => void;
  readonly clear: () => void;
}

export function useRememberedPayer(memberId?: string | null): UseRememberedPayer {
  const [payer, setPayer] = useState<RememberedPayer | null>(() => readRememberedPayer(memberId));
  const save = useCallback(
    (next: RememberedPayer) => {
      writeRememberedPayer(next, memberId);
      setPayer(memberId ? next : null);
    },
    [memberId],
  );
  const clear = useCallback(() => {
    clearRememberedPayer();
    setPayer(null);
  }, []);
  return { payer, save, clear };
}
