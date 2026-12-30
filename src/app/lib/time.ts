/** Prefer the time supplied by the API when it parses successfully. */
export function resolveNow(iso: string | null): Date {
  if (iso) {
    const parsed = new Date(iso);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}
