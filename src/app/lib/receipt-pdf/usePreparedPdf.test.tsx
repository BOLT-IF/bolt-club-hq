// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReceiptPdfError } from "./errors";
import { ONE_LINE_FIXTURE } from "./golden/fixtures";

const drawReceiptPdf = vi.fn<(s: unknown) => Promise<Uint8Array>>();
vi.mock("./draw", () => ({
  drawReceiptPdf: (s: unknown) => drawReceiptPdf(s),
}));

import { usePreparedPdf } from "./usePreparedPdf";

beforeEach(() => {
  drawReceiptPdf.mockReset();
});
afterEach(cleanup);

describe("usePreparedPdf", () => {
  it("goes from preparing to ready with the bytes and the filename", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    drawReceiptPdf.mockResolvedValue(bytes);
    const { result } = renderHook(() => usePreparedPdf(ONE_LINE_FIXTURE));
    expect(result.current.status).toBe("preparing");
    expect(result.current.bytes).toBeNull();
    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(result.current.bytes).toBe(bytes);
    expect(result.current.filename).toBe("kvitto-20270001-Åsa-Öberg.pdf");
  });

  it("reports an error, preserves errorCode for ReceiptPdfError, and retry draws again", async () => {
    drawReceiptPdf
      .mockRejectedValueOnce(new ReceiptPdfError("receipt_asset_unavailable", "v1/logo.png (404)"))
      .mockResolvedValue(new Uint8Array([9]));
    const { result } = renderHook(() => usePreparedPdf(ONE_LINE_FIXTURE));
    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    expect(result.current.errorCode).toBe("receipt_asset_unavailable");
    const firstRetry = result.current.retry;
    act(() => {
      result.current.retry();
    });
    expect(result.current.status).toBe("preparing");
    expect(result.current.errorCode).toBeNull();
    expect(result.current.retry).toBe(firstRetry);
    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    expect(result.current.errorCode).toBeNull();
    expect(drawReceiptPdf).toHaveBeenCalledTimes(2);
  });

  it("sets errorCode to null and logs error name for unexpected non-domain errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    drawReceiptPdf.mockRejectedValueOnce(new TypeError("boom"));
    const { result } = renderHook(() => usePreparedPdf(ONE_LINE_FIXTURE));
    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    expect(result.current.errorCode).toBeNull();
    expect(errSpy).toHaveBeenCalledWith("Failed to prepare receipt PDF", "TypeError");
    errSpy.mockRestore();
  });

  it("does not redraw when re-rendered with an equal snapshot object", async () => {
    drawReceiptPdf.mockResolvedValue(new Uint8Array([1]));
    const { result, rerender } = renderHook(({ s }) => usePreparedPdf(s), {
      initialProps: { s: ONE_LINE_FIXTURE },
    });
    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    rerender({ s: structuredClone(ONE_LINE_FIXTURE) });
    expect(result.current.status).toBe("ready");
    expect(drawReceiptPdf).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale draw when the snapshot changes", async () => {
    let resolveFirst: (b: Uint8Array) => void = () => undefined;
    drawReceiptPdf
      .mockReturnValueOnce(new Promise<Uint8Array>((r) => (resolveFirst = r)))
      .mockResolvedValue(new Uint8Array([2]));
    const { result, rerender } = renderHook(({ s }) => usePreparedPdf(s), {
      initialProps: { s: ONE_LINE_FIXTURE },
    });
    rerender({ s: { ...ONE_LINE_FIXTURE, number: "20270009" } });
    await waitFor(() => {
      expect(result.current.status).toBe("ready");
    });
    await act(async () => {
      resolveFirst(new Uint8Array([1]));
      await Promise.resolve();
    });
    expect(result.current.bytes).toEqual(new Uint8Array([2]));
    expect(result.current.filename).toContain("20270009");
  });
});
