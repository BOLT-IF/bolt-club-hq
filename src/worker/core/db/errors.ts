/** Matches a Postgres unique violation, including errors wrapped by Drizzle. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  for (let depth = 0; error && depth < 3; depth++) {
    const pg = error as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (pg.code === "23505" && (constraint === undefined || pg.constraint === constraint)) {
      return true;
    }
    error = pg.cause;
  }
  return false;
}
