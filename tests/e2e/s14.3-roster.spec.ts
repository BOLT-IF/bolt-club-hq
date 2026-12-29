import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { settle } from "./a11y";

test.use({ serviceWorkers: "block" });

const SHOT_DIR = "/tmp/s14.3-screenshots";

const reply = (status: number, body: unknown) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

async function expectCleanA11yAndNoOverflow(page: Page, label: string) {
  await settle(page);
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth, `no horizontal overflow on ${label}`).toBeLessThanOrEqual(
    overflow.innerWidth + 1,
  );
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(
    results.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`),
    `axe on ${label}`,
  ).toEqual([]);
}

async function mockRosterApi(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem("bcq.install.dismissed", "1");
  });

  const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const endsAt = new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString();
  const rsvpCloseAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  await page.route("**/api/v1/**", (route) => route.abort());
  await page.route("**/api/v1/config", (route) =>
    route.fulfill(reply(200, { flags: { events: true, money: true, inbox: true, polls: true } })),
  );
  await page.route("**/api/v1/me", (route) =>
    route.fulfill(
      reply(200, {
        id: "mem_admin",
        displayName: "Admin Alice",
        role: "admin",
        status: "active",
        paymentRef: "BC-ADMIN",
      }),
    ),
  );
  await page.route("**/api/v1/me/profile", (route) =>
    route.fulfill(
      reply(200, {
        id: "mem_admin",
        displayName: "Admin Alice",
        paymentRef: "BC-ADMIN",
      }),
    ),
  );
  await page.route("**/api/v1/notifications", (route) =>
    route.fulfill(reply(200, { items: [], unreadCount: 0 })),
  );
  await page.route("**/api/v1/events/by-slug/thursday-competitive", (route) =>
    route.fulfill(
      reply(200, {
        event: {
          id: "evt_s143",
          slug: "thursday-competitive",
          seriesId: "ser_1",
          kind: "series",
          title: "Thursday Competitive Doubles",
          format: "Mixed Doubles",
          startsAt,
          endsAt,
          location: "Enskede Rackethall",
          capacity: 12,
          adhocFee: 85,
          adhocFeeMode: "per_person",
          settledShareSek: null,
          maxGuestsPerMember: 1,
          rsvpCloseAt,
          allocationMode: "tiered",
          bookingPolicy: "v2",
          audienceKind: "all",
          audienceLabel: null,
          status: "closed",
          readOnly: false,
        },
        viewer: { canManage: true, canSeeAttendees: true },
      }),
    ),
  );
  await page.route("**/api/v1/events/evt_s143/rsvp", (route) =>
    route.fulfill(reply(200, { rsvp: null })),
  );
  await page.route("**/api/v1/events/evt_s143/rsvp/postclose", (route) =>
    route.fulfill(
      reply(200, {
        rsvp: null,
        freeSpots: 2,
        waitlistCount: 2,
        eligibleQueueCount: 2,
        isPastCutoff: true,
        bookingPolicy: "v2",
        unitFeeSek: 85,
        guestUnitFeeSek: 85,
        hasRetainedCharge: false,
        canDirectJoin: false,
        offerExpired: false,
        offerId: null,
        contactNames: ["Admin Alice"],
      }),
    ),
  );
  await page.route("**/api/v1/events/evt_s143/attendees", (route) =>
    route.fulfill(
      reply(200, {
        eventId: "evt_s143",
        capacity: 12,
        attendees: [
          {
            memberId: "mem_anders",
            displayName: "Anders Lindholm-Svensson",
            status: "confirmed",
            guestCount: 1,
            guests: [{ id: "gst_ravi", status: "confirmed", requestedAt: rsvpCloseAt }],
            requestedAt: rsvpCloseAt,
          },
          {
            memberId: "mem_erik",
            displayName: "Erik Berg",
            status: "confirmed",
            guestCount: 0,
            guests: [],
            requestedAt: rsvpCloseAt,
          },
          {
            memberId: "mem_lina",
            displayName: "Lina Holm",
            status: "offered",
            guestCount: 0,
            guests: [],
            requestedAt: rsvpCloseAt,
          },
        ],
        declined: [],
      }),
    ),
  );
  // Real GET /members shape (no `status` field).
  await page.route("**/api/v1/members", (route) =>
    route.fulfill(
      reply(200, {
        members: [
          { id: "mem_anders", displayName: "Anders Lindholm-Svensson", rosterName: "Anders" },
          { id: "mem_erik", displayName: "Erik Berg", rosterName: "Erik" },
          { id: "mem_lina", displayName: "Lina Holm", rosterName: "Lina" },
          { id: "mem_johan", displayName: "Johan Karlsson-Ekström", rosterName: "Johan" },
          { id: "mem_sofia", displayName: "Sofia Nyberg", rosterName: "Sofia" },
        ],
      }),
    ),
  );
  await page.route("**/api/v1/events/evt_s143/roster/add/preview", (route) =>
    route.fulfill(
      reply(200, {
        preview: {
          policy: "v2",
          eventStatus: "closed",
          memberId: "mem_johan",
          memberDisplayName: "Johan Karlsson-Ekström",
          existingStatus: null,
          alreadyConfirmed: false,
          payerMemberId: "mem_johan",
          payerDisplayName: "Johan Karlsson-Ekström",
          chargeSek: 85,
          coveredByPass: false,
          hasRetainedCharge: false,
          currentConfirmed: 11,
          currentCapacity: 12,
          finalConfirmed: 12,
          finalCapacity: 12,
          isFull: false,
          beforeStart: true,
          requiresWaiterClaim: false,
          eligibleQueueCount: 2,
          requiresOverride: true,
          displacedOfferCount: 2,
          displacedSeats: [
            { seatId: "rsv_lina", kind: "member", displayName: "Lina Holm" },
            { seatId: "gst_lina", kind: "guest", displayName: "Lina Holm's guest" },
          ],
          expected: {
            chargeSek: 85,
            finalCapacity: 12,
            displacedOfferCount: 2,
            displacedSeatIds: ["rsv_lina", "gst_lina"],
            currentConfirmed: 11,
          },
        },
      }),
    ),
  );
  await page.route("**/api/v1/events/evt_s143/roster/remove/preview", async (route) => {
    const body = (await route.request().postDataJSON()) as { reason?: string };
    const reason = body.reason ?? "player_cancelled";
    const isReduce = reason === "reduce_headcount";
    const isCorr = reason === "admin_correction";
    return route.fulfill(
      reply(200, {
        preview: {
          policy: "v2",
          eventStatus: "closed",
          isAdmin: true,
          canAdminCorrect: true,
          targetKind: "member",
          targetStatus: "confirmed",
          isSimpleRemoval: false,
          reason,
          payerMemberId: "mem_anders",
          payerDisplayName: "Anders Lindholm-Svensson",
          reversedSek: isReduce || isCorr ? 170 : 0,
          retainedSek: isReduce || isCorr ? 0 : 170,
          reviewNeededCount: 0,
          hasReusedCharge: false,
          currentConfirmed: 10,
          capacityBefore: 12,
          capacityAfter: isReduce ? 8 : 12,
          canReduceHeadcount: true,
          cannotReduceToZero: false,
          affectedSeats: [
            { seatId: "rsv_anders", kind: "member", displayName: "Anders Lindholm-Svensson" },
            { seatId: "gst_ravi", kind: "guest", displayName: "Anders's guest" },
          ],
          withdrawnOfferCount: isReduce ? 2 : 0,
          expected: {
            reason,
            reversedSek: isReduce || isCorr ? 170 : 0,
            retainedSek: isReduce || isCorr ? 0 : 170,
            reviewNeededCount: 0,
            finalCapacity: isReduce ? 8 : 12,
            affectedSeatIds: ["rsv_anders", "gst_ravi"],
            withdrawnOfferCount: isReduce ? 2 : 0,
          },
        },
      }),
    );
  });
  await page.route("**/api/v1/events/evt_s143/capacity/preview", (route) =>
    route.fulfill(
      reply(200, {
        preview: {
          policy: "v2",
          currentCapacity: 12,
          finalCapacity: 9,
          confirmedCount: 10,
          bumpedSeats: [
            { seatId: "rsv_erik", kind: "member", memberId: "mem_erik", displayName: "Erik Berg" },
          ],
          bumpedSeatCount: 1,
          reversedSek: 85,
          retainedSek: 0,
          reviewNeededCount: 0,
          withdrawnOfferCount: 2,
          offersToIssueCount: 0,
          freeSpotsAfter: 0,
          requiresOverride: true,
          canOverride: true,
          expected: {
            currentCapacity: 12,
            finalCapacity: 9,
            bumpedSeatCount: 1,
            bumpedSeatIds: ["rsv_erik"],
            reversedSek: 85,
            reviewNeededCount: 0,
            withdrawnOfferCount: 2,
          },
        },
      }),
    ),
  );
}

const VIEWPORTS = [
  { name: "320", width: 320, height: 720 },
  { name: "375", width: 375, height: 667 },
  { name: "1280", width: 1280, height: 800 },
] as const;

test("S14.3 organizer sheets render cleanly with axe & screenshots at 320/375/1280", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  test.skip(
    testInfo.project.name !== "desktop",
    "Single screenshot pass across explicit viewports",
  );
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await mockRosterApi(page);

  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto("/events/thursday-competitive");
    await expect(page.getByRole("heading", { name: "Thursday Competitive Doubles" })).toBeVisible();

    // 1. AddMemberSheet picker + displacement preview
    await page.getByRole("button", { name: "Add Player", exact: true }).click();
    await expect(page.getByRole("button", { name: /Lina Holm/ })).toBeDisabled();
    await expect(page.getByText("Must claim own spot")).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, `add-picker-${vp.name}`);
    await page.screenshot({ path: path.join(SHOT_DIR, `s14.3-add-picker-${vp.name}.png`) });

    await page.getByRole("button", { name: /Johan Karlsson-Ekström/ }).click();
    await expect(page.getByRole("button", { name: "Add & Displace" })).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, `add-preview-${vp.name}`);
    await page.screenshot({ path: path.join(SHOT_DIR, `s14.3-add-preview-${vp.name}.png`) });
    await page.getByRole("dialog").getByRole("button", { name: "Back" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();

    // 2. RosterRemoveSheet (Reduce Headcount + Admin Correction)
    await page.getByRole("button", { name: "Remove Anders Lindholm-Svensson" }).click();
    await expect(page.getByRole("button", { name: /Reduce Headcount/ })).toBeVisible();
    await page.getByRole("button", { name: /Reduce Headcount/ }).click();
    await expect(page.getByText("12 → 8")).toBeVisible();
    await expect(
      page.getByRole("dialog").getByRole("button", { name: "Reduce", exact: true }),
    ).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, `remove-reduce-${vp.name}`);
    await page.screenshot({ path: path.join(SHOT_DIR, `s14.3-remove-reduce-${vp.name}.png`) });

    await page.getByRole("button", { name: /Admin Correction/ }).click();
    await expect(page.getByPlaceholder("Describe the mistaken entry…")).toBeVisible();
    await expect(page.getByRole("dialog").getByRole("button", { name: "Apply Fix" })).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, `remove-correction-${vp.name}`);
    await page.screenshot({ path: path.join(SHOT_DIR, `s14.3-remove-correction-${vp.name}.png`) });
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();

    // 3. CapacityPanel inline preview inside OrganizerToolsHub
    await page.getByRole("button", { name: /Event Capacity/ }).click();
    await page.getByLabel("New Capacity").fill("9");
    await page.getByRole("button", { name: "Preview Change" }).click();
    await expect(page.getByRole("button", { name: "Override", exact: true })).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, `capacity-preview-${vp.name}`);
    await page.screenshot({ path: path.join(SHOT_DIR, `s14.3-capacity-preview-${vp.name}.png`) });
  }
});
