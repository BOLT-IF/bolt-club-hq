import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installMemoryStorage } from "./test-utils";
import { REMEMBERED_PAYER_KEY, clearRememberedPayer, useRememberedPayer } from "./rememberedPayer";

beforeEach(() => {
  installMemoryStorage();
});
afterEach(cleanup);

describe("useRememberedPayer", () => {
  it("uses the documented storage key", () => {
    expect(REMEMBERED_PAYER_KEY).toBe("bcq.receipt-payer.v1");
  });

  it("returns null when nothing is stored", () => {
    const { result } = renderHook(() => useRememberedPayer("m1"));
    expect(result.current.payer).toBeNull();
  });

  it("reads a stored payer scoped to the same memberId", () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ memberId: "m1", address: "Storgatan 12", personnummer: "19850314-1234" }),
    );
    const { result } = renderHook(() => useRememberedPayer("m1"));
    expect(result.current.payer).toEqual({
      address: "Storgatan 12",
      personnummer: "19850314-1234",
    });
  });

  it("clears and returns null when stored memberId differs or is missing (legacy)", () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ memberId: "m1", address: "Storgatan 12", personnummer: "19850314-1234" }),
    );
    expect(renderHook(() => useRememberedPayer("m2")).result.current.payer).toBeNull();
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();

    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ address: "Legacy St 1", personnummer: "19850314-1234" }),
    );
    expect(renderHook(() => useRememberedPayer("m1")).result.current.payer).toBeNull();
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
  });

  it("returns null and skips writing when memberId is absent", () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ memberId: "m1", address: "Storgatan 12", personnummer: "19850314-1234" }),
    );
    const { result } = renderHook(() => useRememberedPayer(null));
    expect(result.current.payer).toBeNull();
    act(() => {
      result.current.save({ address: "A", personnummer: "B" });
    });
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBe(
      JSON.stringify({ memberId: "m1", address: "Storgatan 12", personnummer: "19850314-1234" }),
    );
  });

  it("ignores corrupt or wrongly shaped values", () => {
    window.localStorage.setItem(REMEMBERED_PAYER_KEY, "{nope");
    expect(renderHook(() => useRememberedPayer("m1")).result.current.payer).toBeNull();
    window.localStorage.setItem(REMEMBERED_PAYER_KEY, JSON.stringify({ address: 4 }));
    expect(renderHook(() => useRememberedPayer("m1")).result.current.payer).toBeNull();
  });

  it("save writes { memberId, address, personnummer } and updates state; clear removes it", () => {
    const { result } = renderHook(() => useRememberedPayer("m1"));
    act(() => {
      result.current.save({ address: "A", personnummer: "B" });
    });
    expect(JSON.parse(window.localStorage.getItem(REMEMBERED_PAYER_KEY) ?? "null")).toEqual({
      memberId: "m1",
      address: "A",
      personnummer: "B",
    });
    expect(result.current.payer).toEqual({ address: "A", personnummer: "B" });
    act(() => {
      result.current.clear();
    });
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
    expect(result.current.payer).toBeNull();
  });

  it("clearRememberedPayer() works outside React (sign-out)", () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ memberId: "m1", address: "", personnummer: "" }),
    );
    clearRememberedPayer();
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
  });
});
