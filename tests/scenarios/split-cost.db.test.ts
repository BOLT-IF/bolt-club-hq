/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- scenario test inspects JSON response bodies field by field. */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FixedClock } from "../../src/worker/core/clock";
import { configureRequestDeps } from "../../src/worker/core/context";
import { TEST_NOW_HEADER } from "../../src/worker/core/test-clock";
import { TEST_IDENTITY_HEADER } from "../../src/worker/core/test-identity";
import { configureEventsDeps } from "../../src/worker/events/deps";
import eventsRoutes from "../../src/worker/events/routes";
import ledgerRoutes from "../../src/worker/ledger/routes";
import { requestIdMiddleware } from "../../src/worker/ops/logging";
import { API_BASE_PATH } from "../../src/worker/registry";
import { configureRsvpDeps } from "../../src/worker/rsvp/deps";
import rsvpRoutes from "../../src/worker/rsvp/routes";
import { createTestDatabase, type TestDatabase } from "../../src/worker/test-support/database";
import { makeMember } from "../../src/worker/test-support/factories";
import { FakePublishOg } from "../../src/worker/test-support/fakes";
import type { AppEnv } from "../../src/worker/types";

type Member = Awaited<ReturnType<typeof makeMember>>;

describe("S13.4 split-cost full-stack scenario", () => {
  let t: TestDatabase;
  let env: Cloudflare.Env;
  let testNow: string;
  let keySeq = 0;

  const app = () =>
    new Hono<AppEnv>()
      .use("*", requestIdMiddleware({ now: () => Date.parse(testNow) }))
      .route(API_BASE_PATH, eventsRoutes)
      .route(API_BASE_PATH, rsvpRoutes)
      .route(API_BASE_PATH, ledgerRoutes);

  async function api(
    as: Member,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: { body?: unknown; key?: string | null } = {},
  ) {
    const headers: Record<string, string> = {
      [TEST_IDENTITY_HEADER]: as.clerkUserId,
      [TEST_NOW_HEADER]: testNow,
    };
    if (method !== "GET" && opts.key !== null) {
      headers["Idempotency-Key"] = opts.key ?? `s13_${String(++keySeq)}`;
    }
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await app().request(`${API_BASE_PATH}${path}`, init, env);
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed test helper
    let body: any = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: res.status, body };
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    testNow = "2027-04-14T10:00:00.000Z";
    env = { ENV: "test" } as unknown as Cloudflare.Env;
    // Sentinel fallback clock proves X-Test-Now is what drives request time.
    configureRequestDeps({
      db: () => Promise.resolve(t.db),
      clock: new FixedClock("2026-01-01T00:00:00.000Z"),
    });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
    configureRsvpDeps({});
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  it("club total-mode one-off (200 kr / 15 spots) bills 14 kr per attendee at close-on-read (210 kr collected)", async () => {
    const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Alice" });
    const members: Member[] = [];
    for (let i = 1; i <= 15; i++) {
      members.push(await makeMember(t.db, { displayName: `Player ${String(i)}` }));
    }

    // 1. Admin creates 200 kr / 15-spot club one-off before RSVP close.
    const createRes = await api(admin, "POST", "/events", {
      body: {
        title: "Friday Court Split",
        format: "Men's Doubles",
        startsAt: "2027-04-16T17:00:00.000Z",
        endsAt: "2027-04-16T18:30:00.000Z",
        rsvpCloseAt: "2027-04-15T17:00:00.000Z",
        capacity: 15,
        adhocFee: 200,
        adhocFeeMode: "total",
        eventScope: "club",
      },
    });
    expect(createRes.status).toBe(201);
    const eventId = createRes.body.event.id as string;
    const slug = createRes.body.event.slug as string;

    // 2. 15 active members RSVP before close.
    for (const m of members) {
      const rsvpRes = await api(m, "PUT", `/events/${eventId}/rsvp`, { body: { guests: [] } });
      expect(rsvpRes.status).toBe(200);
      expect(rsvpRes.body.rsvp.status).toBe("requested");
    }

    // 3. Before close: event is scheduled with settledShareSek: null and 0 ledger entries.
    const beforeClose = await api(members[0]!, "GET", `/events/by-slug/${slug}`);
    expect(beforeClose.status).toBe(200);
    expect(beforeClose.body.event).toMatchObject({
      id: eventId,
      adhocFee: 200,
      adhocFeeMode: "total",
      settledShareSek: null,
      status: "scheduled",
    });

    for (const m of members) {
      const ledgerRes = await api(m, "GET", "/me/ledger");
      expect(ledgerRes.status).toBe(200);
      expect(ledgerRes.body.items).toEqual([]);
      expect(ledgerRes.body.owedSek).toBe(0);
    }

    // 4. Advance X-Test-Now past rsvpCloseAt and read event by slug (triggers close-on-read).
    testNow = "2027-04-15T17:05:00.000Z";
    const afterClose = await api(members[0]!, "GET", `/events/by-slug/${slug}`);
    expect(afterClose.status).toBe(200);

    // 5. Event is closed with settledShareSek: 14 (ceil(200 / 15)).
    expect(afterClose.body.event).toMatchObject({
      id: eventId,
      adhocFee: 200,
      adhocFeeMode: "total",
      settledShareSek: 14,
      status: "closed",
    });

    // 6. Every attendee has one 14 kr adhoc charge; total collected = 210 kr (10 kr surplus).
    let totalCollectedSek = 0;
    for (const m of members) {
      const ledgerRes = await api(m, "GET", "/me/ledger");
      expect(ledgerRes.status).toBe(200);
      expect(ledgerRes.body.owedSek).toBe(14);
      expect(ledgerRes.body.balanceSek).toBe(14);
      expect(ledgerRes.body.items).toHaveLength(1);
      expect(ledgerRes.body.items[0]).toMatchObject({
        kind: "charge",
        reason: "adhoc",
        amountSek: 14,
        status: "unpaid",
        eventId,
        eventTitle: "Friday Court Split",
      });
      totalCollectedSek += ledgerRes.body.owedSek as number;
    }
    expect(totalCollectedSek).toBe(210);
  });

  it("member total-mode one-off (200 kr / 15 spots) sets settledShareSek: 14 at close with zero ledger entries", async () => {
    const organizer = await makeMember(t.db, { role: "member", displayName: "Organizer Mia" });
    const attendees: Member[] = [organizer];
    for (let i = 2; i <= 15; i++) {
      attendees.push(await makeMember(t.db, { displayName: `Member ${String(i)}` }));
    }

    // 1. Regular member creates a 200 kr / 15-spot member one-off.
    const createRes = await api(organizer, "POST", "/events", {
      body: {
        title: "Member Court Split",
        format: "Mixed Doubles",
        startsAt: "2027-04-16T17:00:00.000Z",
        endsAt: "2027-04-16T18:30:00.000Z",
        rsvpCloseAt: "2027-04-15T17:00:00.000Z",
        capacity: 15,
        adhocFee: 200,
        adhocFeeMode: "total",
      },
    });
    expect(createRes.status).toBe(201);
    const eventId = createRes.body.event.id as string;
    const slug = createRes.body.event.slug as string;

    // 2. 15 members RSVP before close (member one-offs confirm immediately).
    for (const m of attendees) {
      const rsvpRes = await api(m, "PUT", `/events/${eventId}/rsvp`, { body: { guests: [] } });
      expect(rsvpRes.status).toBe(200);
      expect(rsvpRes.body.rsvp.status).toBe("confirmed");
    }

    // 3. Advance X-Test-Now past rsvpCloseAt and read event by slug (triggers close-on-read).
    testNow = "2027-04-15T17:05:00.000Z";
    const afterClose = await api(organizer, "GET", `/events/by-slug/${slug}`);
    expect(afterClose.status).toBe(200);

    // 4. Event is closed with settledShareSek: 14, and all attendees have 0 ledger entries.
    expect(afterClose.body.event).toMatchObject({
      id: eventId,
      kind: "member_oneoff",
      adhocFee: 200,
      adhocFeeMode: "total",
      settledShareSek: 14,
      status: "closed",
    });

    for (const m of attendees) {
      const ledgerRes = await api(m, "GET", "/me/ledger");
      expect(ledgerRes.status).toBe(200);
      expect(ledgerRes.body.items).toEqual([]);
      expect(ledgerRes.body.owedSek).toBe(0);
      expect(ledgerRes.body.balanceSek).toBe(0);
    }
  });
});
