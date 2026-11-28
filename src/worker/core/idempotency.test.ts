import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { eq } from "drizzle-orm";

import { idempotencyRecord, ledgerEntry } from "../../../db/schema";
import { FixedClock } from "./clock";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { idempotencyKeyMiddleware } from "./idempotency";
import { insertIdempotent } from "./db/idempotent-insert";

describe("DB idempotency helper", () => {
  let t: TestDatabase;

  beforeEach(async () => {
    t = await createTestDatabase();
  });

  afterEach(async () => {
    await t.close();
  });

  it("10 concurrent idempotent inserts with one key produce exactly 1 row", async () => {
    const member = await makeMember(t.db);
    const values = {
      memberId: member.id,
      kind: "charge" as const,
      amountSek: 150,
      reason: "pass" as const,
      note: "pass purchase",
      createdBy: member.id,
      idempotencyKey: "pass-purchase-42",
    };

    await Promise.all(Array.from({ length: 10 }, () => insertIdempotent(t.db, values)));

    const rows = await t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.idempotencyKey, "pass-purchase-42"));
    expect(rows).toHaveLength(1);
  });
});

describe("HTTP Idempotency-Key middleware", () => {
  let t: TestDatabase;

  beforeEach(async () => {
    t = await createTestDatabase();
  });

  afterEach(async () => {
    await t.close();
  });

  it("replays the stored response for a repeated key without running the handler again", async () => {
    let handlerCalls = 0;
    const app = new Hono();
    app.post(
      "/api/v1/ledger",
      idempotencyKeyMiddleware({
        db: t.db,
        route: "POST /api/v1/ledger",
        actorOf: () => "actor-1",
      }),
      (c) => {
        handlerCalls += 1;
        return c.json({ created: handlerCalls }, 201);
      },
    );

    const send = () =>
      app.request("/api/v1/ledger", {
        method: "POST",
        headers: { "Idempotency-Key": "key-abc" },
      });

    const first = await send();
    const second = await send();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual({ created: 1 });
    expect(handlerCalls).toBe(1);
  });

  it("runs the handler once when the same key arrives concurrently (double-tap)", async () => {
    let handlerCalls = 0;
    const app = new Hono();
    app.post(
      "/api/v1/rsvp",
      idempotencyKeyMiddleware({ db: t.db, route: "POST /api/v1/rsvp", actorOf: () => "actor-1" }),
      async (c) => {
        handlerCalls += 1;
        // Slow handler: both requests are in flight before either stores its response.
        await new Promise((resolve) => setTimeout(resolve, 50));
        return c.json({ rsvp: "confirmed" }, 201);
      },
    );

    const send = () =>
      app.request("/api/v1/rsvp", { method: "POST", headers: { "Idempotency-Key": "tap-1" } });
    const responses = await Promise.all([send(), send(), send()]);

    expect(handlerCalls).toBe(1);
    const statuses = responses.map((r) => r.status).sort();
    // One request wins with 201; the others are told it is still in progress (409),
    // so the client retries and then gets the stored 201.
    expect(statuses).toEqual([201, 409, 409]);
    const retry = await send();
    expect(retry.status).toBe(201);
    expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    expect(handlerCalls).toBe(1);
  });

  it("releases the key when the handler fails, so a retry runs again", async () => {
    let handlerCalls = 0;
    const app = new Hono();
    app.post(
      "/api/v1/rsvp",
      idempotencyKeyMiddleware({ db: t.db, route: "POST /api/v1/rsvp", actorOf: () => "actor-1" }),
      (c) => {
        handlerCalls += 1;
        if (handlerCalls === 1) throw new Error("db down");
        return c.json({ rsvp: "confirmed" }, 201);
      },
    );
    app.onError((_error, c) => c.json({ error: "internal" }, 500));

    const send = () =>
      app.request("/api/v1/rsvp", { method: "POST", headers: { "Idempotency-Key": "tap-2" } });
    expect((await send()).status).toBe(500);
    expect((await send()).status).toBe(201);
    expect(handlerCalls).toBe(2);
  });

  it("rejects a money POST without an Idempotency-Key header", async () => {
    const app = new Hono();
    app.post(
      "/api/v1/ledger",
      idempotencyKeyMiddleware({
        db: t.db,
        route: "POST /api/v1/ledger",
        actorOf: () => "actor-1",
      }),
      (c) => c.json({ ok: true }, 201),
    );
    const res = await app.request("/api/v1/ledger", { method: "POST" });
    expect(res.status).toBe(400);
  });

  it("rejects empty/whitespace or oversized Idempotency-Key headers", async () => {
    const app = new Hono();
    app.post(
      "/api/v1/ledger",
      idempotencyKeyMiddleware({
        db: t.db,
        route: "POST /api/v1/ledger",
        actorOf: () => "actor-1",
      }),
      (c) => c.json({ ok: true }, 201),
    );
    expect(
      (
        await app.request("/api/v1/ledger", {
          method: "POST",
          headers: { "Idempotency-Key": "   " },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request("/api/v1/ledger", {
          method: "POST",
          headers: { "Idempotency-Key": "x".repeat(256) },
        })
      ).status,
    ).toBe(400);
  });

  it("returns 409 on payload mismatch for a reused Idempotency-Key", async () => {
    let handlerCalls = 0;
    const app = new Hono();
    app.post(
      "/api/v1/rsvp",
      idempotencyKeyMiddleware({ db: t.db, route: "POST /api/v1/rsvp", actorOf: () => "actor-1" }),
      async (c) => {
        handlerCalls += 1;
        const body: unknown = await c.req.json();
        return c.json({ received: body }, 201);
      },
    );

    const first = await app.request("/api/v1/rsvp", {
      method: "POST",
      headers: { "Idempotency-Key": "same-key", "Content-Type": "application/json" },
      body: JSON.stringify({ status: "going" }),
    });
    expect(first.status).toBe(201);

    const mismatch = await app.request("/api/v1/rsvp", {
      method: "POST",
      headers: { "Idempotency-Key": "same-key", "Content-Type": "application/json" },
      body: JSON.stringify({ status: "declined" }),
    });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ error: "idempotency_key_payload_mismatch" });
    expect(handlerCalls).toBe(1);
  });

  it("records createdAt using the injected clock rather than DB now()", async () => {
    const fixed = new Date("2020-01-02T03:04:05.000Z");
    const app = new Hono();
    app.post(
      "/api/v1/rsvp",
      idempotencyKeyMiddleware({
        db: t.db,
        clock: new FixedClock(fixed),
        route: "POST /api/v1/rsvp",
        actorOf: () => "actor-1",
      }),
      (c) => c.json({ ok: true }, 201),
    );

    expect(
      (
        await app.request("/api/v1/rsvp", {
          method: "POST",
          headers: { "Idempotency-Key": "clock-key" },
        })
      ).status,
    ).toBe(201);

    const [row] = await t.db
      .select()
      .from(idempotencyRecord)
      .where(eq(idempotencyRecord.key, "clock-key"));
    expect(row?.createdAt.toISOString()).toBe(fixed.toISOString());
  });
});
