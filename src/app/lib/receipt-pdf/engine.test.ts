// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadPdfEngine } from "./engine";

afterEach(() => {
  vi.doUnmock("pdf-lib");
  vi.resetModules();
});

describe("loadPdfEngine", () => {
  it("loads pdf-lib and fontkit together, once", async () => {
    const first = loadPdfEngine();
    expect(loadPdfEngine()).toBe(first);
    const { pdfLib, fontkit } = await first;
    expect(typeof pdfLib.PDFDocument.create).toBe("function");
    expect(typeof (fontkit as { create?: unknown }).create).toBe("function");
  });

  it("resets the memoized promise after a failed dynamic import so retry succeeds", async () => {
    vi.resetModules();
    vi.doMock("pdf-lib", () => {
      throw new Error("chunk load failed");
    });

    const { loadPdfEngine: loadIsolated } = await import("./engine");
    const first = loadIsolated();
    await expect(first).rejects.toThrow();

    vi.doUnmock("pdf-lib");
    const second = loadIsolated();
    expect(second).not.toBe(first);
    const loaded = await second;
    expect(typeof loaded.pdfLib.PDFDocument.create).toBe("function");
  });
});
