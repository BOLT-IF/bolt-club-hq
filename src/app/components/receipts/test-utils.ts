import axe from "axe-core";
import { expect } from "vitest";

/** Trivial stand-in for the S12.1 validator: 10 or 12 digits, optional "-" or "+" before the last 4. */
export const stubValidatePersonnummer = (raw: string): boolean =>
  /^(\d{6}|\d{8})[-+]?\d{4}$/.test(raw.trim());

export async function expectAxeClean(container: HTMLElement): Promise<void> {
  const results = await axe.run(container);
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

/** Classes that give an interactive element a >= 44px target (see ui.css and receipts.css). */
export const TOUCH_CLASSES = [
  "bcq-btn",
  "bcq-overflow-btn",
  "bcq-sheet__close",
  "bcq-grouped-row",
  "bcq-disclosure__trigger",
  "bcq-chevron-link",
  "bcq-rcpt-input",
  "bcq-rcpt-seg__label",
  "bcq-rcpt-switch-card",
  "bcq-actionsheet__item",
] as const;

export function hasTouchClass(el: Element): boolean {
  return TOUCH_CLASSES.some((c) => el.classList.contains(c) || el.closest(`.${c}`) !== null);
}

/** jsdom's localStorage here lacks clear(); tests swap in a Map-backed Storage (same approach as InstallPrompt.test). */
export function installMemoryStorage(): Storage {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear: () => {
      map.clear();
    },
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  return storage;
}
