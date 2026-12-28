import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { member } from "../../../db/schema";

import { configureRequestDeps } from "../core/context";
import { FixedClock } from "../core/clock";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import type { AppEnv } from "../types";
import membersRoutes from "./routes";

const testEnv = { ENV: "test" } as unknown as Cloudflare.Env;

describe("GET /members directory contract (S14.3)", () => {
  let t: TestDatabase;

  const app = () => new Hono<AppEnv>().route("/", membersRoutes);

  beforeEach(async () => {
    t = await createTestDatabase();
    configureRequestDeps({
      db: () => Promise.resolve(t.db),
      clock: new FixedClock("2027-04-01T12:00:00Z"),
    });
  });

  afterEach(async () => {
    configureRequestDeps({});
    await t.close();
  });

  it("returns only active members with { id, displayName, rosterName } and no status field", async () => {
    const activeA = await makeMember(t.db, {
      displayName: "Ada Lovelace",
      status: "active",
    });
    await t.db.update(member).set({ rosterName: "Ada" }).where(eq(member.id, activeA.id));
    const activeB = await makeMember(t.db, {
      displayName: "Grace Hopper",
      status: "active",
    });
    await makeMember(t.db, { displayName: "Pending Pat", status: "pending" });
    await makeMember(t.db, { displayName: "Inactive Ian", status: "inactive" });

    const res = await app().request(
      "/members",
      { headers: { [TEST_IDENTITY_HEADER]: activeA.clerkUserId } },
      testEnv,
    );
    expect(res.status).toBe(200);
    const body = await res.json<{ members: Array<Record<string, unknown>> }>();
    expect(body.members).toEqual([
      { id: activeA.id, displayName: "Ada Lovelace", rosterName: "Ada" },
      { id: activeB.id, displayName: "Grace Hopper", rosterName: null },
    ]);
    for (const row of body.members) {
      expect(Object.keys(row).sort()).toEqual(["displayName", "id", "rosterName"]);
      expect("status" in row).toBe(false);
    }
  });
});
