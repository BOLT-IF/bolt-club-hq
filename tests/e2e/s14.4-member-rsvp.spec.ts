import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { settle } from "./a11y";

test.use({ serviceWorkers: "block" });

const SHOT_DIR = "/tmp/s14.4-screenshots";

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

async function expectTouchTargets(page: Page, label: string) {
  const small = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll(".bcq-rsvp button"));
    return btns
      .filter((el) => {
        const style = window.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
      })
      .map((el) => ({
        text: el.textContent.trim().slice(0, 30),
        height: el.getBoundingClientRect().height,
      }))
      .filter((b) => b.height > 0 && b.height < 43.5);
  });
  expect(small, `44px touch targets on ${label}`).toEqual([]);
}

async function mockBaseApi(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem("bcq.install.dismissed", "1");
    Object.defineProperty(Notification, "permission", { value: "denied", configurable: true });
  });

  await page.route("**/api/v1/**", (route) => route.abort());
  await page.route("**/api/v1/config", (route) =>
    route.fulfill(reply(200, { flags: { events: true, money: true, inbox: true, polls: true } })),
  );
  await page.route("**/api/v1/me", (route) =>
    route.fulfill(
      reply(200, {
        id: "mem_erik",
        displayName: "Erik Andersson-Lindqvist",
        role: "member",
        status: "active",
        paymentRef: "BC-ERIK01",
      }),
    ),
  );
  await page.route("**/api/v1/me/profile", (route) =>
    route.fulfill(
      reply(200, {
        id: "mem_erik",
        displayName: "Erik Andersson-Lindqvist",
        paymentRef: "BC-ERIK01",
      }),
    ),
  );
  await page.route("**/api/v1/notifications", (route) =>
    route.fulfill(reply(200, { items: [], unreadCount: 0 })),
  );
  await page.route("**/api/v1/me/ledger", (route) =>
    route.fulfill(reply(200, { balanceSek: 85, owedSek: 85, creditSek: 0, items: [] })),
  );
  await page.route("**/api/v1/me/payment-claims", (route) =>
    route.fulfill(reply(200, { claims: [] })),
  );
  await page.route("**/api/v1/passes/offers", (route) =>
    route.fulfill(reply(200, { offers: [], passes: [] })),
  );
  await page.route("**/api/v1/polls", (route) => route.fulfill(reply(200, { polls: [] })));
}

test.describe("S14.4 Member RSVP, History & Shortcuts", () => {
  test.setTimeout(90_000);

  test("renders v2 offered, lost-claim, late-cancel combined guest sheet, uncertain recovery, and History cleanly across viewports", async ({
    page,
  }, testInfo) => {
    const isDesktopProject = testInfo.project.name === "desktop";
    if (isDesktopProject) {
      fs.mkdirSync(SHOT_DIR, { recursive: true });
    }

    await mockBaseApi(page);

    const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const endsAt = new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString();
    const rsvpCloseAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    let mode: "offered" | "waitlisted" | "covered_guests" | "free_cancel" | "returning" = "offered";
    let claimCalls = 0;
    const claimKeys: string[] = [];
    let abortFirstClaim = true;

    await page.route("**/api/v1/events/by-slug/thursday-competitive", (route) =>
      route.fulfill(
        reply(200, {
          event: {
            id: "evt_s144",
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
            maxGuestsPerMember: 2,
            rsvpCloseAt,
            allocationMode: "tiered",
            bookingPolicy: "v2",
            audienceKind: "all",
            audienceLabel: null,
            status: "closed",
            readOnly: false,
          },
          viewer: { canManage: false, canSeeAttendees: true },
        }),
      ),
    );

    await page.route("**/api/v1/events/evt_s144/attendees", (route) =>
      route.fulfill(
        reply(200, {
          eventId: "evt_s144",
          capacity: 12,
          attendees: [
            {
              memberId: "mem_erik",
              displayName: "Erik Andersson-Lindqvist",
              status: "confirmed",
              guestCount: 1,
              guests: [{ status: "confirmed", requestedAt: rsvpCloseAt }],
              requestedAt: rsvpCloseAt,
            },
          ],
          declined: [
            {
              memberId: "mem_other",
              displayName: "Johan Karlsson-Bergström",
              status: "declined",
              respondedAt: rsvpCloseAt,
            },
          ],
        }),
      ),
    );

    await page.route("**/api/v1/events/evt_s144/rsvp/postclose", (route) => {
      if (mode === "offered") {
        return route.fulfill(
          reply(200, {
            rsvp: { id: "r_1", status: "offered", tier: 2, offerId: "off_1", guests: [] },
            freeSpots: 1,
            waitlistCount: 2,
            eligibleQueueCount: 2,
            unitFeeSek: 85,
            guestUnitFeeSek: 85,
            seatFeeSek: 85,
            coveredByPass: false,
            hasRetainedCharge: false,
            inFreeCancelWindow: false,
            freeCancelUntil: null,
            offerExpired: false,
            offerId: "off_1",
            bookingPolicy: "v2",
            isPastCutoff: true,
            canDirectJoin: false,
            contactNames: ["Astrid"],
            serverNow: new Date().toISOString(),
          }),
        );
      }
      if (mode === "waitlisted") {
        return route.fulfill(
          reply(200, {
            rsvp: { id: "r_1", status: "waitlisted", tier: 2, guests: [] },
            freeSpots: 0,
            waitlistCount: 2,
            eligibleQueueCount: 2,
            unitFeeSek: 85,
            guestUnitFeeSek: 85,
            seatFeeSek: 85,
            coveredByPass: false,
            hasRetainedCharge: false,
            inFreeCancelWindow: false,
            freeCancelUntil: null,
            offerExpired: false,
            offerId: null,
            bookingPolicy: "v2",
            isPastCutoff: true,
            canDirectJoin: false,
            contactNames: ["Astrid"],
            serverNow: new Date().toISOString(),
          }),
        );
      }
      if (mode === "covered_guests") {
        return route.fulfill(
          reply(200, {
            rsvp: {
              id: "r_1",
              status: "confirmed",
              tier: 1,
              guests: [
                { id: "g_1", name: "Ravi Subramanian-Venkatesh", status: "confirmed" },
                { id: "g_2", name: "Lina Lindholm", status: "waitlisted" },
              ],
            },
            freeSpots: 0,
            waitlistCount: 1,
            eligibleQueueCount: 1,
            unitFeeSek: 0,
            guestUnitFeeSek: 85,
            seatFeeSek: 85,
            coveredByPass: true,
            hasRetainedCharge: false,
            inFreeCancelWindow: false,
            freeCancelUntil: null,
            offerExpired: false,
            offerId: null,
            bookingPolicy: "v2",
            isPastCutoff: true,
            canDirectJoin: false,
            contactNames: ["Astrid"],
            serverNow: new Date().toISOString(),
          }),
        );
      }
      if (mode === "free_cancel") {
        return route.fulfill(
          reply(200, {
            rsvp: { id: "r_1", status: "confirmed", tier: 2, guests: [] },
            freeSpots: 0,
            waitlistCount: 0,
            eligibleQueueCount: 0,
            unitFeeSek: 85,
            guestUnitFeeSek: 85,
            seatFeeSek: 85,
            coveredByPass: false,
            hasRetainedCharge: false,
            inFreeCancelWindow: true,
            freeCancelUntil: new Date(Date.now() + 20 * 60 * 60 * 1000).toISOString(),
            offerExpired: false,
            offerId: null,
            bookingPolicy: "v2",
            isPastCutoff: true,
            canDirectJoin: false,
            contactNames: ["Astrid"],
            serverNow: new Date().toISOString(),
          }),
        );
      }
      return route.fulfill(
        reply(200, {
          rsvp: {
            id: "r_1",
            status: "confirmed",
            tier: 2,
            firstLateCancelledAt: rsvpCloseAt,
            guests: [],
          },
          freeSpots: 0,
          waitlistCount: 0,
          eligibleQueueCount: 0,
          unitFeeSek: 0,
          guestUnitFeeSek: 85,
          seatFeeSek: 85,
          coveredByPass: false,
          hasRetainedCharge: true,
          inFreeCancelWindow: false,
          freeCancelUntil: null,
          offerExpired: false,
          offerId: null,
          bookingPolicy: "v2",
          isPastCutoff: true,
          canDirectJoin: false,
          contactNames: ["Astrid"],
          serverNow: new Date().toISOString(),
        }),
      );
    });

    await page.route("**/api/v1/events/evt_s144/claim", async (route) => {
      claimCalls += 1;
      claimKeys.push(route.request().headers()["idempotency-key"] ?? "");
      if (abortFirstClaim) {
        abortFirstClaim = false;
        await new Promise((r) => setTimeout(r, 120));
        await route.abort("failed");
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
      mode = "waitlisted";
      await route.fulfill(reply(409, { error: "stale_action", reason: "offer_invalid" }));
    });

    // 1. Offered state (even with push denied!) at 375x667
    if (isDesktopProject) await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/events/thursday-competitive?quickRsvp=going");
    await expect(page.getByRole("button", { name: "Claim Spot" })).toBeVisible();
    await expectTouchTargets(page, "offered-375");
    await expectCleanA11yAndNoOverflow(page, "offered-375");
    if (isDesktopProject) {
      await page.screenshot({ path: path.join(SHOT_DIR, "01-offered-375.png"), fullPage: true });
    }

    // Uncertain network failure on double-tap -> locks card, retries with same Idempotency-Key -> lost claim keeps Leave Waitlist
    await page.getByRole("button", { name: "Claim Spot" }).dblclick();
    await expect(page.getByText("Checking your booking…")).toBeVisible();
    await expect(page.getByRole("button", { name: "Claim Spot" })).toBeHidden();
    expect(claimCalls).toBe(1);

    await page.getByRole("button", { name: "Check Status" }).click();
    await expect(page.getByText("Spot taken. You’re still waiting. No new charge.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Leave Waitlist" })).toBeVisible();
    expect(claimCalls).toBe(2);
    expect(claimKeys[0]).toBeTruthy();
    expect(claimKeys[1]).toBe(claimKeys[0]);

    // 2. Covered member with confirmed + waiting long-name guests + cancel sheet
    mode = "covered_guests";
    await page.goto("/events/thursday-competitive");
    await expect(page.getByRole("button", { name: "Late Cancel" })).toBeVisible();
    if (isDesktopProject) await page.setViewportSize({ width: 320, height: 720 });
    await expectTouchTargets(page, "guests-320");
    await expectCleanA11yAndNoOverflow(page, "guests-320");
    if (isDesktopProject) {
      await page.screenshot({ path: path.join(SHOT_DIR, "02-guests-320.png"), fullPage: true });
    }

    const trigger = page.getByRole("button", { name: "Late Cancel" });
    await trigger.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(/will be marked Late Cancelled/i)).toBeVisible();
    await expect(dialog.getByText(/85 kr charge stays/i)).toBeVisible();
    await expect(dialog.getByText(/Lina Lindholm will leave the waitlist/i)).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, "cancel-sheet-320");
    if (isDesktopProject) {
      await page.screenshot({
        path: path.join(SHOT_DIR, "03-cancel-sheet-320.png"),
        fullPage: false,
      });
    }

    // Keyboard Escape closes sheet and returns focus to trigger
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();

    // 3. Free-cancellation window replaces fee warning
    mode = "free_cancel";
    await page.goto("/events/thursday-competitive");
    await page.getByRole("button", { name: "Cancel Free" }).click();
    await expect(page.getByRole("dialog").getByText(/Free cancellation is open/i)).toBeVisible();
    await expect(page.getByRole("dialog").getByText(/charge stays/i)).toBeHidden();
    await page.keyboard.press("Escape");

    // 4. Returning member retained fee copy
    mode = "returning";
    await page.goto("/events/thursday-competitive");
    await expect(
      page.getByText("Your original 85 kr charge still applies. No new charge."),
    ).toBeVisible();
    if (isDesktopProject) {
      await page.setViewportSize({ width: 1280, height: 800 });
      await expectCleanA11yAndNoOverflow(page, "returning-1280");
      await page.screenshot({
        path: path.join(SHOT_DIR, "04-returning-1280.png"),
        fullPage: false,
      });
    }

    // 5. History view
    await page.route("**/api/v1/me/attendance", (route) =>
      route.fulfill(
        reply(200, {
          items: [
            {
              eventId: "evt_fut",
              title: "Next Thursday Competitive",
              startsAt,
              endsAt,
              location: "Enskede Rackethall",
              shareSlug: "thursday-competitive",
              eventStatus: "closed",
              adhocFee: 85,
              kind: "series",
              bookingPolicy: "v2",
              isUpcoming: true,
              rsvp: {
                id: "r_fut",
                status: "confirmed",
                tier: 2,
                requestedAt: rsvpCloseAt,
                confirmedAt: rsvpCloseAt,
                cancelledAt: null,
                firstLateCancelledAt: null,
                refilled: false,
                attendance: "unknown",
                effectiveAttendance: null,
              },
              guests: [],
              ledgerEntries: [],
              netChargedSek: 85,
              why: "Confirmed spot — 85 kr drop-in fee.",
            },
            {
              eventId: "evt_ret",
              title: "Last Thursday Returned",
              startsAt: "2026-12-20T18:00:00.000Z",
              endsAt: "2026-12-20T20:00:00.000Z",
              location: "Enskede Rackethall",
              shareSlug: "thursday-competitive",
              eventStatus: "closed",
              adhocFee: 85,
              kind: "series",
              bookingPolicy: "v2",
              isUpcoming: false,
              rsvp: {
                id: "r_ret",
                status: "confirmed",
                tier: 2,
                requestedAt: "2026-12-19T10:00:00.000Z",
                confirmedAt: "2026-12-20T16:00:00.000Z",
                cancelledAt: null,
                firstLateCancelledAt: "2026-12-20T11:00:00.000Z",
                refilled: false,
                attendance: "attended",
                effectiveAttendance: "attended",
              },
              guests: [],
              ledgerEntries: [],
              netChargedSek: 85,
              why: "Returned after late cancellation — original 85 kr charge applied (no extra fee).",
            },
          ],
        }),
      ),
    );
    if (isDesktopProject) await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/history");
    await expect(page.getByText("1 Attended · 1 Late Cancelled · 1 Upcoming")).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, "history-375");
    if (isDesktopProject) {
      await page.screenshot({ path: path.join(SHOT_DIR, "05-history-375.png"), fullPage: true });
    }

    // 6. Home paid shortcut routes into event without inline mutation buttons
    await page.route("**/api/v1/events", (route) =>
      route.fulfill(
        reply(200, {
          now: new Date().toISOString(),
          myPassSeriesIds: [],
          events: [
            {
              id: "evt_paid_home",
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
              maxGuestsPerMember: 0,
              rsvpCloseAt: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
              allocationMode: "tiered",
              bookingPolicy: "v2",
              status: "scheduled",
              readOnly: false,
              myRsvpStatus: null,
            },
          ],
        }),
      ),
    );
    await page.goto("/");
    await expect(page.getByRole("link", { name: /Open Event/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /Going to Thursday Competitive/i })).toBeHidden();
    await expectCleanA11yAndNoOverflow(page, "home-paid-375");
    if (isDesktopProject) {
      await page.screenshot({ path: path.join(SHOT_DIR, "06-home-paid-375.png"), fullPage: true });
    }
  });
});
