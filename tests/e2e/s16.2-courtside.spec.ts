import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { settle } from "./a11y";

test.use({ serviceWorkers: "block" });

const SHOT_DIR = process.env.SHOT_DIR;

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

async function expectDialogTouchTargets(page: Page, label: string) {
  const small = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) return [];
    const controls = Array.from(dialog.querySelectorAll("button, [role='tab']"));
    return controls
      .filter((el) => {
        const style = window.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
      })
      .map((el) => ({
        text: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 30),
        height: el.getBoundingClientRect().height,
      }))
      .filter((b) => b.height > 0 && b.height < 43.5);
  });
  expect(small, `44px touch targets on ${label}`).toEqual([]);
}

async function maybeShot(page: Page, filename: string, isDesktopProject: boolean) {
  if (!SHOT_DIR || !isDesktopProject) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: false });
}

interface MockState {
  guestAdded: boolean;
  staleOnce: boolean;
  capacity: number;
  confirmed: number;
}

async function mockCourtsideApi(page: Page, state: MockState) {
  await page.addInitScript(() => {
    window.localStorage.setItem("bcq.install.dismissed", "1");
  });

  const startsAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const endsAt = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
  const rsvpCloseAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  const confirmedNames = [
    "Anders Lindholm-Svensson",
    "Erik Berg",
    "Lina Holm",
    "Johan Karlsson",
    "Sofia Nyberg",
    "Marcus Ek",
    "Klara Nordin",
    "Oskar Lund",
  ];

  await page.route("**/api/v1/**", (route) => route.abort());
  await page.route("**/api/v1/config", (route) =>
    route.fulfill(reply(200, { flags: { events: true, money: true, inbox: true, polls: true } })),
  );
  await page.route("**/api/v1/me", (route) =>
    route.fulfill(
      reply(200, {
        id: "mem_captain",
        displayName: "Captain Anders",
        role: "member",
        status: "active",
        paymentRef: "BC-CAPT",
      }),
    ),
  );
  await page.route("**/api/v1/me/profile", (route) =>
    route.fulfill(
      reply(200, {
        id: "mem_captain",
        displayName: "Captain Anders",
        paymentRef: "BC-CAPT",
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
          id: "evt_s162",
          slug: "thursday-competitive",
          seriesId: "ser_1",
          kind: "series",
          title: "Thursday Competitive Doubles",
          format: "Mixed Doubles",
          startsAt,
          endsAt,
          location: "Enskede Rackethall",
          capacity: state.capacity,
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

  await page.route("**/api/v1/events/evt_s162/rsvp", (route) =>
    route.fulfill(reply(200, { rsvp: null })),
  );
  await page.route("**/api/v1/events/evt_s162/rsvp/postclose", (route) =>
    route.fulfill(
      reply(200, {
        rsvp: null,
        freeSpots: 0,
        waitlistCount: 0,
        eligibleQueueCount: 0,
        isPastCutoff: true,
        bookingPolicy: "v2",
        unitFeeSek: 85,
        guestUnitFeeSek: 85,
        hasRetainedCharge: false,
        canDirectJoin: false,
        offerExpired: false,
        offerId: null,
        contactNames: ["Captain Anders"],
      }),
    ),
  );

  await page.route("**/api/v1/events/evt_s162/attendees", (route) =>
    route.fulfill(
      reply(200, {
        eventId: "evt_s162",
        capacity: state.capacity,
        attendees: confirmedNames.map((displayName, idx) => ({
          memberId: `mem_${String(idx + 1)}`,
          displayName,
          status: "confirmed",
          guestCount: 0,
          guests: [],
          requestedAt: rsvpCloseAt,
        })),
        independentGuests: state.guestAdded
          ? [
              {
                id: "gst_ravi",
                hostMemberId: "mem_ashok",
                hostDisplayName: "Ashok",
                status: "confirmed",
                requestedAt: new Date().toISOString(),
              },
            ]
          : [],
        declined: [],
        organizerCapabilities: {
          canAdd: true,
          canRemove: true,
          canAdminCorrect: false,
          closedTerm: false,
        },
      }),
    ),
  );

  await page.route("**/api/v1/events/evt_s162/attendance", (route) =>
    route.fulfill(
      reply(200, {
        eventId: "evt_s162",
        rosterVersion: state.guestAdded ? "g:gst_ravi,m:rsv_1" : "m:rsv_1",
        lockedForOrganizer: false,
        canEdit: true,
        canAddPlayer: true,
        closedTerm: false,
        eventStatus: "closed",
        capacity: state.capacity,
        confirmedCount: state.confirmed,
        hasUnmarked: true,
        attendees: [
          ...confirmedNames.map((name, idx) => ({
            kind: "member",
            id: `rsv_${String(idx + 1)}`,
            memberId: `mem_${String(idx + 1)}`,
            name,
            tier: 1,
            attendance: "unknown",
            effectiveAttendance: "attended",
            requestedAt: rsvpCloseAt,
          })),
          ...(state.guestAdded
            ? [
                {
                  kind: "guest",
                  id: "gst_ravi",
                  hostMemberId: "mem_ashok",
                  hostName: "Ashok",
                  isIndependent: true,
                  name: "Ravi",
                  tier: 3,
                  attendance: "unknown",
                  effectiveAttendance: "attended",
                  requestedAt: new Date().toISOString(),
                },
              ]
            : []),
        ],
      }),
    ),
  );

  await page.route("**/api/v1/members", (route) =>
    route.fulfill(
      reply(200, {
        members: [
          ...confirmedNames.map((displayName, idx) => ({
            id: `mem_${String(idx + 1)}`,
            displayName,
            rosterName: displayName.split(" ")[0] ?? displayName,
          })),
          { id: "mem_ashok", displayName: "Ashok", rosterName: "Ashok" },
        ],
      }),
    ),
  );

  await page.route("**/api/v1/events/evt_s162/roster/add-guest/preview", (route) =>
    route.fulfill(
      reply(200, {
        preview: {
          policy: "v2",
          eventStatus: "closed",
          guestName: "Ravi",
          payerMemberId: "mem_ashok",
          payerDisplayName: "Ashok",
          payerHasRsvp: false,
          chargeSek: 85,
          currentConfirmed: state.confirmed,
          currentCapacity: state.capacity,
          isFull: true,
          finalConfirmed: state.confirmed + 1,
          finalCapacity: state.capacity + 1,
          requiresCapacityBump: true,
          beforeStart: true,
          closedTerm: false,
          eligibleQueueCount: 0,
          requiresOverride: false,
          displacedOfferCount: 0,
          displacedSeats: [],
          expected: {
            chargeSek: 85,
            currentCapacity: state.capacity,
            finalCapacity: state.capacity + 1,
            currentConfirmed: state.confirmed,
            displacedOfferCount: 0,
            displacedSeatIds: [],
          },
        },
      }),
    ),
  );

  await page.route("**/api/v1/events/evt_s162/roster/add-guest", (route) => {
    if (state.staleOnce) {
      state.staleOnce = false;
      state.capacity = 9;
      state.confirmed = 9;
      return route.fulfill(
        reply(409, {
          error: "stale_action",
          reason: "consequence_changed",
          preview: {
            policy: "v2",
            eventStatus: "closed",
            guestName: "Ravi",
            payerMemberId: "mem_ashok",
            payerDisplayName: "Ashok",
            payerHasRsvp: false,
            chargeSek: 85,
            currentConfirmed: 9,
            currentCapacity: 9,
            isFull: true,
            finalConfirmed: 10,
            finalCapacity: 10,
            requiresCapacityBump: true,
            beforeStart: true,
            closedTerm: false,
            eligibleQueueCount: 0,
            requiresOverride: false,
            displacedOfferCount: 0,
            displacedSeats: [],
            expected: {
              chargeSek: 85,
              currentCapacity: 9,
              finalCapacity: 10,
              currentConfirmed: 9,
              displacedOfferCount: 0,
              displacedSeatIds: [],
            },
          },
        }),
      );
    }
    state.guestAdded = true;
    state.capacity += 1;
    state.confirmed += 1;
    return route.fulfill(
      reply(200, {
        guest: { id: "gst_ravi", hostMemberId: "mem_ashok", status: "confirmed" },
        chargedSek: 85,
        capacityBefore: state.capacity - 1,
        capacityAfter: state.capacity,
      }),
    );
  });
}

test("S16.2 court-side Add Player (Guest tab, capacity bump, stale_action, lifted attendance draft) across viewports", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const isDesktopProject = testInfo.project.name === "desktop";
  const state: MockState = {
    guestAdded: false,
    staleOnce: true,
    capacity: 8,
    confirmed: 8,
  };
  await mockCourtsideApi(page, state);

  // 1. Mobile 375x667: Attendance -> mark No-Show -> + Add Player -> Guest -> stale 409 -> Back preserves No-Show -> Add succeeds & preserves No-Show
  if (isDesktopProject) await page.setViewportSize({ width: 375, height: 667 });
  await page.goto("/events/thursday-competitive");
  await expect(page.getByRole("heading", { name: "Thursday Competitive Doubles" })).toBeVisible();

  const attendanceBtn = page.getByRole("button", { name: /Attendance/i });
  await attendanceBtn.click();
  await expect(page.getByRole("dialog", { name: "Attendance" })).toBeVisible();

  await page.getByRole("button", { name: "Erik Berg: Attended" }).click();
  await expect(page.getByRole("button", { name: "Erik Berg: No-Show" })).toBeVisible();
  await expectDialogTouchTargets(page, "attendance-unsaved-375");
  await expectCleanA11yAndNoOverflow(page, "attendance-unsaved-375");
  await maybeShot(page, "01-attendance-unsaved-375.png", isDesktopProject);

  // Open + Add Player from Attendance -> Guest tab
  await page.getByRole("button", { name: "+ Add Player" }).click();
  await expect(page.getByRole("dialog", { name: "Add Player" })).toBeVisible();
  await page.getByRole("tab", { name: "Guest" }).click();
  await expect(page.getByText("This first name will be shown on the event roster.")).toBeVisible();

  await page.getByLabel("Guest Name").fill("Ravi");
  // Verify payer list actually scrolls (not clipped by .bcq-add-sheet__list { overflow: hidden }).
  const payerList = page.locator(".bcq-add-payer-list");
  await expect(payerList).toBeVisible();
  const scrollMetrics = await payerList.evaluate((el) => ({
    overflowY: window.getComputedStyle(el).overflowY,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(scrollMetrics.overflowY).toBe("auto");
  expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight);
  await payerList.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const ashokBtn = page.getByRole("button", { name: /Ashok/ });
  await expect(ashokBtn).toContainText("Not playing");
  await ashokBtn.click();
  await expect(page.getByText("Selected payer: Ashok")).toBeVisible();
  await page.getByRole("switch", { name: /Payer Agreed to Cover Fee/i }).click();

  await expectDialogTouchTargets(page, "add-player-guest-form-375");
  await expectCleanA11yAndNoOverflow(page, "add-player-guest-form-375");
  await page
    .getByRole("dialog", { name: "Add Player" })
    .locator(".bcq-sheet__body")
    .evaluate((el) => {
      el.scrollTop = 0;
    });
  await maybeShot(page, "02-add-player-guest-form-375.png", isDesktopProject);

  // Review & Add -> confirmation screen 8/8 -> 9/9
  await page.getByRole("button", { name: "Review & Add" }).click();
  await expect(page.getByText("Ravi · Guest of Ashok")).toBeVisible();
  await expect(page.getByText("Ashok will be charged 85 kr now.")).toBeVisible();
  await expect(page.getByText("8/8 → 9/9")).toBeVisible();
  await expect(page.getByRole("button", { name: "Raise to 9 & Add" })).toBeVisible();
  await expectDialogTouchTargets(page, "add-player-guest-confirm-375");
  await expectCleanA11yAndNoOverflow(page, "add-player-guest-confirm-375");
  await maybeShot(page, "03-add-player-guest-confirm-375.png", isDesktopProject);

  // First confirm hits 409 stale_action -> refreshes to 9/9 -> 10/10
  await page.getByRole("button", { name: "Raise to 9 & Add" }).click();
  await expect(page.getByText("9/9 → 10/10")).toBeVisible();
  await expect(page.getByRole("button", { name: "Raise to 10 & Add" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(/roster changed/i);
  await expectCleanA11yAndNoOverflow(page, "add-player-stale-notice-375");
  await maybeShot(page, "04-add-player-stale-notice-375.png", isDesktopProject);

  // Return via Back twice -> Attendance reopens with unsaved No-Show intact!
  await page.getByRole("dialog").getByRole("button", { name: "Back" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Back" }).click();
  await expect(page.getByRole("dialog", { name: "Attendance" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Erik Berg: No-Show" })).toBeVisible();

  // Now complete Add Guest -> returns to Attendance with Ravi row AND Erik Berg still No-Show!
  await page.getByRole("button", { name: "+ Add Player" }).click();
  await page.getByRole("tab", { name: "Guest" }).click();
  await page.getByLabel("Guest Name").fill("Ravi");
  await page.getByRole("button", { name: /Ashok/ }).click();
  await page.getByRole("switch", { name: /Payer Agreed to Cover Fee/i }).click();
  await page.getByRole("button", { name: "Review & Add" }).click();
  await page.getByRole("button", { name: "Raise to 10 & Add" }).click();

  await expect(page.getByRole("dialog", { name: "Attendance" })).toBeVisible();
  const raviRow = page.getByRole("dialog").getByText("Ravi");
  await expect(raviRow).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Independent")).toBeVisible();
  await expect(page.getByRole("button", { name: "Erik Berg: No-Show" })).toBeVisible();
  await raviRow.scrollIntoViewIfNeeded();
  await expectCleanA11yAndNoOverflow(page, "attendance-after-add-375");
  await maybeShot(page, "05-attendance-after-add-375.png", isDesktopProject);

  // Keyboard Escape closes Attendance and returns focus to Attendance row trigger
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(attendanceBtn).toBeFocused();

  // 2. Narrow 320x667 check on Guest form
  if (isDesktopProject) {
    await page.setViewportSize({ width: 320, height: 667 });
    await page.getByRole("button", { name: "Add Player", exact: true }).click();
    await page.getByRole("tab", { name: "Guest" }).click();
    await page.getByLabel("Guest Name").fill("Ravi");
    await page.getByRole("dialog").getByRole("button", { name: /Ashok/ }).click();
    await expectDialogTouchTargets(page, "add-player-guest-320");
    await expectCleanA11yAndNoOverflow(page, "add-player-guest-320");
    await maybeShot(page, "06-add-player-guest-320.png", isDesktopProject);
    await page.keyboard.press("Escape");

    // 3. Desktop 1280x800 check on Guest confirmation
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Add Player", exact: true }).click();
    await page.getByRole("tab", { name: "Guest" }).click();
    await page.getByLabel("Guest Name").fill("Ravi");
    await page.getByRole("dialog").getByRole("button", { name: /Ashok/ }).click();
    await page.getByRole("switch", { name: /Payer Agreed to Cover Fee/i }).click();
    await page.getByRole("button", { name: "Review & Add" }).click();
    await expect(page.getByText("Ravi · Guest of Ashok")).toBeVisible();
    await expectDialogTouchTargets(page, "add-player-guest-confirm-1280");
    await expectCleanA11yAndNoOverflow(page, "add-player-guest-confirm-1280");
    await maybeShot(page, "07-add-player-guest-confirm-1280.png", isDesktopProject);
    await page.keyboard.press("Escape");
  }
});

test("Gate C: admin Restore Capacity (9 → 8) toggle in RosterRemoveSheet for independent guest", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const isDesktopProject = testInfo.project.name === "desktop";
  const state: MockState = {
    guestAdded: true,
    staleOnce: false,
    capacity: 9,
    confirmed: 9,
  };
  await mockCourtsideApi(page, state);

  const removePayloads: Array<Record<string, unknown>> = [];
  await page.route("**/api/v1/me", (route) =>
    route.fulfill(
      reply(200, {
        id: "mem_admin",
        displayName: "Admin Anna",
        role: "admin",
        status: "active",
        paymentRef: "BC-ADM",
      }),
    ),
  );
  await page.route("**/api/v1/events/evt_s162/attendees", (route) =>
    route.fulfill(
      reply(200, {
        eventId: "evt_s162",
        capacity: state.capacity,
        attendees: [
          "Anders Lindholm-Svensson",
          "Erik Berg",
          "Lina Holm",
          "Johan Karlsson",
          "Sofia Nyberg",
          "Marcus Ek",
          "Klara Nordin",
          "Oskar Lund",
        ].map((displayName, idx) => ({
          memberId: `mem_${String(idx + 1)}`,
          displayName,
          status: "confirmed",
          guestCount: 0,
          guests: [],
          requestedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        })),
        independentGuests: state.guestAdded
          ? [
              {
                id: "gst_ravi",
                hostMemberId: "mem_ashok",
                hostDisplayName: "Ashok",
                status: "confirmed",
                requestedAt: new Date().toISOString(),
              },
            ]
          : [],
        declined: [],
        organizerCapabilities: {
          canAdd: true,
          canRemove: true,
          canAdminCorrect: true,
          closedTerm: false,
        },
      }),
    ),
  );
  await page.route("**/api/v1/events/evt_s162/roster/remove/preview", async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as {
      reason?: string;
      restoreCapacity?: boolean;
    };
    const reason = body.reason ?? "player_cancelled";
    const restoring = reason === "admin_correction" && body.restoreCapacity === true;
    const capAfter = reason === "reduce_headcount" || restoring ? 8 : 9;
    await route.fulfill(
      reply(200, {
        preview: {
          policy: "v2",
          eventStatus: "closed",
          isAdmin: true,
          canAdminCorrect: true,
          canRestoreCapacity: reason === "admin_correction",
          targetKind: "guest",
          targetStatus: "confirmed",
          isSimpleRemoval: false,
          reason,
          payerMemberId: "mem_ashok",
          payerDisplayName: "Ashok",
          reversedSek: reason === "player_cancelled" ? 0 : 85,
          retainedSek: reason === "player_cancelled" ? 85 : 0,
          reviewNeededCount: 0,
          hasReusedCharge: false,
          currentConfirmed: 9,
          capacityBefore: 9,
          capacityAfter: capAfter,
          canReduceHeadcount: true,
          cannotReduceToZero: false,
          affectedSeats: [{ seatId: "gst_ravi", kind: "guest", displayName: "Guest of Ashok" }],
          withdrawnOfferCount: 0,
          expected: {
            reason,
            reversedSek: reason === "player_cancelled" ? 0 : 85,
            retainedSek: reason === "player_cancelled" ? 85 : 0,
            reviewNeededCount: 0,
            finalCapacity: capAfter,
            affectedSeatIds: ["gst_ravi"],
            withdrawnOfferCount: 0,
          },
        },
      }),
    );
  });
  await page.route("**/api/v1/events/evt_s162/roster/remove", async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    removePayloads.push(body);
    state.guestAdded = false;
    state.capacity = body.restoreCapacity ? 8 : 9;
    state.confirmed = 8;
    await route.fulfill(
      reply(200, {
        guest: { id: "gst_ravi", status: "cancelled" },
        capacityBefore: 9,
        capacityAfter: state.capacity,
      }),
    );
  });

  if (isDesktopProject) await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/events/thursday-competitive");
  await expect(page.getByRole("heading", { name: "Thursday Competitive Doubles" })).toBeVisible();

  await page.getByRole("button", { name: /Remove Guest of Ashok/i }).click();
  await expect(page.getByRole("dialog", { name: "Remove Guest" })).toBeVisible();
  await page.getByRole("button", { name: /Admin Correction/i }).click();

  const restoreSwitch = page.getByRole("switch", { name: /Restore Capacity \(9 → 8\)/i });
  await expect(restoreSwitch).toBeVisible();
  await expect(restoreSwitch).not.toBeChecked();
  await maybeShot(page, "gate-c-restore-capacity-off-375.png", isDesktopProject);

  await restoreSwitch.click();
  await expect(restoreSwitch).toBeChecked();
  await expect(page.getByText("9 → 8", { exact: true })).toBeVisible();
  await restoreSwitch.scrollIntoViewIfNeeded();
  await expectDialogTouchTargets(page, "restore-capacity-375");
  await expectCleanA11yAndNoOverflow(page, "restore-capacity-375");
  await maybeShot(page, "gate-c-restore-capacity-on-375.png", isDesktopProject);

  await page.getByPlaceholder(/Describe the mistaken entry/i).fill("Entered under wrong payer");
  await page.getByRole("button", { name: "Apply Fix" }).click();
  await expect(page.getByRole("dialog", { name: "Remove Guest" })).toBeHidden();
  expect(removePayloads).toHaveLength(1);
  expect(removePayloads[0]).toMatchObject({
    reason: "admin_correction",
    restoreCapacity: true,
    note: "Entered under wrong payer",
  });

  if (isDesktopProject) {
    state.guestAdded = true;
    state.capacity = 9;
    state.confirmed = 9;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await page.getByRole("button", { name: /Remove Guest of Ashok/i }).click();
    await page.getByRole("button", { name: /Admin Correction/i }).click();
    await page.getByRole("switch", { name: /Restore Capacity \(9 → 8\)/i }).click();
    await expect(page.getByText("9 → 8", { exact: true })).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, "restore-capacity-1280");
    await maybeShot(page, "gate-c-restore-capacity-on-1280.png", isDesktopProject);
  }
});
