// @vitest-environment node
import { describe, expect, it } from "vitest";

import { loadPdfEngine } from "./engine";

describe("loadPdfEngine", () => {
  it("loads pdf-lib and fontkit together, once", async () => {
    const first = loadPdfEngine();
    expect(loadPdfEngine()).toBe(first);
    const { pdfLib, fontkit } = await first;
    expect(typeof pdfLib.PDFDocument.create).toBe("function");
    expect(typeof (fontkit as { create?: unknown }).create).toBe("function");
  });
});
