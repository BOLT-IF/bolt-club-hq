// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isTouchPrimary, savePdf } from "./savePdf";

const bytes = new Uint8Array([37, 80, 68, 70]);
const filename = "kvitto-20270001-Anna-Andersson.pdf";

interface Env {
  canShare: boolean;
  coarse: boolean;
  share: ReturnType<typeof vi.fn>;
}

function setup({ canShare, coarse, share }: Env) {
  Object.defineProperty(navigator, "canShare", {
    configurable: true,
    value: vi.fn(() => canShare),
  });
  Object.defineProperty(navigator, "share", { configurable: true, value: share });
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({ matches: coarse && query.includes("coarse") })),
  );
  const createObjectURL = vi.fn(() => "blob:receipt");
  const revokeObjectURL = vi.fn();
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  return { createObjectURL, revokeObjectURL, click };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "canShare");
  Reflect.deleteProperty(navigator, "share");
});

describe("savePdf", () => {
  it("shares the file on a touch-primary device that can share files (test 6)", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    const { click } = setup({ canShare: true, coarse: true, share });
    await expect(savePdf(bytes, filename)).resolves.toBe("shared");
    expect(share).toHaveBeenCalledTimes(1);
    const arg = share.mock.calls[0]?.[0] as { files: File[]; title: string };
    expect(arg.files).toHaveLength(1);
    expect(arg.files[0]?.name).toBe(filename);
    expect(arg.files[0]?.type).toBe("application/pdf");
    expect(click).not.toHaveBeenCalled();
  });

  it("maps AbortError to `cancelled` (test 6)", async () => {
    const share = vi.fn().mockRejectedValue(new DOMException("closed", "AbortError"));
    const { click } = setup({ canShare: true, coarse: true, share });
    await expect(savePdf(bytes, filename)).resolves.toBe("cancelled");
    expect(click).not.toHaveBeenCalled();
  });

  it("downloads on a desktop (fine pointer) even if canShare is true (test 6)", async () => {
    const share = vi.fn();
    const { click, createObjectURL, revokeObjectURL } = setup({
      canShare: true,
      coarse: false,
      share,
    });
    await expect(savePdf(bytes, filename)).resolves.toBe("downloaded");
    expect(share).not.toHaveBeenCalled();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    // The link is gone again and the blob URL is revoked after 30 s, not before.
    expect(document.querySelector("a[download]")).toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:receipt");
  });

  it("downloads when the device cannot share files (test 6)", async () => {
    const share = vi.fn();
    const { click } = setup({ canShare: false, coarse: true, share });
    await expect(savePdf(bytes, filename)).resolves.toBe("downloaded");
    expect(share).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("sets the download attribute to the filename and never calls window.open", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    setup({ canShare: false, coarse: true, share: vi.fn() });
    let download = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      download = this.download;
    });
    await savePdf(bytes, filename);
    expect(download).toBe(filename);
    expect(open).not.toHaveBeenCalled();
  });

  it("rethrows a share failure that is not an AbortError", async () => {
    const share = vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    setup({ canShare: true, coarse: true, share });
    await expect(savePdf(bytes, filename)).rejects.toThrow("denied");
  });

  it("falls back to download when navigator.canShare is missing", async () => {
    const share = vi.fn();
    const { click } = setup({ canShare: true, coarse: true, share });
    Reflect.deleteProperty(navigator, "canShare");
    await expect(savePdf(bytes, filename)).resolves.toBe("downloaded");
    expect(share).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("falls back to download when navigator.canShare is not a function", async () => {
    const share = vi.fn();
    const { click } = setup({ canShare: true, coarse: true, share });
    Object.defineProperty(navigator, "canShare", { configurable: true, value: true });
    await expect(savePdf(bytes, filename)).resolves.toBe("downloaded");
    expect(share).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("falls back to download when navigator.canShare throws", async () => {
    const share = vi.fn();
    const { click } = setup({ canShare: true, coarse: true, share });
    Object.defineProperty(navigator, "canShare", {
      configurable: true,
      value: vi.fn(() => {
        throw new TypeError("unsupported");
      }),
    });
    await expect(savePdf(bytes, filename)).resolves.toBe("downloaded");
    expect(share).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(1);
  });
});

describe("isTouchPrimary", () => {
  it("returns true for coarse pointers and false for fine pointers or missing matchMedia", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({ matches: query.includes("coarse") })),
    );
    expect(isTouchPrimary()).toBe(true);

    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: false })),
    );
    expect(isTouchPrimary()).toBe(false);

    vi.stubGlobal("matchMedia", undefined);
    expect(isTouchPrimary()).toBe(false);
  });
});
