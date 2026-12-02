/**
 * QA probe I1: executed authorization matrix (route x persona) through the real app.
 *
 * Run (not part of CI):
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/club_test \
 *     npx vitest run --config tests/qa/vitest.config.ts tests/qa/authz-matrix.db.test.ts
 *
 * Each cell is the actual HTTP status. Expected values are derived from guard semantics
 * (core/permissions.ts) and the handler code read for the handler-level rows
 * (rsvp/eventchange.ts, attendance/model.ts, events/audience.ts, members/join.ts, ...).
 * `null` means "handler-dependent, log only" (still asserted < 500).
 * Writes use harmless or obviously-invalid bodies; a 400/404/409 proves the guard passed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  event,
  eventEligibleMember,
  member as memberTable,
  poll,
  pollOption,
  series,
  seriesCaptain,
  term,
} from "../../db/schema";
import { eq } from "drizzle-orm";
import { createApp } from "../../src/worker/app";
import { FixedClock } from "../../src/worker/core/clock";
import { configureRequestDeps } from "../../src/worker/core/context";
import { TEST_IDENTITY_HEADER } from "../../src/worker/core/test-identity";
import { configureEventsDeps } from "../../src/worker/events/deps";
import { erasedClerkId } from "../../src/worker/privacy/erasure";
import { configureRsvpDeps } from "../../src/worker/rsvp/deps";
import { createTestDatabase, type TestDatabase } from "../../src/worker/test-support/database";
import { makeMember } from "../../src/worker/test-support/factories";
import { FakePublishOg } from "../../src/worker/test-support/fakes";

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    get: (k: string) => Promise.resolve(store.get(k) ?? null),
    put: (k: string, v: string) => {
      store.set(k, v);
      return Promise.resolve();
    },
    delete: (k: string) => {
      store.delete(k);
      return Promise.resolve();
    },
  };
}

const PERSONAS = [
  "anon",
  "pending",
  "member",
  "captain_own",
  "captain_other",
  "admin",
  "exited",
  "erased",
] as const;
type Persona = (typeof PERSONAS)[number];

type Cell = number | number[] | null;
type Row8 = readonly [Cell, Cell, Cell, Cell, Cell, Cell, Cell, Cell];

interface Ids {
  E1: string; // series event in S1, audience all
  E2: string; // series event in S1, audience "members" (nobody eligible)
  E3: string; // member_oneoff hosted by `member`
  S1: string;
  S2: string;
  POLL: string;
  victim: string;
  slug: string;
}

interface RouteDef {
  name: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: (self: string | null, ids: Ids) => string;
  body?: (persona: Persona) => unknown;
  headers?: Record<string, string>;
  expect: Row8;
}

// Column order: anon, pending, member, captain_own, captain_other, admin, exited, erased.
const ADMIN_ONLY: Row8 = [401, 403, 403, 403, 403, null, 403, 403];
const MEMBER_LEVEL_200: Row8 = [401, 403, 200, 200, 200, 200, 403, 403];
const MEMBER_LEVEL_H: Row8 = [401, 403, null, null, null, null, 403, 403];
const ALLOW_INACTIVE_200: Row8 = [401, 403, 200, 200, 200, 200, 200, 403];

const ROUTES: RouteDef[] = [
  {
    name: "GET me",
    method: "GET",
    path: () => "/api/v1/me",
    expect: [401, 200, 200, 200, 200, 200, 200, 200],
  },
  { name: "GET members", method: "GET", path: () => "/api/v1/members", expect: MEMBER_LEVEL_200 },
  {
    name: "GET admin/members",
    method: "GET",
    path: () => "/api/v1/admin/members",
    expect: [401, 403, 403, 403, 403, 200, 403, 403],
  },
  {
    name: "GET events/E1",
    method: "GET",
    path: (_s, i) => `/api/v1/events/${i.E1}`,
    expect: MEMBER_LEVEL_200,
  },
  {
    name: "GET events/E2 (members-only audience)",
    method: "GET",
    path: (_s, i) => `/api/v1/events/${i.E2}`,
    expect: [401, 403, 403, 403, 403, 200, 403, 403],
  },
  {
    name: "GET events/E1/attendees",
    method: "GET",
    path: (_s, i) => `/api/v1/events/${i.E1}/attendees`,
    expect: MEMBER_LEVEL_200,
  },
  {
    name: "GET events/E2/attendees",
    method: "GET",
    path: (_s, i) => `/api/v1/events/${i.E2}/attendees`,
    expect: [401, 403, 403, 403, 403, 200, 403, 403],
  },
  {
    name: "GET events/E1/rsvp",
    method: "GET",
    path: (_s, i) => `/api/v1/events/${i.E1}/rsvp`,
    expect: MEMBER_LEVEL_H,
  },
  {
    name: "GET events/E2/rsvp",
    method: "GET",
    path: (_s, i) => `/api/v1/events/${i.E2}/rsvp`,
    expect: [401, 403, 403, 403, 403, null, 403, 403],
  },
  {
    name: "GET events/oneoff/options",
    method: "GET",
    path: () => "/api/v1/events/oneoff/options",
    expect: MEMBER_LEVEL_200,
  },
  { name: "GET series", method: "GET", path: () => "/api/v1/series", expect: MEMBER_LEVEL_200 },
  {
    name: "GET series/S1",
    method: "GET",
    path: (_s, i) => `/api/v1/series/${i.S1}`,
    expect: [401, 403, 403, 200, 403, 200, 403, 403],
  },
  {
    name: "GET series/S2",
    method: "GET",
    path: (_s, i) => `/api/v1/series/${i.S2}`,
    expect: [401, 403, 403, 403, 200, 200, 403, 403],
  },
  {
    name: "GET series/captain-candidates",
    method: "GET",
    path: () => "/api/v1/series/captain-candidates",
    expect: [401, 403, 403, 403, 403, 200, 403, 403],
  },
  { name: "GET terms", method: "GET", path: () => "/api/v1/terms", expect: ADMIN_ONLY },
  { name: "GET polls", method: "GET", path: () => "/api/v1/polls", expect: MEMBER_LEVEL_H },
  {
    name: "GET polls/POLL",
    method: "GET",
    path: (_s, i) => `/api/v1/polls/${i.POLL}`,
    expect: MEMBER_LEVEL_H,
  },
  {
    name: "GET passes/offers",
    method: "GET",
    path: () => "/api/v1/passes/offers",
    expect: MEMBER_LEVEL_H,
  },
  {
    name: "GET admin/passes",
    method: "GET",
    path: () => "/api/v1/admin/passes",
    expect: ADMIN_ONLY,
  },
  {
    name: "GET me/ledger",
    method: "GET",
    path: () => "/api/v1/me/ledger",
    expect: ALLOW_INACTIVE_200,
  },
  {
    name: "GET me/ledger?memberId=<victim>",
    method: "GET",
    path: (_s, i) => `/api/v1/me/ledger?memberId=${i.victim}`,
    expect: [401, 403, 403, 403, 403, 403, 403, 403],
  },
  {
    name: "GET me/ledger?memberId=<self>",
    method: "GET",
    path: (s) => `/api/v1/me/ledger?memberId=${s ?? "none"}`,
    expect: ALLOW_INACTIVE_200,
  },
  {
    name: "GET me/export",
    method: "GET",
    path: () => "/api/v1/me/export",
    expect: ALLOW_INACTIVE_200,
  },
  {
    name: "GET me/profile",
    method: "GET",
    path: () => "/api/v1/me/profile",
    expect: ALLOW_INACTIVE_200,
  },
  {
    name: "GET me/payment-claims",
    method: "GET",
    path: () => "/api/v1/me/payment-claims",
    expect: ALLOW_INACTIVE_200,
  },
  {
    name: "GET settings/public",
    method: "GET",
    path: () => "/api/v1/settings/public",
    expect: ALLOW_INACTIVE_200,
  },
  {
    name: "GET admin/settings",
    method: "GET",
    path: () => "/api/v1/admin/settings",
    expect: ADMIN_ONLY,
  },
  { name: "GET admin/audit", method: "GET", path: () => "/api/v1/admin/audit", expect: ADMIN_ONLY },
  {
    name: "GET admin/reminder-rules",
    method: "GET",
    path: () => "/api/v1/admin/reminder-rules",
    expect: ADMIN_ONLY,
  },
  {
    name: "GET admin/join-requests",
    method: "GET",
    path: () => "/api/v1/admin/join-requests",
    expect: [401, 403, 403, 403, 403, 200, 403, 403],
  },
  {
    name: "GET invites",
    method: "GET",
    path: () => "/api/v1/invites",
    expect: [401, 403, 403, 403, 403, 200, 403, 403],
  },
  {
    name: "GET admin/payment-claims",
    method: "GET",
    path: () => "/api/v1/admin/payment-claims",
    expect: ADMIN_ONLY,
  },
  {
    name: "GET notifications",
    method: "GET",
    path: () => "/api/v1/notifications",
    expect: MEMBER_LEVEL_200,
  },
  {
    name: "GET notifications/prefs",
    method: "GET",
    path: () => "/api/v1/notifications/prefs",
    expect: MEMBER_LEVEL_H,
  },
  {
    name: "GET push/vapid-public-key",
    method: "GET",
    path: () => "/api/v1/push/vapid-public-key",
    expect: MEMBER_LEVEL_200,
  },
  {
    name: "GET /media/:key (R2 miss)",
    method: "GET",
    path: () => "/media/abc.png",
    expect: [401, 403, 404, 404, 404, 404, 403, 403],
  },
  {
    name: "GET events/E1/attendance",
    method: "GET",
    path: (_s, i) => `/api/v1/events/${i.E1}/attendance`,
    expect: [401, 403, 403, 200, 403, 200, 403, 403],
  },
  {
    name: "GET events/E3/attendance (host=member)",
    method: "GET",
    path: (_s, i) => `/api/v1/events/${i.E3}/attendance`,
    expect: [401, 403, 200, 403, 403, 200, 403, 403],
  },
  // ---- writes (guard probes) ----
  {
    name: "POST admin/broadcasts {} ",
    method: "POST",
    path: () => "/api/v1/admin/broadcasts",
    body: () => ({}),
    expect: [401, 403, 403, 403, 403, 400, 403, 403],
  },
  {
    name: "POST admin/members/:id/erase (missing id)",
    method: "POST",
    path: () => "/api/v1/admin/members/does-not-exist/erase",
    body: () => ({}),
    expect: [401, 403, 403, 403, 403, 404, 403, 403],
  },
  {
    name: "POST series/S1/generate-events (non-admin)",
    method: "POST",
    path: (_s, i) => `/api/v1/series/${i.S1}/generate-events`,
    body: () => ({}),
    expect: [401, 403, null, null, null, null, 403, 403],
  },
  {
    name: "PATCH members/<self>",
    method: "PATCH",
    path: (s) => `/api/v1/members/${s ?? "none"}`,
    body: (p) => ({ displayName: `Self ${p}` }),
    expect: [401, 403, 200, 200, 200, 200, 403, 403],
  },
  {
    name: "PATCH members/<victim>",
    method: "PATCH",
    path: (_s, i) => `/api/v1/members/${i.victim}`,
    body: (p) => ({ displayName: `Victim by ${p}` }),
    expect: [401, 403, 403, 403, 403, 200, 403, 403],
  },
  {
    name: "PATCH members/<victim> paymentRef (admin-only field)",
    method: "PATCH",
    path: (_s, i) => `/api/v1/members/${i.victim}`,
    body: () => ({ paymentRef: "bad ref" }),
    expect: [401, 403, 403, 403, 403, 400, 403, 403],
  },
  {
    name: "PATCH members/<self> paymentRef (owner, admin-only field)",
    method: "PATCH",
    path: (s) => `/api/v1/members/${s ?? "none"}`,
    body: () => ({ paymentRef: "bad ref" }),
    expect: [401, 403, 403, 403, 403, 400, 403, 403],
  },
  {
    name: "PATCH members/<victim>/role (non-admin)",
    method: "PATCH",
    path: (_s, i) => `/api/v1/members/${i.victim}/role`,
    body: () => ({}),
    expect: [401, 403, 403, 403, 403, 400, 403, 403],
  },
  {
    name: "PUT events/E1/attendance {} (manager check)",
    method: "PUT",
    path: (_s, i) => `/api/v1/events/${i.E1}/attendance`,
    body: () => ({}),
    expect: [401, 403, 403, 200, 403, 200, 403, 403],
  },
  {
    name: "PUT events/E3/attendance {} (host=member)",
    method: "PUT",
    path: (_s, i) => `/api/v1/events/${i.E3}/attendance`,
    body: () => ({}),
    expect: [401, 403, 200, 403, 403, 200, 403, 403],
  },
  {
    name: "PATCH events/E1 {title} (series event)",
    method: "PATCH",
    path: (_s, i) => `/api/v1/events/${i.E1}`,
    body: (p) => ({ title: `E1 by ${p}` }),
    expect: [401, 403, 403, 200, 403, 200, 403, 403],
  },
  {
    name: "PATCH events/E3 {title} (oneoff host=member)",
    method: "PATCH",
    path: (_s, i) => `/api/v1/events/${i.E3}`,
    body: (p) => ({ title: `E3 by ${p}` }),
    expect: [401, 403, 200, 403, 403, 200, 403, 403],
  },
  {
    name: "PATCH events/missing {title}",
    method: "PATCH",
    path: () => "/api/v1/events/no-such-event",
    body: () => ({ title: "x" }),
    expect: [401, 403, 404, 404, 404, 404, 403, 403],
  },
  {
    name: "POST join-requests {} (empty body)",
    method: "POST",
    path: () => "/api/v1/join-requests",
    body: () => ({}),
    expect: [401, 400, 400, 400, 400, 400, 400, 400],
  },
  {
    name: "POST join-requests {event_link slug}",
    method: "POST",
    path: (_s, i) => `/api/v1/join-requests?x=${i.slug}`,
    body: () => ({ via: "event_link", slug: "e1-slug" }),
    expect: [401, 201, 409, 409, 409, 409, 409, 403],
  },
];

describe("I1 authorization matrix", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let kv: ReturnType<typeof fakeKv>;
  let env: Cloudflare.Env;
  let keySeq = 0;

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock("2027-03-01T10:00:00Z");
    kv = fakeKv();
    env = {
      ENV: "test",
      KV: kv,
      VAPID_PUBLIC_KEY: "qa-vapid-key",
      MEDIA: { get: () => Promise.resolve(null) },
    } as unknown as Cloudflare.Env;
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
    configureRsvpDeps({});
  });

  afterEach(async () => {
    configureRequestDeps({});
    configureEventsDeps({});
    configureRsvpDeps({});
    await t.close();
  });

  async function call(
    clerkId: string | null,
    method: string,
    path: string,
    body: unknown,
    extra: Record<string, string> = {},
  ) {
    const headers: Record<string, string> = { ...extra };
    if (clerkId !== null) headers[TEST_IDENTITY_HEADER] = clerkId;
    if (method !== "GET") headers["Idempotency-Key"] = `qa_${String(++keySeq)}`;
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await createApp().request(path, init, env);
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const errorCode =
      typeof json === "object" && json !== null && "error" in json ? String(json.error) : "";
    return { status: res.status, errorCode, json };
  }

  it("executes every route x persona and matches the derived expectations", async () => {
    // ---- personas ----
    const admin = await makeMember(t.db, { id: "m_admin", role: "admin", displayName: "Admin" });
    const pending = await makeMember(t.db, { id: "m_pending", status: "pending" });
    const plain = await makeMember(t.db, { id: "m_member", displayName: "Plain" });
    const capOwn = await makeMember(t.db, { id: "m_cap_own", displayName: "CaptainOwn" });
    const capOther = await makeMember(t.db, { id: "m_cap_other", displayName: "CaptainOther" });
    const exited = await makeMember(t.db, { id: "m_exited", status: "inactive" });
    const erasedRow = await makeMember(t.db, { id: "m_erased", status: "erased" });
    const victim = await makeMember(t.db, { id: "m_victim", displayName: "Victim" });
    // What eraseMember leaves behind: pseudonymised clerk id, no email/roster name.
    const erasedClerk = erasedClerkId(erasedRow.id);
    await t.db
      .update(memberTable)
      .set({ clerkUserId: erasedClerk, email: null, rosterName: null })
      .where(eq(memberTable.id, erasedRow.id));

    const clerkOf: Record<Persona, string | null> = {
      anon: null,
      pending: pending.clerkUserId,
      member: plain.clerkUserId,
      captain_own: capOwn.clerkUserId,
      captain_other: capOther.clerkUserId,
      admin: admin.clerkUserId,
      exited: exited.clerkUserId,
      erased: erasedClerk,
    };
    const selfOf: Record<Persona, string | null> = {
      anon: null,
      pending: pending.id,
      member: plain.id,
      captain_own: capOwn.id,
      captain_other: capOther.id,
      admin: admin.id,
      exited: exited.id,
      erased: erasedRow.id,
    };

    // ---- club data ----
    await t.db.insert(term).values({
      id: "t1",
      name: "Spring 2027",
      startsOn: "2027-03-01",
      endsOn: "2027-06-30",
      status: "active",
    });
    const baseSeries = {
      termId: "t1",
      format: "Mixed Doubles" as const,
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      capacity: 10,
      passPrice: 1000,
      adhocFee: 100,
      passCap: 5,
    };
    await t.db.insert(series).values([
      { ...baseSeries, id: "S1", name: "Series One", shareSlug: "s1-slug" },
      { ...baseSeries, id: "S2", name: "Series Two", shareSlug: "s2-slug" },
    ]);
    await t.db.insert(seriesCaptain).values([
      { seriesId: "S1", memberId: capOwn.id },
      { seriesId: "S2", memberId: capOther.id },
    ]);
    const baseEvent = {
      format: "Mixed Doubles" as const,
      startsAt: new Date("2027-03-10T18:00:00Z"),
      endsAt: new Date("2027-03-10T20:00:00Z"),
      capacity: 10,
      adhocFee: 100,
      rsvpCloseAt: new Date("2027-03-09T18:00:00Z"),
      allocationMode: "tiered" as const,
    };
    await t.db.insert(event).values([
      {
        ...baseEvent,
        id: "E1",
        seriesId: "S1",
        kind: "series",
        createdBy: admin.id,
        title: "E1",
        shareSlug: "e1-slug",
        audienceKind: "all",
      },
      {
        ...baseEvent,
        id: "E2",
        seriesId: "S1",
        kind: "series",
        createdBy: admin.id,
        title: "E2",
        shareSlug: "e2-slug",
        audienceKind: "members",
      },
      {
        ...baseEvent,
        id: "E3",
        seriesId: null,
        kind: "member_oneoff",
        createdBy: plain.id,
        title: "E3",
        shareSlug: "e3-slug",
        audienceKind: "all",
        allocationMode: "instant",
      },
    ]);
    // E2 audience "members": eligible list deliberately holds only the victim.
    await t.db.insert(eventEligibleMember).values({ eventId: "E2", memberId: victim.id });
    await t.db.insert(poll).values({ id: "POLL", question: "Q?", createdBy: admin.id });
    await t.db.insert(pollOption).values([
      { id: "po1", pollId: "POLL", label: "A" },
      { id: "po2", pollId: "POLL", label: "B" },
    ]);

    const ids: Ids = {
      E1: "E1",
      E2: "E2",
      E3: "E3",
      S1: "S1",
      S2: "S2",
      POLL: "POLL",
      victim: victim.id,
      slug: "e1-slug",
    };

    // ---- execute the matrix ----
    const actual = new Map<string, Record<Persona, string>>();
    const mismatches: string[] = [];
    for (const route of ROUTES) {
      const cells = {} as Record<Persona, string>;
      for (let i = 0; i < PERSONAS.length; i++) {
        const persona = PERSONAS[i] as Persona;
        const res = await call(
          clerkOf[persona],
          route.method,
          route.path(selfOf[persona], ids),
          route.body?.(persona),
          route.headers,
        );
        cells[persona] = `${String(res.status)}${res.errorCode ? `:${res.errorCode}` : ""}`;
        expect(res.status, `${route.name} as ${persona} must not 5xx`).toBeLessThan(500);
        const want = route.expect[i] ?? null;
        if (want === null) continue;
        const allowed = Array.isArray(want) ? want : [want];
        if (!allowed.includes(res.status)) {
          mismatches.push(
            `${route.name} as ${persona}: expected ${allowed.join("|")}, got ${cells[persona]}`,
          );
        }
      }
      actual.set(route.name, cells);
    }

    // ---- extra probes ----
    const extras: string[] = [];
    // The erased member's ORIGINAL clerk id must resolve no actor.
    const stale = await call(`clerk_${erasedRow.id}`, "GET", "/api/v1/me", undefined);
    extras.push(`erased member's ORIGINAL clerk id -> GET /me ${String(stale.status)}`);
    if (stale.status !== 401)
      mismatches.push(
        `original clerk id of erased member: expected 401, got ${String(stale.status)}`,
      );

    const meErased = await call(erasedClerk, "GET", "/api/v1/me", undefined);
    extras.push(
      `erased pseudonym GET /me -> ${String(meErased.status)} ${JSON.stringify(meErased.json)}`,
    );

    // originGuard: foreign Origin on a state-changing admin call.
    const evil = await call(
      admin.clerkUserId,
      "POST",
      "/api/v1/admin/broadcasts",
      {},
      {
        Origin: "https://evil.example",
      },
    );
    extras.push(`admin POST with foreign Origin -> ${String(evil.status)} ${evil.errorCode}`);
    if (evil.status !== 403)
      mismatches.push(`originGuard: expected 403 bad_origin, got ${String(evil.status)}`);

    // Ledger scoping: admin also refused for another member's ledger (derived 403 above).
    // Captain-edit allowlist: captain_own PATCH series with a non-editable field.
    const capField = await call(capOwn.clerkUserId, "PATCH", "/api/v1/series/S1", { capacity: 99 });
    extras.push(
      `captain_own PATCH series/S1 {capacity} -> ${String(capField.status)} ${capField.errorCode}`,
    );
    const capOtherPatch = await call(capOther.clerkUserId, "PATCH", "/api/v1/series/S1", {
      location: "x",
    });
    extras.push(
      `captain_other PATCH series/S1 {location} -> ${String(capOtherPatch.status)} ${capOtherPatch.errorCode}`,
    );
    if (capOtherPatch.status !== 403)
      mismatches.push(
        `captain_other PATCH series/S1: expected 403, got ${String(capOtherPatch.status)}`,
      );

    // Pending member: join-request state is visible only to self.
    const mine = await call(pending.clerkUserId, "GET", "/api/v1/join-requests/mine", undefined);
    extras.push(`pending GET join-requests/mine -> ${String(mine.status)}`);

    // ---- print ----
    const lines: string[] = ["", "=== AUTHZ MATRIX (route | " + PERSONAS.join(" | ") + ") ==="];
    for (const route of ROUTES) {
      const cells = actual.get(route.name);
      if (!cells) continue;
      lines.push(`${route.name} | ${PERSONAS.map((p) => cells[p]).join(" | ")}`);
    }
    lines.push(
      "",
      "=== EXTRAS ===",
      ...extras,
      "",
      `=== MISMATCHES (${String(mismatches.length)}) ===`,
      ...mismatches,
    );
    console.log(lines.join("\n"));

    expect(mismatches).toEqual([]);
  });
});
