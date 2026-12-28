import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { idempotencyRecord } from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember, paidInstantOneoff } from "../test-support/factories";
import {
  BOOKING_CONTRACT_HEADER,
  BOOKING_CONTRACT_VERSION,
  findBookingAction,
  hashBookingPayload,
  recordBookingAction,
  requireBookingContractVersion,
} from "./contracts";

const NOW = "2027-03-10T12:00:00Z";

describe("booking contracts & durable retry log (S14.0 / A01)", () => {
  let t: TestDatabase;
  let clock: FixedClock;

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(NOW);
  });

  afterEach(async () => {
    await t.close();
  });

  it("blocks stale or mismatched contract headers on v2 events while allowing legacy events", () => {
    expect(BOOKING_CONTRACT_HEADER).toBe("X-Booking-Contract");
    expect(BOOKING_CONTRACT_VERSION).toBe("2");

    expect(requireBookingContractVersion(undefined, "legacy")).toEqual({ ok: true });
    expect(requireBookingContractVersion("1", "legacy")).toEqual({ ok: true });
    expect(requireBookingContractVersion("2", "legacy")).toEqual({ ok: true });

    expect(requireBookingContractVersion("2", "v2")).toEqual({ ok: true });
    expect(requireBookingContractVersion(" 2 ", "v2")).toEqual({ ok: true });
    expect(requireBookingContractVersion(undefined, "v2")).toEqual({
      ok: false,
      status: 409,
      body: { error: "refresh_required", minBookingContract: "2" },
    });
    expect(requireBookingContractVersion("1", "v2")).toEqual({
      ok: false,
      status: 409,
      body: { error: "refresh_required", minBookingContract: "2" },
    });
    expect(requireBookingContractVersion("3", "v2")).toEqual({
      ok: false,
      status: 409,
      body: { error: "refresh_required", minBookingContract: "2" },
    });
  });

  it("hashes method, path, Dates, and payload canonically with SHA-256", async () => {
    const a = await hashBookingPayload("POST", "/api/v1/events/e1/claim", {
      offerId: "off_1",
      expectFeeSek: 85,
      at: new Date("2027-03-10T12:00:00.000Z"),
    });
    const b = await hashBookingPayload("POST", "/api/v1/events/e1/claim", {
      at: "2027-03-10T12:00:00.000Z",
      expectFeeSek: 85,
      offerId: "off_1",
    });
    const c = await hashBookingPayload("POST", "/api/v1/events/e1/claim", {
      offerId: "off_2",
      expectFeeSek: 85,
    });
    const d = await hashBookingPayload("PUT", "/api/v1/events/e1/claim", {
      offerId: "off_1",
      expectFeeSek: 85,
    });

    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });

  it("recovers committed booking_action results without HTTP cache and rejects payload or action mismatch", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await paidInstantOneoff(t.db, { createdBy: admin.id, bookingPolicy: "v2" });

    const requestHash = await hashBookingPayload("POST", `/api/v1/events/${ev.id}/claim`, {
      offerId: "off_1",
    });
    const otherHash = await hashBookingPayload("POST", `/api/v1/events/${ev.id}/claim`, {
      offerId: "off_2",
    });
    const base = {
      idempotencyKey: "idem_claim_1",
      actorId: player.id,
      eventId: ev.id,
      action: "claim" as const,
    };

    expect(await findBookingAction(t.db, { ...base, requestHash })).toBe("miss");

    const responseJson = { status: "confirmed", seatId: "rsv_1", chargedSek: 85 };
    const recorded = await recordBookingAction(t.db, clock, {
      ...base,
      requestHash,
      statusCode: 200,
      responseJson,
    });
    expect(recorded.kind).toBe("recorded");

    const httpCache = await t.db
      .select()
      .from(idempotencyRecord)
      .where(eq(idempotencyRecord.key, base.idempotencyKey));
    expect(httpCache).toEqual([]);

    expect(await findBookingAction(t.db, { ...base, requestHash })).toEqual({
      kind: "hit",
      statusCode: 200,
      responseJson,
    });
    expect(
      await recordBookingAction(t.db, clock, {
        ...base,
        requestHash,
        statusCode: 200,
        responseJson: { status: "should_not_replace" },
      }),
    ).toEqual({ kind: "hit", statusCode: 200, responseJson });

    expect(await findBookingAction(t.db, { ...base, requestHash: otherHash })).toEqual({
      kind: "mismatch",
    });
    expect(
      await recordBookingAction(t.db, clock, {
        ...base,
        requestHash: otherHash,
        statusCode: 409,
        responseJson: { error: "should_not_overwrite" },
      }),
    ).toEqual({ kind: "mismatch" });

    // Same (idempotencyKey, actorId, eventId) reused with a different action must mismatch.
    expect(await findBookingAction(t.db, { ...base, action: "late_cancel", requestHash })).toEqual({
      kind: "mismatch",
    });
    expect(
      await recordBookingAction(t.db, clock, {
        ...base,
        action: "late_cancel",
        requestHash,
        statusCode: 200,
        responseJson: { status: "late_cancelled" },
      }),
    ).toEqual({ kind: "mismatch" });
  });

  it("handles concurrent recordBookingAction races cleanly under Postgres unique conflict", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const player = await makeMember(t.db);
    const ev = await paidInstantOneoff(t.db, { createdBy: admin.id, bookingPolicy: "v2" });

    const hashA = await hashBookingPayload("POST", `/api/v1/events/${ev.id}/claim`, {
      offerId: "off_same",
    });
    const sameResults = await Promise.all([
      t.db.transaction((tx) =>
        recordBookingAction(tx, clock, {
          idempotencyKey: "idem_race_same",
          actorId: player.id,
          eventId: ev.id,
          action: "claim",
          requestHash: hashA,
          statusCode: 200,
          responseJson: { status: "confirmed", chargedSek: 85 },
        }),
      ),
      t.db.transaction((tx) =>
        recordBookingAction(tx, clock, {
          idempotencyKey: "idem_race_same",
          actorId: player.id,
          eventId: ev.id,
          action: "claim",
          requestHash: hashA,
          statusCode: 200,
          responseJson: { status: "confirmed", chargedSek: 85 },
        }),
      ),
    ]);
    expect(sameResults.map((r) => r.kind).sort()).toEqual(["hit", "recorded"]);

    const hashB = await hashBookingPayload("POST", `/api/v1/events/${ev.id}/claim`, {
      offerId: "off_other",
    });
    const diffResults = await Promise.all([
      t.db.transaction((tx) =>
        recordBookingAction(tx, clock, {
          idempotencyKey: "idem_race_diff",
          actorId: player.id,
          eventId: ev.id,
          action: "claim",
          requestHash: hashA,
          statusCode: 200,
          responseJson: { status: "confirmed", chargedSek: 85 },
        }),
      ),
      t.db.transaction((tx) =>
        recordBookingAction(tx, clock, {
          idempotencyKey: "idem_race_diff",
          actorId: player.id,
          eventId: ev.id,
          action: "claim",
          requestHash: hashB,
          statusCode: 200,
          responseJson: { status: "confirmed", chargedSek: 120 },
        }),
      ),
    ]);
    expect(diffResults.map((r) => r.kind).sort()).toEqual(["mismatch", "recorded"]);
  });
});
