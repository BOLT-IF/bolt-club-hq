import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { member } from "../../../db/schema";
import {
  createTestDatabase,
  type TestDatabase,
  waitForBlockedTransaction,
} from "../test-support/database";
import { makeMember } from "../test-support/factories";

describe("real transactions", () => {
  let t: TestDatabase;

  beforeEach(async () => {
    t = await createTestDatabase();
  });

  afterEach(async () => {
    await t.close();
  });

  it("a transaction holding FOR UPDATE blocks a second FOR UPDATE on the same row", async () => {
    const target = await makeMember(t.db);

    let second!: Promise<void>;
    await t.db.transaction(async (tx) => {
      await tx.select().from(member).where(eq(member.id, target.id)).for("update");
      second = t.db.transaction(async (other) => {
        await other.select().from(member).where(eq(member.id, target.id)).for("update");
      });
      await waitForBlockedTransaction(tx);
    });
    await second;
  });

  it("rolls back every write when a transaction throws", async () => {
    const countBefore = await t.countMembers();
    await expect(
      t.db.transaction(async (tx) => {
        await makeMember(tx);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await t.countMembers()).toBe(countBefore);
  });
});
