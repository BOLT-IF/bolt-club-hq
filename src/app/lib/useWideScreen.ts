import { useSyncExternalStore } from "react";

/** Desktop-only tools (Bulk Actions) are offered from this width up (DECISIONS: desktop-only by design). */
export const WIDE_SCREEN_QUERY = "(min-width: 768px)";

function query(): MediaQueryList | null {
  return typeof window.matchMedia === "function" ? window.matchMedia(WIDE_SCREEN_QUERY) : null;
}

function subscribe(listener: () => void): () => void {
  const list = query();
  if (!list || typeof list.addEventListener !== "function") return () => undefined;
  list.addEventListener("change", listener);
  return () => {
    list.removeEventListener("change", listener);
  };
}

/** True when the screen matches WIDE_SCREEN_QUERY. Without matchMedia (old browsers, tests) it assumes wide. */
export function useWideScreen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? true,
    () => true,
  );
}
