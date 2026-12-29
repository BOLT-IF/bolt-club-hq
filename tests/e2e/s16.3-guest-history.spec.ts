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

async function expectHistoryTouchTargets(page: Page, label: string) {
  const small = await page.evaluate(() => {
    const targets = Array.from(document.querySelectorAll(".bcq-history a, .bcq-history button"));
    return targets
      .filter((el) => {
        const style = window.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
      })
      .map((el) => {
        const target = el.classList.contains("bcq-history__title")
          ? (el.closest(".bcq-history__card-main") ?? el)
          : el;
        return {
          text: (el.textContent || "").trim().slice(0, 40),
          height: target.getBoundingClientRect().height,
        };
      })
      .filter((b) => b.height > 0 && b.height < 43.5);
  });
  expect(small, `44px touch targets on ${label}`).toEqual([]);
}

async function maybeShot(page: Page, filename: string, isDesktopProject: boolean) {
  if (!SHOT_DIR || !isDesktopProject) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: true });
}

test.describe("S16.3 Guest History & Privacy (C04)", () => {
  test("renders restricted absent-payer guest-only card cleanly with View in Money and zero broken links", async ({
    page,
  }, testInfo) => {
    const isDesktopProject = testInfo.project.name === "desktop";

    await page.addInitScript(() => {
      window.localStorage.setItem("bcq.install.dismissed", "1");
    });

    await page.route("**/api/v1/**", (route) => route.abort());
    await page.route("**/api/v1/config", (route) =>
      route.fulfill(reply(200, { flags: { events: true, money: true, inbox: true, polls: true } })),
    );
    await page.route("**/api/v1/me", (route) =>
      route.fulfill(
        reply(200, {
          id: "mem_payer",
          displayName: "Patrik Payer",
          role: "member",
          status: "active",
          paymentRef: "BC-PAYER",
        }),
      ),
    );
    await page.route("**/api/v1/me/profile", (route) =>
      route.fulfill(
        reply(200, {
          id: "mem_payer",
          displayName: "Patrik Payer",
          paymentRef: "BC-PAYER",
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
    await page.route("**/api/v1/club/pay-info", (route) =>
      route.fulfill(reply(200, { bankDetails: "Swish 123", paymentInstructions: null })),
    );
    await page.route("**/api/v1/me/attendance", (route) =>
      route.fulfill(
        reply(200, {
          items: [
            {
              eventId: "evt_restricted_guest",
              title: "Restricted Thursday Competitive",
              startsAt: "2027-03-25T17:00:00.000Z",
              endsAt: "2027-03-25T18:30:00.000Z",
              location: "Enskede Rackethall",
              shareSlug: "restricted-thu-competitive",
              eventStatus: "closed",
              adhocFee: 85,
              kind: "series",
              bookingPolicy: "v2",
              isUpcoming: false,
              canOpenEvent: false,
              rsvp: null,
              guests: [
                {
                  id: "gst_ind_1",
                  name: "Guest Mia",
                  status: "confirmed",
                  tier: 3,
                  requestedAt: "2027-03-24T10:00:00.000Z",
                  firstLateCancelledAt: null,
                  refilled: false,
                  attendance: "attended",
                  effectiveAttendance: "attended",
                  isIndependent: true,
                },
              ],
              ledgerEntries: [
                {
                  id: "led_g1",
                  kind: "charge",
                  reason: "guest",
                  amountSek: 85,
                  note: "",
                  createdAt: "2027-03-24T10:00:00.000Z",
                  guestId: "gst_ind_1",
                  reversesEntryId: null,
                },
              ],
              netChargedSek: 85,
              why: "Guest charge (85 kr) — you did not attend.",
            },
            {
              eventId: "evt_playing_reversed",
              title: "Sunday Open Social",
              startsAt: "2027-03-21T16:00:00.000Z",
              endsAt: "2027-03-21T17:30:00.000Z",
              location: "Hall B",
              shareSlug: "sunday-open-social",
              eventStatus: "closed",
              adhocFee: 85,
              kind: "series",
              bookingPolicy: "v2",
              isUpcoming: false,
              canOpenEvent: true,
              rsvp: {
                id: "rsvp_play_1",
                status: "confirmed",
                tier: 1,
                requestedAt: "2027-03-19T10:00:00.000Z",
                confirmedAt: "2027-03-20T12:00:00.000Z",
                cancelledAt: null,
                firstLateCancelledAt: null,
                refilled: false,
                attendance: "attended",
                effectiveAttendance: "attended",
              },
              guests: [
                {
                  id: "gst_ind_wrong",
                  name: "Wrong Payer Guest",
                  status: "cancelled",
                  tier: 3,
                  requestedAt: "2027-03-20T14:00:00.000Z",
                  firstLateCancelledAt: null,
                  refilled: false,
                  attendance: "unknown",
                  effectiveAttendance: null,
                  isIndependent: true,
                },
              ],
              ledgerEntries: [
                {
                  id: "led_w1",
                  kind: "charge",
                  reason: "guest",
                  amountSek: 85,
                  note: "",
                  createdAt: "2027-03-20T14:00:00.000Z",
                  guestId: "gst_ind_wrong",
                  reversesEntryId: null,
                },
                {
                  id: "led_w2",
                  kind: "reversal",
                  reason: "guest",
                  amountSek: -85,
                  note: "Admin correction",
                  createdAt: "2027-03-20T15:00:00.000Z",
                  guestId: "gst_ind_wrong",
                  reversesEntryId: "led_w1",
                },
              ],
              netChargedSek: 0,
              why: "Covered by season pass (0 kr event fee).",
            },
          ],
        }),
      ),
    );

    if (isDesktopProject) await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/history?eventId=evt_restricted_guest");

    await expect(page.getByText("1 Attended · 1 Guest Event")).toBeVisible();
    await expect(page.getByText("Restricted Thursday Competitive")).toBeVisible();
    await expect(page.getByText("Guest Only")).toBeVisible();
    await expect(page.getByText("Guest billing record · Event roster is restricted")).toBeVisible();
    await expect(page.getByRole("link", { name: "Restricted Thursday Competitive" })).toHaveCount(
      0,
    );
    await expect(page.getByRole("link", { name: "Sunday Open Social" })).toBeVisible();

    await expectCleanA11yAndNoOverflow(page, "history-guest-only-375");
    await expectHistoryTouchTargets(page, "history-guest-only-375");
    await maybeShot(page, "01-history-guest-only-375.png", isDesktopProject);

    if (isDesktopProject) {
      await page.setViewportSize({ width: 320, height: 568 });
      await expectCleanA11yAndNoOverflow(page, "history-guest-only-320");
      await expectHistoryTouchTargets(page, "history-guest-only-320");
      await maybeShot(page, "02-history-guest-only-320.png", isDesktopProject);

      await page.setViewportSize({ width: 1280, height: 720 });
      await expectCleanA11yAndNoOverflow(page, "history-guest-only-1280");
      await expectHistoryTouchTargets(page, "history-guest-only-1280");
      await maybeShot(page, "03-history-guest-only-1280.png", isDesktopProject);
    }

    await page
      .getByRole("link", { name: /View in Money/i })
      .first()
      .click();
    await expect(page).toHaveURL(/\/money$/);
  });
});
