import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ApiError,
  CLIENT_VERSION,
  apiFetch,
  configureApiClient,
  isFinalRefusal,
  newIdempotencyKey,
} from "./client";
import { isClientOutdated, resetClientOutdatedForTests } from "../lib/clientVersion";

function jsonResponse(status: number, body: unknown = null): Response {
  if (body === null) return new Response(null, { status });
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("apiFetch", () => {
  beforeEach(() => {
    resetClientOutdatedForTests();
    window.history.pushState({}, "", "/");
  });

  afterEach(() => {
    configureApiClient({});
    vi.restoreAllMocks();
  });

  it("sends the Clerk bearer token, X-Client-Version and the Idempotency-Key header", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, { ok: true })));
    configureApiClient({ getToken: () => "tok_1", fetch: fetchMock });

    const result = await apiFetch<{ ok: boolean }>("/members", {
      method: "POST",
      body: { name: "Ada" },
      idempotencyKey: "key-1",
    });

    expect(result).toEqual({ ok: true });
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const [url, init] = call;
    expect(url).toBe("/api/v1/members");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer tok_1");
    expect(headers.get("X-Client-Version")).toBe(CLIENT_VERSION);
    expect(headers.get("Idempotency-Key")).toBe("key-1");
    expect(init.body).toBe(JSON.stringify({ name: "Ada" }));
  });

  it("omits the bearer header when there is no signed-in session", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, {})));
    configureApiClient({ getToken: () => null, fetch: fetchMock });

    await apiFetch("/config");

    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(call[1].headers).has("Authorization")).toBe(false);
  });

  it("maps 401 to sign-in with the current location as return-to", async () => {
    window.history.pushState({}, "", "/events?week=3");
    const onUnauthorized = vi.fn();
    configureApiClient({
      fetch: vi.fn(() => Promise.resolve(jsonResponse(401, { error: "unauthorized" }))),
      onUnauthorized,
    });

    await expect(apiFetch("/me")).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledWith("/events?week=3");

    onUnauthorized.mockClear();
    await expect(apiFetch("/me", { redirectOnUnauthorized: false })).rejects.toMatchObject({
      status: 401,
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("maps 426 to the refresh banner state", async () => {
    configureApiClient({
      fetch: vi.fn(() => Promise.resolve(jsonResponse(426, { error: "upgrade" }))),
    });

    await expect(apiFetch("/me")).rejects.toMatchObject({ status: 426 });
    expect(isClientOutdated()).toBe(true);
  });

  it("sends X-Booking-Contract: 2 on every request", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, { ok: true })));
    configureApiClient({ fetch: fetchMock });

    await apiFetch("/events");

    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(call[1].headers).get("X-Booking-Contract")).toBe("2");
  });

  it("marks client outdated on 409 refresh_required while throwing ApiError, and not on other 409s", async () => {
    configureApiClient({
      fetch: vi.fn(() => Promise.resolve(jsonResponse(409, { error: "stale_action" }))),
    });
    await expect(apiFetch("/events/e1/claim", { method: "POST" })).rejects.toMatchObject({
      status: 409,
      body: { error: "stale_action" },
    });
    expect(isClientOutdated()).toBe(false);

    configureApiClient({
      fetch: vi.fn(() => Promise.resolve(new Response("conflict", { status: 409 }))),
    });
    await expect(apiFetch("/events/e1/claim", { method: "POST" })).rejects.toMatchObject({
      status: 409,
      body: "conflict",
    });
    expect(isClientOutdated()).toBe(false);

    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(jsonResponse(409, { error: "refresh_required", minBookingContract: "2" })),
      ),
    });
    await expect(apiFetch("/events/e1/claim", { method: "POST" })).rejects.toMatchObject({
      status: 409,
      body: { error: "refresh_required", minBookingContract: "2" },
    });
    expect(isClientOutdated()).toBe(true);
  });

  it("hands the raw Response to onResponse once, before the body is read", async () => {
    const response = new Response(JSON.stringify({ ok: true }), {
      status: 201,
      headers: { "content-type": "application/json", "Idempotent-Replayed": "true" },
    });
    configureApiClient({ fetch: vi.fn(() => Promise.resolve(response)) });
    const seen: { replayed: string | null; bodyUsed: boolean }[] = [];
    const onResponse = vi.fn((r: Response) => {
      seen.push({ replayed: r.headers.get("Idempotent-Replayed"), bodyUsed: r.bodyUsed });
    });

    await expect(apiFetch("/admin/adjustments", { method: "POST", onResponse })).resolves.toEqual({
      ok: true,
    });
    expect(onResponse).toHaveBeenCalledTimes(1);
    expect(onResponse).toHaveBeenCalledWith(response);
    expect(seen).toEqual([{ replayed: "true", bodyUsed: false }]);
  });

  it("generates distinct idempotency keys", () => {
    const a = newIdempotencyKey();
    const b = newIdempotencyKey();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(16);
  });
});

describe("isFinalRefusal", () => {
  it("returns true for final 4xx ApiErrors", () => {
    expect(isFinalRefusal(new ApiError(400, { error: "invalid_payer" }))).toBe(true);
    expect(isFinalRefusal(new ApiError(409, { error: "over_cash" }))).toBe(true);
    expect(isFinalRefusal(new ApiError(410, { error: "receipt_not_active" }))).toBe(true);
    expect(isFinalRefusal(new ApiError(422, null))).toBe(true);
  });

  it("returns false for 409 idempotency_key_in_progress, 5xx, and non-ApiError failures", () => {
    expect(isFinalRefusal(new ApiError(409, { error: "idempotency_key_in_progress" }))).toBe(false);
    expect(isFinalRefusal(new ApiError(500, { error: "internal" }))).toBe(false);
    expect(isFinalRefusal(new ApiError(503, "unavailable"))).toBe(false);
    expect(isFinalRefusal(new TypeError("network failed"))).toBe(false);
  });
});
