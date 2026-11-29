// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearAppCaches } from "./client";
import { MSG } from "./messages";

describe("clearAppCaches", () => {
  const origServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (origServiceWorker) {
      Object.defineProperty(navigator, "serviceWorker", origServiceWorker);
    } else {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
    if (origCaches) {
      Object.defineProperty(globalThis, "caches", origCaches);
    } else {
      Reflect.deleteProperty(globalThis, "caches");
    }
  });

  it("falls back to direct cache deletion when navigator.serviceWorker is absent", async () => {
    Reflect.deleteProperty(navigator, "serviceWorker");
    const keys = vi.fn().mockResolvedValue(["bolt-club-hq-api-v1", "other-cache"]);
    const del = vi.fn().mockResolvedValue(true);
    Object.defineProperty(globalThis, "caches", {
      value: { keys, delete: del },
      configurable: true,
    });

    await clearAppCaches();

    expect(keys).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith("bolt-club-hq-api-v1");
  });

  it("resolves via MessageChannel when controlling worker replies in time", async () => {
    const keys = vi.fn();
    Object.defineProperty(globalThis, "caches", {
      value: { keys, delete: vi.fn() },
      configurable: true,
    });
    const postMessage = vi.fn((_msg: unknown, transfer: Transferable[]) => {
      const port = transfer[0] as MessagePort;
      port.postMessage({ ok: true });
    });
    Object.defineProperty(navigator, "serviceWorker", {
      value: { controller: { postMessage } },
      configurable: true,
    });

    await clearAppCaches();

    expect(postMessage).toHaveBeenCalledWith(
      { type: MSG.CLEAR_APP_CACHES },
      expect.arrayContaining([expect.any(MessagePort)]),
    );
    expect(keys).not.toHaveBeenCalled();
  });

  it("times out if controlling worker never replies and falls back to direct cache deletion", async () => {
    vi.useFakeTimers();
    const keys = vi.fn().mockResolvedValue(["bolt-club-hq-shell-v1"]);
    const del = vi.fn().mockResolvedValue(true);
    Object.defineProperty(globalThis, "caches", {
      value: { keys, delete: del },
      configurable: true,
    });
    const postMessage = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", {
      value: { controller: { postMessage } },
      configurable: true,
    });

    const promise = clearAppCaches(1500);
    await vi.advanceTimersByTimeAsync(1500);
    await promise;

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(keys).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith("bolt-club-hq-shell-v1");
  });

  it("resolves cleanly when neither serviceWorker nor caches is available", async () => {
    Reflect.deleteProperty(navigator, "serviceWorker");
    Reflect.deleteProperty(globalThis, "caches");
    await expect(clearAppCaches()).resolves.toBeUndefined();
  });
});
