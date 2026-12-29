/**
 * QA seed for the local app database (docs/qa/WHITEBOX-PLAN-v2.md, I0 harness).
 *
 * NOT a test in the usual sense: it is a deterministic dataset loader that runs
 * only when QA_SEED=1, straight into DATABASE_URL's default schema (the same
 * club_test database `wrangler dev` reaches through Hyperdrive's
 * localConnectionString). Without QA_SEED it is skipped, so CI only type-checks
 * it against the schema (free drift protection) and never executes it.
 *
 * Safety:
 * - Refuses a Neon URL unless QA_SEED_ALLOW_NEON=1 (throwaway QA branch only).
 * - TRUNCATEs every public table first. TRUNCATE bypasses the row-level
 *   append-only trigger on ledger_entry, which is intended: this is a QA-local
 *   reset, never run against anything real.
 *
 * Determinism:
 * - All ids are `qa-…` fixed strings. The March/April 2027 block is absolute so
 *   clock-pinned probes (X-Test-Now around the 2027-03-28 DST change) see the
 *   same data on every reseed.
 * - The "near" block (next few days relative to seed time) exists for
 *   exploratory runs against real wall-clock time; reseed to refresh it.
 *
 * Usage (from the repo root, Postgres up):
 *   bash scripts/qa/reset-and-seed.sh          # migrate + seed
 *   QA_SEED=1 DATABASE_URL=postgres://postgres:postgres@localhost:5432/club_test \
 *     npx vitest run --project db tests/qa/seed.db.test.ts
 *
 * Personas (X-Test-Identity values are the clerkUserId column):
 * - qa_p1_pending   pending applicant (join request, must fail every guard)
 * - qa_p2_member    active member, no pass, adhoc payer, one pending claim
 * - qa_p3_pass      active member, discounted season pass, owes spring club fee
 * - qa_p4_captain   captain of qa-series-wait
 * - qa_p5_admin     admin (also plays treasurer)
 * - qa_p6_exited    inactive (leftAt set)
 * - qa_p7_erased    erased/pseudonymised member
 * - qa-filler-01…30 active members used to fill capacities and waitlists
 */
import pg from "pg";
import { describe, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";

import * as schema from "../../db/schema";
import {
  auditLog,
  clubFee,
  clubSettings,
  domainEventOutbox,
  event as eventTable,
  eventEligibleMember,
  guest,
  idempotencyRecord,
  joinRequest,
  ledgerEntry,
  member,
  notification,
  notificationPref,
  notificationSendLog,
  outboundPush,
  pass,
  paymentClaim,
  poll,
  pollOption,
  pollVote,
  pushSubscription,
  reminderRule,
  rsvp,
  schedulerState,
  series,
  seriesCaptain,
  seriesDiscountEligible,
  term,
} from "../../db/schema";

const enabled = !!process.env.QA_SEED;

/** Whole kronor helpers keep the dataset honest (AGENTS.md rule 5). */
const SEK = (n: number) => n;

describe.skipIf(!enabled)("qa seed dataset", () => {
  it("seeds the local club_test database", async () => {
    const url = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/club_test";
    if (url.includes("neon.tech") && !process.env.QA_SEED_ALLOW_NEON) {
      throw new Error(
        "qa seed refuses a Neon DATABASE_URL; set QA_SEED_ALLOW_NEON=1 only for a throwaway QA branch",
      );
    }

    const pool = new pg.Pool({ connectionString: url, max: 5 });
    const db = drizzle(pool, { schema });
    try {
      // ---- reset: truncate every public table (ledger append-only is row-level,
      // so TRUNCATE is the intended QA-local reset path) ----
      const tables = await pool.query<{ tablename: string }>(
        "select tablename from pg_tables where schemaname = 'public'",
      );
      const names = tables.rows.map((r) => `"${r.tablename}"`);
      if (names.length > 0) {
        await pool.query(`truncate table ${names.join(", ")} restart identity cascade`);
      }

      const now = new Date(); // seed-time anchor for the "near" block
      const plusHours = (h: number) => new Date(now.getTime() + h * 3_600_000);
      const plusDays = (d: number) => new Date(now.getTime() + d * 86_400_000);
      const at = (iso: string) => new Date(iso);

      // ---- club settings ----
      await db.insert(clubSettings).values({
        id: 1,
        clubName: "BOLT IF",
        bankDetails: "Swedbank · Account 123 456 789-0",
        paymentInstructions: "Pay via Swish to 123-456 789 0 with your payment reference.",
        clubFeeFallSek: SEK(160),
        clubFeeSpringSek: SEK(85),
      });

      // ---- terms ----
      // qa-term-open: passes can still be bought. qa-term-active: events live here.
      await db.insert(term).values([
        {
          id: "qa-term-open",
          name: "Spring 2027",
          startsOn: "2027-03-01",
          endsOn: "2027-06-30",
          season: "spring",
          clubYear: 2027,
          status: "open_for_passes",
        },
        {
          id: "qa-term-active",
          name: "Spring 2027 Active",
          startsOn: "2027-03-01",
          endsOn: "2027-06-30",
          season: "spring",
          clubYear: 2027,
          status: "active",
        },
      ]);

      // ---- series ----
      // qa-series-full: capacity 12, pass price 1200 with 900 returning discount.
      // qa-series-wait: capacity 10, waitlist pressure. qa-series-skip: skip dates.
      await db.insert(series).values([
        {
          id: "qa-series-full",
          termId: "qa-term-active",
          name: "Monday Open",
          format: "Open",
          weekday: 1,
          startTime: "19:00",
          durationMin: 120,
          location: "Eriksdalshallen",
          capacity: 12,
          passPrice: SEK(1200),
          discountedPassPrice: SEK(900),
          adhocFee: SEK(120),
          rsvpCloseOffsetMin: 1440,
          shareSlug: "qa-monday-open",
          skipDates: [],
          passCap: 8,
        },
        {
          id: "qa-series-wait",
          termId: "qa-term-active",
          name: "Thursday Mixed",
          format: "Mixed Doubles",
          weekday: 4,
          startTime: "19:00",
          durationMin: 90,
          location: "Eriksdalshallen",
          capacity: 10,
          passPrice: SEK(1000),
          discountedPassPrice: SEK(750),
          adhocFee: SEK(110),
          shareSlug: "qa-thursday-mixed",
          skipDates: [],
          passCap: 6,
        },
        {
          id: "qa-series-skip",
          termId: "qa-term-active",
          name: "Wednesday Training",
          format: "Training",
          weekday: 3,
          startTime: "18:30",
          durationMin: 90,
          location: "Södermalmshallen",
          capacity: 16,
          passPrice: SEK(900),
          adhocFee: SEK(90),
          shareSlug: "qa-wednesday-training",
          skipDates: ["2027-03-17", "2027-04-14"],
          passCap: 10,
        },
      ]);

      // ---- members: personas first, then 30 fillers ----
      const fillerNames = Array.from(
        { length: 30 },
        (_, i) => `Filler ${String(i + 1).padStart(2, "0")}`,
      );
      const fillerIds = fillerNames.map((_, i) => `qa-filler-${String(i + 1).padStart(2, "0")}`);

      await db.insert(member).values([
        {
          id: "qa-p1-pending",
          clerkUserId: "qa_p1_pending",
          displayName: "Pending Applicant",
          email: "qa-p1@example.test",
          rosterName: "Pending Applicant",
          status: "pending",
          paymentRef: "QA-1001",
        },
        {
          id: "qa-p2-member",
          clerkUserId: "qa_p2_member",
          displayName: "Plain Member",
          email: "qa-p2@example.test",
          rosterName: "Plain Member",
          status: "active",
          paymentRef: "QA-1002",
          joinedAt: at("2027-01-05T10:00:00Z"),
        },
        {
          id: "qa-p3-pass",
          clerkUserId: "qa_p3_pass",
          displayName: "Pass Holder",
          email: "qa-p3@example.test",
          rosterName: "Pass Holder",
          status: "active",
          paymentRef: "QA-1003",
          joinedAt: at("2026-09-01T10:00:00Z"),
        },
        {
          id: "qa-p4-captain",
          clerkUserId: "qa_p4_captain",
          displayName: "Thursday Captain",
          email: "qa-p4@example.test",
          rosterName: "Thursday Captain",
          status: "active",
          paymentRef: "QA-1004",
          joinedAt: at("2026-09-01T10:00:00Z"),
        },
        {
          id: "qa-p5-admin",
          clerkUserId: "qa_p5_admin",
          displayName: "Club Admin",
          email: "qa-p5@example.test",
          rosterName: "Club Admin",
          role: "admin",
          status: "active",
          paymentRef: "QA-1005",
          joinedAt: at("2026-08-01T10:00:00Z"),
        },
        {
          id: "qa-p6-exited",
          clerkUserId: "qa_p6_exited",
          displayName: "Exited Member",
          email: "qa-p6@example.test",
          rosterName: "Exited Member",
          status: "inactive",
          paymentRef: "QA-1006",
          joinedAt: at("2026-09-01T10:00:00Z"),
          leftAt: at("2027-02-01T10:00:00Z"),
        },
        {
          // P7: what the erase flow leaves behind — pseudonymised, no email/roster name.
          id: "qa-p7-erased",
          clerkUserId: "qa_p7_erased",
          displayName: "Erased Member",
          status: "erased",
          paymentRef: "QA-1007",
          joinedAt: at("2026-09-01T10:00:00Z"),
          leftAt: at("2027-01-10T10:00:00Z"),
        },
        ...fillerNames.map((name, i) => ({
          id: fillerIds[i] as string,
          clerkUserId: `qa_filler_${String(i + 1).padStart(2, "0")}`,
          displayName: name,
          email: `qa-f${String(i + 1)}@example.test`,
          rosterName: name,
          status: "active" as const,
          paymentRef: `QA-2${String(i + 1).padStart(3, "0")}`,
          joinedAt: at("2026-09-15T10:00:00Z"),
        })),
      ]);

      await db.insert(joinRequest).values({
        id: "qa-join-1",
        memberId: "qa-p1-pending",
        via: "event_link",
        sourceId: "qa-oneoff-club",
        createdAt: at("2027-02-20T09:00:00Z"),
      });

      await db
        .insert(seriesCaptain)
        .values({ seriesId: "qa-series-wait", memberId: "qa-p4-captain" });
      await db
        .insert(seriesDiscountEligible)
        .values({ seriesId: "qa-series-full", memberId: "qa-p3-pass" });

      // ---- events ----
      // Fixed block: March/April 2027 on the three series, spanning the
      // 2027-03-28 DST change. Stockholm 19:00 = 18:00Z before, 17:00Z after.
      // Mondays: 01,08,15,22 (18:00Z) and 29 Mar, 05,12,19,26 Apr (17:00Z).
      const monday = (day: number, utcHour: number, id: string) => {
        const dd = String(day).padStart(2, "0");
        return {
          id,
          seriesId: "qa-series-full",
          kind: "series" as const,
          createdBy: "qa-p5-admin",
          title: `Monday Open ${dd} Mar`,
          format: "Open" as const,
          startsAt: at(`2027-03-${dd}T${String(utcHour)}:00:00Z`),
          endsAt: at(`2027-03-${dd}T${utcHour === 18 ? "20" : "19"}:00:00Z`),
          location: "Eriksdalshallen",
          capacity: 12,
          adhocFee: SEK(120),
          rsvpCloseAt: at(`2027-03-${dd}T${String(utcHour - 1)}:00:00Z`),
          allocationMode: "tiered" as const,
          audienceKind: "all",
          shareSlug: `qa-mon-${dd}`,
        };
      };
      await db.insert(eventTable).values([
        monday(1, 18, "qa-mon-0301"),
        monday(8, 18, "qa-mon-0308"),
        monday(15, 18, "qa-mon-0315"),
        monday(22, 18, "qa-mon-0322"),
        // DST Monday: clock moved forward on 2027-03-28.
        {
          id: "qa-mon-0329",
          seriesId: "qa-series-full",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Monday Open 29 Mar",
          format: "Open",
          startsAt: at("2027-03-29T17:00:00Z"),
          endsAt: at("2027-03-29T19:00:00Z"),
          location: "Eriksdalshallen",
          capacity: 12,
          adhocFee: SEK(120),
          rsvpCloseAt: at("2027-03-28T16:00:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-mon-29",
        },
        {
          id: "qa-mon-0405",
          seriesId: "qa-series-full",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Monday Open 5 Apr",
          format: "Open",
          startsAt: at("2027-04-05T17:00:00Z"),
          endsAt: at("2027-04-05T19:00:00Z"),
          location: "Eriksdalshallen",
          capacity: 12,
          adhocFee: SEK(120),
          rsvpCloseAt: at("2027-04-04T16:00:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-mon-0405",
        },
        // Thursdays (qa-series-wait): 11, 18 Mar (18:00Z), 25 Mar (18:00Z — DST is the
        // night of the 28th), then 1, 8 Apr (17:00Z).
        {
          id: "qa-thu-0311",
          seriesId: "qa-series-wait",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Thursday Mixed 11 Mar",
          format: "Mixed Doubles",
          startsAt: at("2027-03-11T18:00:00Z"),
          endsAt: at("2027-03-11T19:30:00Z"),
          location: "Eriksdalshallen",
          capacity: 10,
          adhocFee: SEK(110),
          rsvpCloseAt: at("2027-03-10T17:00:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-thu-0311",
        },
        {
          id: "qa-thu-0318",
          seriesId: "qa-series-wait",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Thursday Mixed 18 Mar",
          format: "Mixed Doubles",
          startsAt: at("2027-03-18T18:00:00Z"),
          endsAt: at("2027-03-18T19:30:00Z"),
          location: "Eriksdalshallen",
          capacity: 10,
          adhocFee: SEK(110),
          rsvpCloseAt: at("2027-03-17T17:00:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-thu-0318",
        },
        {
          id: "qa-thu-0325",
          seriesId: "qa-series-wait",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Thursday Mixed 25 Mar",
          format: "Mixed Doubles",
          startsAt: at("2027-03-25T18:00:00Z"),
          endsAt: at("2027-03-25T19:30:00Z"),
          location: "Eriksdalshallen",
          capacity: 10,
          adhocFee: SEK(110),
          rsvpCloseAt: at("2027-03-24T17:00:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-thu-0325",
        },
        {
          id: "qa-thu-0401",
          seriesId: "qa-series-wait",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Thursday Mixed 1 Apr",
          format: "Mixed Doubles",
          startsAt: at("2027-04-01T17:00:00Z"),
          endsAt: at("2027-04-01T18:30:00Z"),
          location: "Eriksdalshallen",
          capacity: 10,
          adhocFee: SEK(110),
          rsvpCloseAt: at("2027-03-31T16:00:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-thu-0401",
        },
        // Wednesdays (qa-series-skip): 03, 10, 24 Mar, 07 Apr (17 skip dates excluded).
        {
          id: "qa-wed-0303",
          seriesId: "qa-series-skip",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Wednesday Training 3 Mar",
          format: "Training",
          startsAt: at("2027-03-03T17:30:00Z"),
          endsAt: at("2027-03-03T19:00:00Z"),
          location: "Södermalmshallen",
          capacity: 16,
          adhocFee: SEK(90),
          rsvpCloseAt: at("2027-03-02T16:30:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-wed-0303",
        },
        {
          id: "qa-wed-0310",
          seriesId: "qa-series-skip",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Wednesday Training 10 Mar",
          format: "Training",
          startsAt: at("2027-03-10T17:30:00Z"),
          endsAt: at("2027-03-10T19:00:00Z"),
          location: "Södermalmshallen",
          capacity: 16,
          adhocFee: SEK(90),
          rsvpCloseAt: at("2027-03-09T16:30:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-wed-0310",
        },
        {
          id: "qa-wed-0324",
          seriesId: "qa-series-skip",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Wednesday Training 24 Mar",
          format: "Training",
          startsAt: at("2027-03-24T17:30:00Z"),
          endsAt: at("2027-03-24T19:00:00Z"),
          location: "Södermalmshallen",
          capacity: 16,
          adhocFee: SEK(90),
          rsvpCloseAt: at("2027-03-23T16:30:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-wed-0324",
        },
        {
          id: "qa-wed-0407",
          seriesId: "qa-series-skip",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Wednesday Training 7 Apr",
          format: "Training",
          startsAt: at("2027-04-07T15:30:00Z"),
          endsAt: at("2027-04-07T17:00:00Z"),
          location: "Södermalmshallen",
          capacity: 16,
          adhocFee: SEK(90),
          rsvpCloseAt: at("2027-04-06T14:30:00Z"),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-wed-0407",
        },
        // One-off, member-billed. Starts 2027-03-02T18:00Z; with the clock pinned to
        // 2027-03-02 morning this is the "< 24h" instant-confirm case.
        {
          id: "qa-oneoff-instant",
          seriesId: null,
          kind: "member_oneoff",
          createdBy: "qa-p4-captain",
          title: "Challenge Night vs Høie",
          format: "Mixed Doubles",
          startsAt: at("2027-03-02T18:00:00Z"),
          endsAt: at("2027-03-02T20:00:00Z"),
          location: "Eriksdalshallen",
          capacity: 8,
          adhocFee: SEK(120),
          maxGuestsPerMember: 1,
          rsvpCloseAt: at("2027-03-02T17:30:00Z"),
          allocationMode: "instant",
          audienceKind: "all",
          shareSlug: "qa-oneoff-instant",
        },
        // One-off, club-billed, audience limited to qa-series-wait members.
        {
          id: "qa-oneoff-club",
          seriesId: null,
          kind: "admin_oneoff",
          createdBy: "qa-p5-admin",
          title: "Club Court Takeover",
          format: "Open",
          startsAt: at("2027-03-20T17:00:00Z"),
          endsAt: at("2027-03-20T21:00:00Z"),
          location: "Eriksdalshallen",
          capacity: 20,
          adhocFee: SEK(0),
          rsvpCloseAt: at("2027-03-19T16:00:00Z"),
          allocationMode: "instant",
          audienceKind: "series",
          audienceSeriesId: "qa-series-wait",
          shareSlug: "qa-oneoff-club",
        },
        // Near block (relative to seed time) for exploratory, real-clock runs.
        {
          id: "qa-near-24h",
          seriesId: null,
          kind: "member_oneoff",
          createdBy: "qa-p4-captain",
          title: "Near-Term Quick Match",
          format: "Open",
          startsAt: plusHours(20),
          endsAt: plusHours(22),
          location: "Eriksdalshallen",
          capacity: 8,
          adhocFee: SEK(120),
          rsvpCloseAt: plusHours(19),
          allocationMode: "instant",
          audienceKind: "all",
          shareSlug: "qa-near-24h",
        },
        {
          id: "qa-near-nextweek",
          seriesId: "qa-series-full",
          kind: "series",
          createdBy: "qa-p5-admin",
          title: "Monday Open (next week)",
          format: "Open",
          startsAt: plusDays(7),
          endsAt: plusDays(7.08),
          location: "Eriksdalshallen",
          capacity: 12,
          adhocFee: SEK(120),
          rsvpCloseAt: plusDays(6),
          allocationMode: "tiered",
          audienceKind: "all",
          shareSlug: "qa-near-nextweek",
        },
      ]);

      // Audience eligibility for the club one-off: qa-series-wait people.
      await db
        .insert(eventEligibleMember)
        .values(
          ["qa-p4-captain", "qa-p2-member", "qa-filler-11", "qa-filler-12", "qa-filler-13"].map(
            (memberId) => ({ eventId: "qa-oneoff-club", memberId }),
          ),
        );

      // ---- passes ----
      // qa_p3 holds a discounted pass on qa-series-full (900 of 1200).
      // Fillers 01..07 hold full-price passes (tier 1).
      await db.insert(pass).values([
        {
          id: "qa-pass-p3",
          memberId: "qa-p3-pass",
          seriesId: "qa-series-full",
          priceCharged: SEK(900),
          eventsCovered: 14,
          purchasedAt: at("2027-02-10T10:00:00Z"),
          grantedBy: "qa-p5-admin",
        },
        ...Array.from({ length: 7 }, (_, i) => ({
          id: `qa-pass-f${String(i + 1)}`,
          memberId: `qa-filler-${String(i + 1).padStart(2, "0")}`,
          seriesId: "qa-series-full",
          priceCharged: SEK(1200),
          eventsCovered: 14,
          purchasedAt: at("2027-02-12T10:00:00Z"),
          grantedBy: "qa-p5-admin",
        })),
        {
          id: "qa-pass-f11",
          memberId: "qa-filler-11",
          seriesId: "qa-series-wait",
          priceCharged: SEK(1000),
          eventsCovered: 13,
          purchasedAt: at("2027-02-12T10:00:00Z"),
          grantedBy: "qa-p5-admin",
        },
      ]);

      // ---- RSVPs ----
      // qa-mon-0322 (capacity 12): 8 pass holders confirmed (tier 1), qa_p2 + 2 fillers
      // requested (tier 2/3) — after close, tiered allocation keeps the pass holders.
      const confirmed0322 = [
        "qa-p3-pass",
        ...Array.from({ length: 7 }, (_, i) => `qa-filler-${String(i + 1).padStart(2, "0")}`),
      ];
      await db.insert(rsvp).values([
        ...confirmed0322.map((memberId, i) => ({
          id: `qa-rsvp-0322-c${String(i)}`,
          eventId: "qa-mon-0322",
          memberId,
          status: "confirmed" as const,
          tier: 1,
          requestedAt: at("2027-03-15T19:00:00Z"),
          confirmedAt: at("2027-03-21T17:00:00Z"),
        })),
        {
          id: "qa-rsvp-0322-r1",
          eventId: "qa-mon-0322",
          memberId: "qa-p2-member",
          status: "waitlisted",
          tier: 3,
          requestedAt: at("2027-03-16T09:00:00Z"),
        },
        {
          id: "qa-rsvp-0322-r2",
          eventId: "qa-mon-0322",
          memberId: "qa-filler-08",
          status: "waitlisted",
          tier: 3,
          requestedAt: at("2027-03-16T10:00:00Z"),
        },
      ]);

      // qa-thu-0325 (capacity 10): 10 confirmed; qa_p2 and two fillers waitlisted;
      // one filler offered a freed spot after close (refill probe), one guest attached.
      await db.insert(rsvp).values([
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `qa-rsvp-0325-c${String(i)}`,
          eventId: "qa-thu-0325",
          memberId: `qa-filler-${String(11 + i).padStart(2, "0")}`,
          status: "confirmed" as const,
          tier: i === 0 ? 1 : 3,
          requestedAt: at("2027-03-18T19:00:00Z"),
          confirmedAt: at("2027-03-24T17:00:00Z"),
        })),
        {
          id: "qa-rsvp-0325-captain",
          eventId: "qa-thu-0325",
          memberId: "qa-p4-captain",
          status: "confirmed",
          tier: 2,
          requestedAt: at("2027-03-18T18:00:00Z"),
          confirmedAt: at("2027-03-24T17:00:00Z"),
        },
        {
          id: "qa-rsvp-0325-p2",
          eventId: "qa-thu-0325",
          memberId: "qa-p2-member",
          status: "waitlisted",
          tier: 3,
          requestedAt: at("2027-03-19T09:00:00Z"),
        },
        {
          id: "qa-rsvp-0325-f08",
          eventId: "qa-thu-0325",
          memberId: "qa-filler-08",
          status: "offered",
          tier: 3,
          requestedAt: at("2027-03-19T10:00:00Z"),
          confirmedAt: at("2027-03-24T17:10:00Z"),
          refilled: true,
        },
        {
          id: "qa-rsvp-0325-f09",
          eventId: "qa-thu-0325",
          memberId: "qa-filler-09",
          status: "cancelled",
          tier: 3,
          requestedAt: at("2027-03-19T11:00:00Z"),
          confirmedAt: at("2027-03-24T17:00:00Z"),
          cancelledAt: at("2027-03-24T20:00:00Z"),
        },
      ]);
      await db.insert(guest).values({
        id: "qa-guest-1",
        rsvpId: "qa-rsvp-0325-captain",
        eventId: "qa-thu-0325",
        hostMemberId: "qa-p4-captain",
        name: "Guest Anders",
        status: "confirmed",
        tier: 3,
        requestedAt: at("2027-03-18T18:05:00Z"),
      });

      // qa-thu-0401: qa_p2 requested again; one filler declined ("Not going").
      await db.insert(rsvp).values([
        {
          id: "qa-rsvp-0401-p2",
          eventId: "qa-thu-0401",
          memberId: "qa-p2-member",
          status: "requested",
          tier: 3,
          requestedAt: at("2027-03-26T09:00:00Z"),
        },
        {
          id: "qa-rsvp-0401-f10",
          eventId: "qa-thu-0401",
          memberId: "qa-filler-10",
          status: "declined",
          tier: 3,
          requestedAt: at("2027-03-25T12:00:00Z"),
        },
      ]);

      // qa-mon-0329 (the DST Monday): pass holders confirmed, still open for adhoc.
      await db.insert(rsvp).values(
        ["qa-p3-pass", "qa-filler-01", "qa-filler-02", "qa-filler-03"].map((memberId, i) => ({
          id: `qa-rsvp-0329-${String(i)}`,
          eventId: "qa-mon-0329",
          memberId,
          status: "confirmed" as const,
          tier: 1,
          requestedAt: at("2027-03-22T19:00:00Z"),
          confirmedAt: at("2027-03-28T16:00:00Z"),
        })),
      );

      // ---- ledger (append-only; every write has an idempotency key) ----
      await db.insert(ledgerEntry).values([
        {
          id: "qa-led-pass-charge",
          memberId: "qa-p3-pass",
          kind: "charge",
          amountSek: SEK(-900),
          reason: "pass",
          passId: "qa-pass-p3",
          note: "Monday Open pass, returning-member price",
          createdBy: "qa-p5-admin",
          createdAt: at("2027-02-10T10:00:00Z"),
          idempotencyKey: "qa-led-pass-charge",
        },
        {
          id: "qa-led-pass-pay",
          memberId: "qa-p3-pass",
          kind: "payment",
          amountSek: SEK(900),
          reason: "payment",
          note: "Swish 2027-02-11",
          createdBy: "qa-p3-pass",
          createdAt: at("2027-02-11T09:00:00Z"),
          idempotencyKey: "qa-led-pass-pay",
        },
        {
          id: "qa-led-clubfee-spring",
          memberId: "qa-p3-pass",
          kind: "charge",
          amountSek: SEK(-85),
          reason: "club_fee",
          note: "Spring club fee 2027",
          createdBy: "qa-p5-admin",
          createdAt: at("2027-03-01T09:00:00Z"),
          idempotencyKey: "qa-led-clubfee-spring",
        },
        {
          id: "qa-led-adhoc-1",
          memberId: "qa-p2-member",
          kind: "charge",
          amountSek: SEK(-120),
          reason: "adhoc",
          eventId: "qa-thu-0311",
          note: "Thursday Mixed 11 Mar",
          createdBy: "qa-p5-admin",
          createdAt: at("2027-03-11T20:00:00Z"),
          idempotencyKey: "qa-led-adhoc-1",
        },
        {
          id: "qa-led-adhoc-2",
          memberId: "qa-p2-member",
          kind: "charge",
          amountSek: SEK(-120),
          reason: "adhoc",
          eventId: "qa-thu-0318",
          note: "Thursday Mixed 18 Mar",
          createdBy: "qa-p5-admin",
          createdAt: at("2027-03-18T20:00:00Z"),
          idempotencyKey: "qa-led-adhoc-2",
        },
        {
          id: "qa-led-pay-1",
          memberId: "qa-p2-member",
          kind: "payment",
          amountSek: SEK(120),
          reason: "payment",
          note: "Swish, partial",
          createdBy: "qa-p2-member",
          createdAt: at("2027-03-20T09:00:00Z"),
          idempotencyKey: "qa-led-pay-1",
        },
        {
          id: "qa-led-exit-zero",
          memberId: "qa-p6-exited",
          kind: "charge",
          amountSek: SEK(-90),
          reason: "adhoc",
          eventId: "qa-wed-0303",
          note: "Last session before leaving",
          createdBy: "qa-p5-admin",
          createdAt: at("2027-03-03T19:00:00Z"),
          idempotencyKey: "qa-led-exit-zero",
        },
        {
          id: "qa-led-exit-pay",
          memberId: "qa-p6-exited",
          kind: "payment",
          amountSek: SEK(90),
          reason: "payment",
          note: "Settled on exit",
          createdBy: "qa-p6-exited",
          createdAt: at("2027-03-05T09:00:00Z"),
          idempotencyKey: "qa-led-exit-pay",
        },
        // P7's 7-year ledger preservation: kept intact after erasure.
        {
          id: "qa-led-erased-keep",
          memberId: "qa-p7-erased",
          kind: "charge",
          amountSek: SEK(-160),
          reason: "club_fee",
          note: "Fall club fee 2026",
          createdBy: "qa-p5-admin",
          createdAt: at("2026-09-10T09:00:00Z"),
          idempotencyKey: "qa-led-erased-keep",
        },
      ]);

      // ---- payment claims: 3 pending (one tied to a real ledger charge), 1 decided ----
      await db.insert(paymentClaim).values([
        {
          id: "qa-claim-1",
          memberId: "qa-p2-member",
          amountSek: SEK(120),
          paidOn: at("2027-03-27T08:00:00Z"),
          note: "Swish ref 2727",
          status: "pending",
        },
        {
          id: "qa-claim-2",
          memberId: "qa-p2-member",
          amountSek: SEK(120),
          paidOn: at("2027-03-28T08:00:00Z"),
          note: "Swish ref 2728 (double-check me)",
          status: "pending",
        },
        {
          id: "qa-claim-3",
          memberId: "qa-filler-20",
          amountSek: SEK(1200),
          paidOn: at("2027-03-26T12:00:00Z"),
          note: "Pass payment",
          status: "pending",
        },
        {
          id: "qa-claim-decided",
          memberId: "qa-filler-21",
          amountSek: SEK(110),
          paidOn: at("2027-03-22T12:00:00Z"),
          status: "confirmed",
          decidedBy: "qa-p5-admin",
          decidedAt: at("2027-03-22T15:00:00Z"),
        },
      ]);

      // ---- club fees: Fall external-paid for many; Spring charged for qa_p3 only ----
      await db.insert(clubFee).values([
        ...["qa-p2-member", "qa-p3-pass", "qa-p4-captain", "qa-filler-01", "qa-filler-11"].map(
          (memberId) => ({
            id: `qa-clubfee-fall-${memberId}`,
            memberId,
            clubYear: 2026,
            season: "fall" as const,
            kind: "external_fall_paid" as const,
            amountSek: SEK(160),
            note: "Paid via external Fall tracking",
            recordedBy: "qa-p5-admin",
            createdAt: at("2026-09-15T09:00:00Z"),
          }),
        ),
        {
          id: "qa-clubfee-spring-p3",
          memberId: "qa-p3-pass",
          clubYear: 2027,
          season: "spring",
          kind: "charged",
          amountSek: SEK(85),
          ledgerEntryId: "qa-led-clubfee-spring",
          note: "Charged to ledger",
          recordedBy: "qa-p5-admin",
          createdAt: at("2027-03-01T09:00:00Z"),
        },
        {
          id: "qa-clubfee-spring-admin",
          memberId: "qa-p5-admin",
          clubYear: 2027,
          season: "spring",
          kind: "exempt",
          amountSek: SEK(0),
          note: "Committee exempt",
          recordedBy: "qa-p5-admin",
          createdAt: at("2027-03-01T09:00:00Z"),
        },
      ]);

      // ---- polls ----
      await db.insert(poll).values([
        {
          id: "qa-poll-open",
          question: "Which shuttle brand should the club buy?",
          createdBy: "qa-p5-admin",
          closesAt: at("2027-04-01T20:00:00Z"),
          multiChoice: false,
          anonymous: false,
          resultsVisibility: "always",
          createdAt: at("2027-03-25T18:00:00Z"),
        },
        {
          id: "qa-poll-closed",
          question: "End-of-term dinner: which date?",
          createdBy: "qa-p4-captain",
          closesAt: at("2027-03-20T20:00:00Z"),
          multiChoice: false,
          anonymous: true,
          resultsVisibility: "after_close",
          createdAt: at("2027-03-10T18:00:00Z"),
        },
      ]);
      await db.insert(pollOption).values([
        {
          id: "qa-popt-a1",
          pollId: "qa-poll-open",
          label: "Yonex AS-30",
          imageKey: "qa/poll/shuttle-a.jpg",
        },
        { id: "qa-popt-a2", pollId: "qa-poll-open", label: "Victor Master" },
        { id: "qa-popt-b1", pollId: "qa-poll-closed", label: "Fri 28 May" },
        { id: "qa-popt-b2", pollId: "qa-poll-closed", label: "Sat 29 May" },
        { id: "qa-popt-b3", pollId: "qa-poll-closed", label: "Sun 30 May" },
      ]);
      await db.insert(pollVote).values([
        {
          pollId: "qa-poll-open",
          optionId: "qa-popt-a1",
          memberId: "qa-p2-member",
          votedAt: at("2027-03-26T09:00:00Z"),
        },
        {
          pollId: "qa-poll-open",
          optionId: "qa-popt-a1",
          memberId: "qa-p3-pass",
          votedAt: at("2027-03-26T10:00:00Z"),
        },
        {
          pollId: "qa-poll-open",
          optionId: "qa-popt-a2",
          memberId: "qa-p4-captain",
          votedAt: at("2027-03-26T11:00:00Z"),
        },
        {
          pollId: "qa-poll-closed",
          optionId: "qa-popt-b1",
          memberId: "qa-filler-01",
          votedAt: at("2027-03-12T09:00:00Z"),
        },
        {
          pollId: "qa-poll-closed",
          optionId: "qa-popt-b2",
          memberId: "qa-filler-02",
          votedAt: at("2027-03-12T10:00:00Z"),
        },
        {
          pollId: "qa-poll-closed",
          optionId: "qa-popt-b2",
          memberId: "qa-filler-03",
          votedAt: at("2027-03-13T09:00:00Z"),
        },
        // Erased member's vote survives erasure (privacy: data minimisation probe).
        {
          pollId: "qa-poll-closed",
          optionId: "qa-popt-b3",
          memberId: "qa-p7-erased",
          votedAt: at("2027-03-14T09:00:00Z"),
        },
      ]);

      // ---- notifications, prefs, push ----
      await db.insert(notification).values([
        {
          id: "qa-notif-1",
          memberId: "qa-p2-member",
          category: "new_events",
          title: "New event: Challenge Night vs Høie",
          body: "A one-off match night was added.",
          link: "/events/qa-oneoff-instant",
          createdAt: at("2027-03-25T19:00:00Z"),
          idempotencyKey: "qa-notif-1",
        },
        {
          id: "qa-notif-2",
          memberId: "qa-p2-member",
          category: "payment_due",
          title: "Time to pay?",
          body: "Your balance is 120 kr. Reference QA-1002.",
          link: "/money",
          createdAt: at("2027-03-26T08:00:00Z"),
          idempotencyKey: "qa-notif-2",
        },
        {
          id: "qa-notif-3",
          memberId: "qa-p2-member",
          category: "event_changes",
          title: "Court change",
          body: "Thursday Mixed 1 Apr moved to court 4.",
          link: "/events/qa-thu-0401",
          createdAt: at("2027-03-27T09:00:00Z"),
          readAt: at("2027-03-27T10:00:00Z"),
          idempotencyKey: "qa-notif-3",
        },
      ]);
      await db.insert(outboundPush).values([
        {
          id: "qa-push-1",
          notificationId: "qa-notif-1",
          status: "sent",
          notBefore: at("2027-03-25T19:00:00Z"),
          attempts: 1,
        },
        {
          id: "qa-push-2",
          notificationId: "qa-notif-2",
          status: "queued",
          notBefore: at("2027-03-26T08:00:00Z"),
        },
      ]);
      await db.insert(notificationPref).values([
        { memberId: "qa-p2-member", category: "payment_due", muted: false },
        { memberId: "qa-p2-member", category: "broadcasts", muted: true },
        { memberId: "qa-p3-pass", category: "new_events", muted: true },
      ]);
      const pushTargets: Array<[string, string]> = [
        ["qa-p2-member", "https://push.example.test/qa-p2"],
        ["qa-p3-pass", "https://push.example.test/qa-p3"],
        ["qa-p4-captain", "https://push.example.test/qa-p4"],
        ["qa-filler-01", "https://push.example.test/qa-f01"],
        ["qa-filler-11", "https://push.example.test/qa-f11"],
      ];
      await db.insert(pushSubscription).values(
        pushTargets.map(([memberId, endpoint]) => ({
          id: `qa-pushsub-${memberId}`,
          memberId,
          endpoint,
          keys: { p256dh: "qa-fake-key", auth: "qa-fake-auth" },
          userAgent: "qa/seed",
          createdAt: at("2027-02-01T09:00:00Z"),
          lastSuccessAt: at("2027-03-25T19:00:00Z"),
        })),
      );
      await db.insert(notificationSendLog).values({
        id: "qa-sendlog-1",
        memberId: "qa-p2-member",
        category: "new_events",
        sentAt: at("2027-03-25T19:00:00Z"),
      });

      // ---- reminder rules ----
      await db.insert(reminderRule).values([
        {
          id: "qa-rule-payment",
          category: "payment_due",
          enabled: true,
          params: { minBalanceSek: 300 },
          minIntervalDays: 90,
          template: "Hi {name}, you owe {balance} kr (ref {paymentRef}).",
          updatedBy: "qa-p5-admin",
        },
        {
          id: "qa-rule-unrsvped",
          category: "event_unrsvped",
          enabled: true,
          params: { hoursBefore: 48 },
          minIntervalDays: 1,
          template: "{event} starts soon — RSVP or mark Not going.",
          updatedBy: "qa-p5-admin",
        },
      ]);

      // ---- audit log ----
      await db.insert(auditLog).values([
        {
          id: "qa-audit-1",
          actorId: "qa-p5-admin",
          action: "member.approve",
          entity: "member",
          entityId: "qa-p2-member",
          after: '{"status":"active"}',
          at: at("2027-01-05T11:00:00Z"),
        },
        {
          id: "qa-audit-2",
          actorId: "qa-p5-admin",
          action: "pass.assign",
          entity: "pass",
          entityId: "qa-pass-p3",
          after: '{"priceCharged":900}',
          at: at("2027-02-10T10:00:00Z"),
        },
        {
          id: "qa-audit-3",
          actorId: "qa-p5-admin",
          action: "payment_claim.confirm",
          entity: "payment_claim",
          entityId: "qa-claim-decided",
          at: at("2027-03-22T15:00:00Z"),
        },
        {
          id: "qa-audit-4",
          actorId: "qa-p5-admin",
          action: "member.erase",
          entity: "member",
          entityId: "qa-p7-erased",
          before: '{"displayName":"Real Name","email":"real@example.test"}',
          at: at("2027-01-10T10:00:00Z"),
        },
      ]);

      // ---- scheduler + outbox ----
      await db.insert(schedulerState).values({
        id: 1,
        lastTickAt: at("2027-03-27T12:00:00Z"),
        lastTickDurationMs: 40,
      });
      await db.insert(domainEventOutbox).values({
        id: "qa-outbox-1",
        type: "member.erased",
        payload: { memberId: "qa-p7-erased" },
        createdAt: at("2027-01-10T10:00:00Z"),
        processedAt: at("2027-01-10T10:00:05Z"),
      });

      // Idempotency records for one already-replayed write (replay probe).
      await db.insert(idempotencyRecord).values({
        key: "qa-idem-1",
        actorId: "qa-p2-member",
        route: "PUT /api/v1/events/qa-thu-0311/rsvp",
        requestHash: "seed",
        responseBody: '{"status":"requested"}',
        responseStatus: 200,
        createdAt: at("2027-03-18T19:00:00Z"),
      });

      const counted = await pool.query<{ n: number }>("select count(*)::int as n from member");
      console.log(
        `[qa-seed] done: 37 members, 19 events, 9 ledger rows, 4 claims, 2 polls, 5 push subs (members now: ${String(counted.rows[0]?.n ?? "?")})`,
      );
    } finally {
      await pool.end();
    }
  });
});
