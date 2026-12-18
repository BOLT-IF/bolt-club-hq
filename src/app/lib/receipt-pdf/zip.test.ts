import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { zipPdfs } from "./zip";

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
    // level 0 = stored: the archive is a little bigger than its contents, never smaller.
    expect(zip.length).toBeGreaterThan(a.length + b.length);
  });

  it("is deterministic and keeps duplicate names apart", async () => {
    const files = [
      { name: "kvitto.pdf", bytes: new Uint8Array([1]) },
      { name: "kvitto.pdf", bytes: new Uint8Array([2]) },
    ];
    const first = await zipPdfs(files);
    expect(Buffer.from(first).equals(Buffer.from(await zipPdfs(files)))).toBe(true);
    expect(Object.keys(unzipSync(first)).sort()).toEqual(["kvitto (2).pdf", "kvitto.pdf"]);
  });
});
