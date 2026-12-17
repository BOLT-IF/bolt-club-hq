import { expect, test, type Page } from "@playwright/test";
import { settle } from "./a11y";

test.use({ serviceWorkers: "block" });

const RECEIPT = {
  orgName: "BOLT Idrottsförening",
  orgNr: "802552-8749",
  addressLine1: "Krögers Promenad 1",
  addressLine2: "Sollentuna 191 37",
  email: "styrelsen.boltif@gmail.com",
  reference: "Ashok Bommisetti",
};

const SETTINGS = {
  clubName: "BOLT IF",
  bank: null,
  paymentInstructions: null,
  quietHours: { start: "22:00", end: "08:00" },
  autoPromoteCutoffMin: 180,
  clubFeeFallSek: 160,
  clubFeeSpringSek: 85,
  defaults: {},
  accountCodes: {},
  rosterAppUrl: null,
  receipt: RECEIPT,
};

const reply = (status: number, body: unknown) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

async function mockApi(page: Page, puts: unknown[]) {
  await page.route("**/api/v1/**", (route) => route.fulfill(reply(200, {})));
  await page.route("**/api/v1/config", (route) =>
    route.fulfill(reply(200, { flags: { events: true, money: true, inbox: true } })),
  );
  await page.route("**/api/v1/me", (route) =>
    route.fulfill(
      reply(200, {
        id: "mem_admin",
        displayName: "Ulrika Hedlund",
        role: "admin",
        status: "active",
        paymentRef: "BC-ADMIN",
        seriesIds: [],
      }),
    ),
  );
  await page.route("**/api/v1/notifications", (route) =>
    route.fulfill(reply(200, { items: [], unreadCount: 0 })),
  );
  await page.route("**/api/v1/admin/settings", (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as unknown;
      puts.push(body);
      return route.fulfill(reply(200, body));
    }
    return route.fulfill(reply(200, SETTINGS));
  });
}

test("receipt details section renders, saves, and is screenshotted", async ({ page }, info) => {
  const puts: unknown[] = [];
  if (info.project.name === "iPhone") await page.setViewportSize({ width: 375, height: 812 });
  await mockApi(page, puts);
  await page.goto("/admin/settings");

  const heading = page.getByRole("heading", { name: "Receipt Details" });
  await expect(heading).toBeVisible();
  await expect(page.getByLabel("Org. Number")).toHaveValue("802552-8749");
  await heading.scrollIntoViewIfNeeded();
  await settle(page);

  const card = page.locator("section[aria-labelledby='settings-sec-receipt']");
  await card.screenshot({ path: `test-results/s12.2/receipt-${info.project.name}.png` });

  await page.getByLabel("Our Reference").fill("Kim Ek");
  await page.getByRole("button", { name: "Save Settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  expect((puts[0] as { receipt: { reference: string } }).receipt.reference).toBe("Kim Ek");
});
