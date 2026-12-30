/** Reads and trims a Worker var or secret. Blank and missing bindings are equivalent. */
export function envString(env: Cloudflare.Env, name: string): string | undefined {
  const value: unknown = Reflect.get(env, name);
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
