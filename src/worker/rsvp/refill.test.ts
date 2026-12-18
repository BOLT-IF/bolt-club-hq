import { describe, expect, it } from "vitest";

import { eventSeatFeeSek, selectRefillTargets, type RefillCandidate } from "./refill";

const member = (id: string, at: number, memberId = `m-${id}`): RefillCandidate => ({
  kind: "member",
  id,
  memberId,
  at,
  cancelledAtCapacity: null,
});
const guest = (id: string, at: number, memberId = `m-host`): RefillCandidate => ({
  kind: "guest",
  id,
  memberId,
  at,
  cancelledAtCapacity: null,
});

describe("selectRefillTargets (refill engine, F-I1-003/004)", () => {
  it("returns nothing when no seats were filled", () => {
    expect(selectRefillTargets([member("a", 100)], 0, 0)).toEqual([]);
    expect(selectRefillTargets([member("a", 100)], 2, 0)).toEqual([]);
  });

  it("refunds the earliest canceller when a seat is filled and none are free", () => {
    const targets = selectRefillTargets([member("late", 300), member("early", 100)], 0, 1);
    expect(targets.map((t) => t.id)).toEqual(["early"]);
  });

  it("does not refund while free spots remain", () => {
    // 2 cancellers, 1 seat just filled, but 1 spot still free: only one seat was
    // definitively taken, so only the earliest canceller is owed a refund.
    const targets = selectRefillTargets([member("a", 100), member("b", 200)], 1, 1);
    expect(targets.map((t) => t.id)).toEqual(["a"]);
  });

  it("refunds at most the number of seats filled", () => {
    const candidates = [member("a", 100), member("b", 200), member("c", 300)];
    expect(selectRefillTargets(candidates, 0, 2).map((t) => t.id)).toEqual(["a", "b"]);
  });

  it("breaks same-instant ties member-first, then by id (F-I1-004)", () => {
    // A guest that cancelled before its host must sort first even without ties;
    // with a tie, a member beats a guest.
    const candidates = [guest("g1", 100, "m-host"), member("m1", 100, "m-host")];
    const targets = selectRefillTargets(candidates, 0, 1);
    expect(targets[0]?.kind).toBe("member");
    expect(targets[0]?.id).toBe("m1");
  });

  it("picks the earlier-cancelled guest over the host (F-I1-004 scenario)", () => {
    // Guest cancelled at t=100, host at t=200: the guest's charge is refunded.
    const candidates = [guest("g1", 100, "m-host"), member("host", 200, "m-host")];
    const targets = selectRefillTargets(candidates, 0, 1);
    expect(targets.map((t) => t.id)).toEqual(["g1"]);
  });

  it("is stable when free spots cover all cancellers", () => {
    expect(selectRefillTargets([member("a", 100)], 1, 1)).toEqual([]);
  });
});

describe("eventSeatFeeSek", () => {
  it("returns 0 for member_oneoff regardless of fee mode", () => {
    expect(
      eventSeatFeeSek({
        kind: "member_oneoff",
        adhocFee: 200,
        adhocFeeMode: "total",
        settledShareSek: 50,
      }),
    ).toBe(0);
  });

  it("returns settledShareSek (or 0 when null) in total mode, and adhocFee in per_person mode", () => {
    expect(
      eventSeatFeeSek({
        kind: "admin_oneoff",
        adhocFee: 200,
        adhocFeeMode: "total",
        settledShareSek: 17,
      }),
    ).toBe(17);
    expect(
      eventSeatFeeSek({
        kind: "admin_oneoff",
        adhocFee: 200,
        adhocFeeMode: "total",
        settledShareSek: null,
      }),
    ).toBe(0);
    expect(
      eventSeatFeeSek({
        kind: "admin_oneoff",
        adhocFee: 120,
        adhocFeeMode: "per_person",
        settledShareSek: null,
      }),
    ).toBe(120);
  });
});
