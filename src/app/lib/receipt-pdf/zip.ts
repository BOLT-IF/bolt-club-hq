/** Bundle PDFs into one ZIP, stored without compression (a PDF barely shrinks; plan §7.2). */
export async function zipPdfs(files: { name: string; bytes: Uint8Array }[]): Promise<Uint8Array> {
  const { zipSync } = await import("fflate");
  // A fixed timestamp keeps the archive deterministic (local-time constructor: same DOS fields everywhere).
  const mtime = new Date(2000, 0, 1, 12, 0, 0);
  const entries = Object.create(null) as Record<string, [Uint8Array, { level: 0; mtime: Date }]>;
  for (const { name, bytes } of files) {
    let unique = name;
    for (let n = 2; Object.hasOwn(entries, unique); n++) {
      const dot = name.lastIndexOf(".");
      unique =
        dot > 0
          ? `${name.slice(0, dot)} (${String(n)})${name.slice(dot)}`
          : `${name} (${String(n)})`;
    }
    entries[unique] = [bytes, { level: 0, mtime }];
  }
  return zipSync(entries);
}
