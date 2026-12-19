// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function loadAssets() {
  vi.resetModules();
  const [{ fetchAsset }, { ReceiptPdfError }] = await Promise.all([
    import("./assets"),
    import("./errors"),
  ]);
  return { fetchAsset, ReceiptPdfError };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchAsset", () => {
  it("returns cached bytes on repeat requests without refetching", async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(payload, { status: 200, headers: { "content-type": "image/png" } }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchAsset } = await loadAssets();
    const first = fetchAsset("v1/logo.png");
    const second = fetchAsset("v1/logo.png");
    expect(second).toBe(first);
    expect(Array.from(await first)).toEqual([1, 2, 3, 4]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/receipts/v1/logo.png");
  });

  it("throws receipt_asset_unavailable on non-OK responses and evicts so retry succeeds", async () => {
    const payload = new Uint8Array([9, 8]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("missing", { status: 404, headers: { "content-type": "text/plain" } }),
      )
      .mockResolvedValueOnce(
        new Response(payload, { status: 200, headers: { "content-type": "font/ttf" } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchAsset, ReceiptPdfError } = await loadAssets();
    const err: unknown = await fetchAsset("v1/fonts/test.ttf").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReceiptPdfError);
    expect((err as { code: string }).code).toBe("receipt_asset_unavailable");
    expect((err as Error).message).toContain("404");

    const retried = await fetchAsset("v1/fonts/test.ttf");
    expect(Array.from(retried)).toEqual([9, 8]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects HTTP 200 text/html SPA fallback before reading bytes and does not cache it", async () => {
    const arrayBuffer = vi.fn(() => Promise.resolve(new Uint8Array([60, 104]).buffer));
    const htmlResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ "Content-Type": "Text/HTML; charset=utf-8" }),
      arrayBuffer,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(htmlResponse)
      .mockResolvedValueOnce(
        new Response(new Uint8Array([7, 6]), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchAsset, ReceiptPdfError } = await loadAssets();
    const err: unknown = await fetchAsset("v1/logo.png").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReceiptPdfError);
    expect((err as { code: string }).code).toBe("receipt_asset_unavailable");
    expect(arrayBuffer).not.toHaveBeenCalled();

    const retried = await fetchAsset("v1/logo.png");
    expect(Array.from(retried)).toEqual([7, 6]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
