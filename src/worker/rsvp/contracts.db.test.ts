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

  it("blocks stale clients on v2 events with 409 refresh_required while allowing legacy events", () => {
    expect(BOOKING_CONTRACT_HEADER).toBe("X-Booking-Contract");
    expect(BOOKING_CONTRACT_VERSION).toBe("2");

    expect(requireBookingContractVersion(undefined, "legacy")).toEqual({ ok: true });
    expect(requireBookingContractVersion("1", "legacy")).toEqual({ ok: true });
    expect(requireBookingContractVersion("2", "legacy")).toEqual({ ok: true });

    expect(requireBookingContractVersion("2", "v2")).toEqual({ ok: true });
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
  });

  it("hashes method, path, and payload canonically with SHA-256", async () => {
    const a = await hashBookingPayload("POST", "/api/v1/events/e1/claim", {
      offerId: "off_1",
      expectFeeSek: 85,
    });
    const b = await hashBookingPayload("POST", "/api/v1/events/e1/claim", {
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

  it("recovers committed booking_action results across retries without HTTP idempotency_record and rejects payload mismatch", async () => {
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

    const miss = await findBookingAction(t.db, { ...base, requestHash });
    expect(miss).toBe("miss");

    const responseJson = { status: "confirmed", seatId: "rsv_1", chargedSek: 85 };
    const recorded = await recordBookingAction(t.db, clock, {
      ...base,
      requestHash,
      statusCode: 200,
      responseJson,
    });
    expect(recorded.kind).toBe("recorded");

    // Confirm HTTP idempotency_record is empty — recovery comes solely from booking_action.
    const httpCache = await t.db
      .select()
      .from(idempotencyRecord)
      .where(eq(idempotencyRecord.key, base.idempotencyKey));
    expect(httpCache).toEqual([]);

    const hit = await findBookingAction(t.db, { ...base, requestHash });
    expect(hit).toEqual({ kind: "hit", statusCode: 200, responseJson });

    const duplicate = await recordBookingAction(t.db, clock, {
      ...base,
      requestHash,
      statusCode: 200,
      responseJson: { status: "should_not_replace" },
    });
    expect(duplicate).toEqual({ kind: "hit", statusCode: 200, responseJson });

    const findMismatch = await findBookingAction(t.db, { ...base, requestHash: otherHash });
    expect(findMismatch).toEqual({ kind: "mismatch" });

    const recordMismatch = await recordBookingAction(t.db, clock, {
      ...base,
      requestHash: otherHash,
      statusCode: 409,
      responseJson: { error: "should_not_overwrite" },
    });
    expect(recordMismatch).toEqual({ kind: "mismatch" });
  });
});
