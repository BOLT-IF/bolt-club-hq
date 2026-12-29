import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { eq } from "drizzle-orm";

import { idempotencyRecord } from "../../../db/schema";
import { FixedClock } from "./clock";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { idempotencyKeyMiddleware, SKIP_IDEMPOTENCY_STORE_HEADER } from "./idempotency";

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
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const app = new Hono();
    app.post(
      "/api/v1/rsvp",
      idempotencyKeyMiddleware({ db: t.db, route: "POST /api/v1/rsvp", actorOf: () => "actor-1" }),
      async (c) => {
        handlerCalls += 1;
        if (handlerCalls === 1) await pending;
        return c.json({ rsvp: "confirmed" }, 201);
      },
    );

    const send = () =>
      app.request("/api/v1/rsvp", { method: "POST", headers: { "Idempotency-Key": "tap-1" } });
    // Race all three inserts. Hold the winner until both other requests finish.
    let finished = 0;
    const tap = async () => {
      try {
        return await send();
      } finally {
        if (++finished === 2) release();
      }
    };
    const responses = await Promise.all([tap(), tap(), tap()]);
    expect(handlerCalls).toBe(1);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409, 409]);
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

  it("by default still caches a 4xx and replays it (existing routes unchanged)", async () => {
    let handlerCalls = 0;
    const app = new Hono();
    app.post(
      "/api/v1/claims",
      idempotencyKeyMiddleware({ db: t.db, route: "POST /api/v1/claims", actorOf: () => "a" }),
      (c) => {
        handlerCalls += 1;
        return c.json({ error: "duplicate_claim" }, 409);
      },
    );
    const send = () =>
      app.request("/api/v1/claims", { method: "POST", headers: { "Idempotency-Key": "k4" } });
    expect((await send()).status).toBe(409);
    const replay = await send();
    expect(replay.status).toBe(409);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(handlerCalls).toBe(1);
  });

  it("cacheClientErrors: false releases the claim on a 4xx, so the same key runs again", async () => {
    let handlerCalls = 0;
    const app = new Hono();
    app.post(
      "/api/v1/receipts",
      idempotencyKeyMiddleware({
        db: t.db,
        route: "POST /api/v1/receipts",
        actorOf: () => "a",
        cacheClientErrors: false,
      }),
      (c) => {
        handlerCalls += 1;
        return handlerCalls === 1
          ? c.json({ error: "receipt_details_missing" }, 409)
          : c.json({ id: "r1" }, 201);
      },
    );
    const send = () =>
      app.request("/api/v1/receipts", { method: "POST", headers: { "Idempotency-Key": "k5" } });
    expect((await send()).status).toBe(409);
    expect(await t.db.select().from(idempotencyRecord)).toEqual([]);
    const second = await send();
    expect(second.status).toBe(201);
    expect(second.headers.get("Idempotent-Replayed")).toBeNull();
    // A 2xx is still kept and replayed.
    const third = await send();
    expect(third.headers.get("Idempotent-Replayed")).toBe("true");
    expect(handlerCalls).toBe(2);
  });

  it("storeResponse keeps a locator instead of the body; replayResponse rebuilds the answer", async () => {
    let handlerCalls = 0;
    let state = "active";
    const app = new Hono();
    app.post(
      "/api/v1/receipts",
      idempotencyKeyMiddleware({
        db: t.db,
        route: "POST /api/v1/receipts",
        actorOf: () => "a",
        storeResponse: async (res) => {
          const body = await res.json<{ id: string }>();
          return JSON.stringify({ receiptId: body.id });
        },
        replayResponse: (c, stored) => {
          const { receiptId } = JSON.parse(stored) as { receiptId: string };
          return Promise.resolve(
            state === "active"
              ? c.json({ id: receiptId, secret: "fresh" }, 201)
              : c.json({ error: "receipt_not_active" }, 410),
          );
        },
      }),
      (c) => {
        handlerCalls += 1;
        return c.json({ id: "r9", secret: "personnummer" }, 201);
      },
    );
    const send = () =>
      app.request("/api/v1/receipts", { method: "POST", headers: { "Idempotency-Key": "k6" } });
    const first = await send();
    expect(await first.json()).toEqual({ id: "r9", secret: "personnummer" });
    const [row] = await t.db.select().from(idempotencyRecord);
    expect(row?.responseBody).toBe(JSON.stringify({ receiptId: "r9" }));
    expect(row?.responseStatus).toBe(201);

    const replay = await send();
    expect(replay.status).toBe(201);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await replay.json()).toEqual({ id: "r9", secret: "fresh" });

    state = "voided";
    const gone = await send();
    expect(gone.status).toBe(410);
    expect(gone.headers.get("Idempotent-Replayed")).toBe("true");
    expect(handlerCalls).toBe(1);
  });

  it("replayResponse returning null falls back to the stored body", async () => {
    const app = new Hono();
    app.post(
      "/api/v1/void",
      idempotencyKeyMiddleware({
        db: t.db,
        route: "POST /api/v1/void",
        actorOf: () => "a",
        replayResponse: () => Promise.resolve(null),
      }),
      (c) => c.json({ status: "voided" }, 200),
    );
    const send = () =>
      app.request("/api/v1/void", { method: "POST", headers: { "Idempotency-Key": "k7" } });
    await send();
    const replay = await send();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await replay.json()).toEqual({ status: "voided" });
  });

  it("releases the claim when storeResponse throws instead of stranding in-progress", async () => {
    let attempts = 0;
    const app = new Hono();
    app.post(
      "/api/v1/receipts",
      idempotencyKeyMiddleware({
        db: t.db,
        route: "POST /api/v1/receipts",
        actorOf: () => "a",
        storeResponse: async (res) => {
          attempts += 1;
          if (attempts === 1) throw new Error("transient store failure");
          return res.text();
        },
      }),
      (c) => c.json({ id: "r-ok" }, 201),
    );
    app.onError((_err, c) => c.json({ error: "internal" }, 500));

    const send = () =>
      app.request("/api/v1/receipts", { method: "POST", headers: { "Idempotency-Key": "k8" } });
    expect((await send()).status).toBe(500);
    expect(await t.db.select().from(idempotencyRecord)).toEqual([]);

    const retry = await send();
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual({ id: "r-ok" });
  });

  it("releases the claim and strips SKIP_IDEMPOTENCY_STORE_HEADER when set by the handler", async () => {
    const app = new Hono();
    app.post(
      "/api/v1/receipts",
      idempotencyKeyMiddleware({
        db: t.db,
        route: "POST /api/v1/receipts",
        actorOf: () => "a",
      }),
      (c) => {
        c.header("Idempotent-Replayed", "true");
        c.header(SKIP_IDEMPOTENCY_STORE_HEADER, "1");
        return c.json({ id: "r-existing" }, 201);
      },
    );

    const res = await app.request("/api/v1/receipts", {
      method: "POST",
      headers: { "Idempotency-Key": "k9" },
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("Idempotent-Replayed")).toBe("true");
    expect(res.headers.get(SKIP_IDEMPOTENCY_STORE_HEADER)).toBeNull();
    expect(await t.db.select().from(idempotencyRecord)).toEqual([]);
  });
});
