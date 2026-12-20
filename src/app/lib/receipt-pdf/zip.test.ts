import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { zipPdfs } from "./zip";

/** Read general-purpose bit flags for a named entry from both local and central ZIP headers. */
function headerFlagsFor(zip: Uint8Array, targetName: string): { local: number; central: number } {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();
  let local = -1;
  let central = -1;
  for (let i = 0; i + 46 <= zip.length; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50 && i + 30 <= zip.length) {
      const nameLen = view.getUint16(i + 26, true);
      const name = decoder.decode(zip.subarray(i + 30, i + 30 + nameLen));
      if (name === targetName) local = view.getUint16(i + 6, true);
    } else if (sig === 0x02014b50) {
      const nameLen = view.getUint16(i + 28, true);
      const name = decoder.decode(zip.subarray(i + 46, i + 46 + nameLen));
      if (name === targetName) central = view.getUint16(i + 8, true);
    }
  }
  return { local, central };
}

describe("zipPdfs", () => {
  it("round-trips through fflate unzipSync, stored without compression (test 7)", async () => {
    const a = new TextEncoder().encode("%PDF-1.7 first");
    const b = new Uint8Array([0, 1, 2, 3, 250, 251, 252]);
    const zip = await zipPdfs([
      { name: "kvitto-20270001-Anna-Andersson.pdf", bytes: a },
      { name: "kvitto-20270002-Åsa-Öberg.pdf", bytes: b },
    ]);
    const files = unzipSync(zip);
    expect(Object.keys(files).sort()).toEqual([
      "kvitto-20270001-Anna-Andersson.pdf",
      "kvitto-20270002-Åsa-Öberg.pdf",
    ]);
    expect(Array.from(files["kvitto-20270001-Anna-Andersson.pdf"] ?? [])).toEqual(Array.from(a));
    expect(Array.from(files["kvitto-20270002-Åsa-Öberg.pdf"] ?? [])).toEqual(Array.from(b));
    // Bit 11 (0x0800) marks UTF-8 filenames for Swedish characters in both ZIP headers.
    const flags = headerFlagsFor(zip, "kvitto-20270002-Åsa-Öberg.pdf");
    expect(flags.local & 0x0800).toBe(0x0800);
    expect(flags.central & 0x0800).toBe(0x0800);
    // level 0 = stored: the archive is a little bigger than its contents, never smaller.
    expect(zip.length).toBeGreaterThan(a.length + b.length);
  });

  it("is deterministic and keeps duplicate names apart, including >2 and pre-existing (2)", async () => {
    const files = [
      { name: "kvitto.pdf", bytes: new Uint8Array([1]) },
      { name: "kvitto (2).pdf", bytes: new Uint8Array([2]) },
      { name: "kvitto.pdf", bytes: new Uint8Array([3]) },
      { name: "kvitto.pdf", bytes: new Uint8Array([4]) },
    ];
    const first = await zipPdfs(files);
    expect(Buffer.from(first).equals(Buffer.from(await zipPdfs(files)))).toBe(true);
    const out = unzipSync(first);
    expect(Object.keys(out).sort()).toEqual([
      "kvitto (2).pdf",
      "kvitto (3).pdf",
      "kvitto (4).pdf",
      "kvitto.pdf",
    ]);
    expect(Array.from(out["kvitto.pdf"] ?? [])).toEqual([1]);
    expect(Array.from(out["kvitto (2).pdf"] ?? [])).toEqual([2]);
    expect(Array.from(out["kvitto (3).pdf"] ?? [])).toEqual([3]);
    expect(Array.from(out["kvitto (4).pdf"] ?? [])).toEqual([4]);
  });

  it("does not mutate Object.prototype for prototype-named entries", async () => {
    const zip = await zipPdfs([{ name: "__proto__", bytes: new Uint8Array([42]) }]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const out = unzipSync(zip);
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(Array.from(out["__proto__"] ?? [])).toEqual([42]);
  });
});
