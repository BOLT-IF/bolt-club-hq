import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clubSettings, rsvp, series, term } from "../../../db/schema";
import { FixedClock } from "../core/clock";
import { configureEventsDeps } from "../events/deps";
import { createEvent } from "../events/model";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember } from "../test-support/factories";
import { FakePublishOg } from "../test-support/fakes";

const NOW = "2027-03-01T10:00:00Z";

describe("rsvp unique (event_id, member_id) index (F-I1-007)", () => {
  let t: TestDatabase;
  let clock: FixedClock;

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(new Date(NOW));
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT" })
      .onConflictDoNothing();
    await t.db
      .insert(term)
      .values({
        id: "term_1",
        name: "Spring 2027",
        startsOn: "2027-01-01",
        endsOn: "2027-06-30",
        status: "active",
      })
      .onConflictDoNothing();
    await t.db
      .insert(series)
      .values({
        id: "ser_1",
        termId: "term_1",
        name: "Thursday Mixed",
        format: "Mixed Doubles",
        weekday: 4,
        startTime: "19:00",
        durationMin: 90,
        location: "Hall X",
        capacity: 16,
        passPrice: 1000,
        adhocFee: 120,
        maxGuestsDefault: 2,
        rsvpCloseOffsetMin: 1440,
        shareSlug: "ser-1",
        passCap: 12,
      })
      .onConflictDoNothing();
    configureEventsDeps({ publishOg: () => new FakePublishOg() });
  });

  afterEach(async () => {
    configureEventsDeps({});
    await t.close();
  });

  it("the database rejects a second rsvp row for the same member and event", async () => {
    const admin = await makeMember(t.db, { role: "admin" });
    const m = await makeMember(t.db);
    const e = await createEvent(
      { db: t.db, clock, publishOg: new FakePublishOg() },
      {
        seriesId: "ser_1",
        kind: "series",
        createdBy: admin.id,
        title: "Thursday Mixed",
        format: "Mixed Doubles",
        startsAt: new Date("2027-03-04T18:00:00Z"),
        endsAt: new Date("2027-03-04T20:00:00Z"),
        location: "Hall X",
        capacity: 2,
        adhocFee: 120,
        maxGuestsPerMember: 2,
        rsvpCloseAt: new Date("2027-03-03T18:00:00Z"),
        allocationMode: "tiered",
      },
    );

    const row = {
      id: "rsv_unique_1",
      eventId: e.id,
      memberId: m.id,
      status: "requested" as const,
      tier: 2,
      requestedAt: clock.now(),
    };
    await t.db.insert(rsvp).values(row);

    // The event-row FOR UPDATE lock already prevents duplicates through every
    // API path; this index is the belt-and-braces guarantee (F-I1-007). A raw
    // second row for the same (event, member) must be rejected by the database.
    await expect(
      t.db
        .insert(rsvp)
        .values({ ...row, id: "rsv_unique_2", status: "declined" as const }),
    ).rejects.toThrow();
  });
});
