import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { settle } from "./a11y";

// WebKit's service worker bypasses Playwright page.route() once sw.js claims the client.
test.use({ serviceWorkers: "block" });

const reply = (status: number, body: unknown) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

async function setupConfig(page: Page) {
  await page.route("**/api/v1/config", (route) =>
    route.fulfill(reply(200, { flags: { events: true, money: true, inbox: true } })),
  );
  await page.route("**/api/v1/notifications", (route) =>
    route.fulfill(reply(200, { items: [], unreadCount: 0 })),
  );
}

test("member submits a payment claim and sees rejected reason in their list", async ({ page }) => {
  await setupConfig(page);
  const claims: Array<{
    id: string;
    memberId: string;
    amountSek: number;
    paidOn: string;
    note: string | null;
    status: string;
    decidedAt: string | null;
    rejectReason: string | null;
  }> = [
    {
      id: "clm_prev",
      memberId: "mem_1",
      amountSek: 120,
      paidOn: "2026-11-10",
      note: null,
      status: "rejected",
      decidedAt: "2026-11-11T10:00:00Z",
      rejectReason: "No transfer found",
    },
  ];
  let idempotencyKey: string | null = null;

  await page.route("**/api/v1/me/payment-claims", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill(reply(200, { claims }));
    }
    idempotencyKey = route.request().headers()["idempotency-key"] ?? null;
    const body = route.request().postDataJSON() as {
      amountSek: number;
      paidOn: string;
      note?: string;
    };
    const created = {
      id: "clm_new",
      memberId: "mem_1",
      amountSek: body.amountSek,
      paidOn: body.paidOn,
      note: body.note ?? null,
      status: "pending",
      decidedAt: null,
      rejectReason: null,
    };
    claims.unshift(created);
    return route.fulfill(reply(201, created));
  });

  await page.goto("/money/claims");
  await page.getByRole("button", { name: /Past Claims \(1\)/i }).click();
  await expect(page.getByText("No transfer found")).toBeVisible();

  await page.getByLabel("Amount (kr)").fill("300");
  await page.getByLabel("Date Paid").fill("2026-11-20");
  await page.getByLabel("Note (Optional)").fill("Swish");
  await page.getByRole("button", { name: "Submit Claim" }).click();

  await expect(page.getByText("300 kr")).toBeVisible();
  expect(idempotencyKey).toBeTruthy();

  await expect(page.locator(".bcq-toast").last()).toHaveCSS("opacity", "1");
  await settle(page);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});

test("admin confirms a member claim, rejects another with reason, and cannot decide own claim", async ({
  page,
}) => {
  await setupConfig(page);
  let queue = [
    {
      id: "clm_bo",
      memberId: "mem_bo",
      amountSek: 240,
      paidOn: "2027-02-20",
      note: "Swish",
      status: "pending",
      decidedAt: null,
      rejectReason: null,
      displayName: "Bo Berg",
      paymentRef: "BOLT-BO",
      balanceSek: 240,
      isOwn: false,
    },
    {
      id: "clm_cy",
      memberId: "mem_cy",
      amountSek: 150,
      paidOn: "2027-02-21",
      note: null,
      status: "pending",
      decidedAt: null,
      rejectReason: null,
      displayName: "Cy Dahl",
      paymentRef: "BOLT-CY",
      balanceSek: 150,
      isOwn: false,
    },
    {
      id: "clm_own",
      memberId: "mem_ada",
      amountSek: 90,
      paidOn: "2027-02-22",
      note: null,
      status: "pending",
      decidedAt: null,
      rejectReason: null,
      displayName: "Ada Admin",
      paymentRef: "BOLT-ADA",
      balanceSek: 90,
      isOwn: true,
    },
  ];
  let confirmKey: string | null = null;
  let rejectKey: string | null = null;

  await page.route("**/api/v1/admin/payment-claims", (route) =>
    route.fulfill(reply(200, { claims: queue })),
  );
  await page.route("**/api/v1/admin/payment-claims/clm_bo/confirm", (route) => {
    confirmKey = route.request().headers()["idempotency-key"] ?? null;
    queue = queue.filter((c) => c.id !== "clm_bo");
    return route.fulfill(reply(200, { claimId: "clm_bo", status: "confirmed", entryId: "led_1" }));
  });
  await page.route("**/api/v1/admin/payment-claims/clm_cy/reject", (route) => {
    rejectKey = route.request().headers()["idempotency-key"] ?? null;
    queue = queue.filter((c) => c.id !== "clm_cy");
    return route.fulfill(reply(200, { claimId: "clm_cy", status: "rejected" }));
  });

  await page.goto("/admin/money/claims");
  const list = page.getByRole("list", { name: "Pending payment claims" });
  await expect(list.getByRole("listitem")).toHaveCount(3);

  const ownRow = list.getByRole("listitem").filter({ hasText: "Ada Admin" });
  await expect(ownRow).toContainText("Your claim");
  await expect(ownRow.getByRole("button", { name: /confirm/i })).toBeDisabled();
  await expect(ownRow.getByRole("button", { name: /reject/i })).toBeDisabled();

  await page.getByRole("button", { name: /confirm Bo Berg/i }).click();
  await expect(list.getByRole("listitem")).toHaveCount(2);
  expect(confirmKey).toBeTruthy();

  await page.getByRole("button", { name: /reject Cy Dahl/i }).click();
  await page.getByLabel("Reason").fill("Wrong reference");
  await page.getByRole("button", { name: "Reject Claim" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  expect(rejectKey).toBeTruthy();

  await expect(page.locator(".bcq-toast").last()).toHaveCSS("opacity", "1");
  await settle(page);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});

test("admin navigates from claims queue to member ledger, reviews pending claims inline, and sees payment guardrail", async ({
  page,
}) => {
  await setupConfig(page);
  let pendingClaims = [
    {
      id: "clm_bo_dup",
      memberId: "mem_bo",
      amountSek: 100,
      paidOn: "2027-02-19",
      note: "Duplicate entry",
      status: "pending" as const,
      isOwn: false,
    },
    {
      id: "clm_bo_ok",
      memberId: "mem_bo",
      amountSek: 240,
      paidOn: "2027-02-20",
      note: "Swish",
      status: "pending" as const,
      isOwn: false,
    },
  ];
  let settled = false;
  let confirmKey: string | null = null;
  let rejectKey: string | null = null;

  await page.route("**/api/v1/admin/payment-claims", (route) =>
    route.fulfill(
      reply(200, {
        claims: [
          {
            id: "clm_bo_ok",
            memberId: "mem_bo",
            amountSek: 240,
            paidOn: "2027-02-20",
            note: "Swish",
            status: "pending",
            decidedAt: null,
            rejectReason: null,
            displayName: "Bo Berg",
            paymentRef: "BOLT-BO",
            balanceSek: 240,
            isOwn: false,
          },
        ],
      }),
    ),
  );
  await page.route("**/api/v1/admin/balances/mem_bo", (route) =>
    route.fulfill(
      reply(200, {
        member: { id: "mem_bo", displayName: "Bo Berg", paymentRef: "BOLT-BO", status: "active" },
        balanceSek: settled ? 0 : 240,
        owedSek: settled ? 0 : 240,
        creditSek: 0,
        pendingClaims,
        items: settled
          ? [
              {
                id: "led_c1",
                kind: "charge",
                reason: "adhoc",
                amountSek: 240,
                status: "paid",
                allocatedSek: 240,
                outstandingSek: 0,
                note: "",
                createdAt: "2027-02-10T10:00:00.000Z",
                reversesEntryId: null,
                eventTitle: "Thursday XD",
                eventStartsAt: "2027-02-12T18:00:00.000Z",
                waivable: false,
                reversible: false,
              },
              {
                id: "led_p1",
                kind: "payment",
                reason: "payment",
                amountSek: -240,
                status: "applied",
                allocatedSek: 240,
                outstandingSek: 0,
                note: "Swish",
                createdAt: "2027-02-20T10:00:00.000Z",
                reversesEntryId: null,
                eventTitle: null,
                eventStartsAt: null,
                waivable: false,
                reversible: true,
              },
            ]
          : [
              {
                id: "led_c1",
                kind: "charge",
                reason: "adhoc",
                amountSek: 240,
                status: "unpaid",
                allocatedSek: 0,
                outstandingSek: 240,
                note: "",
                createdAt: "2027-02-10T10:00:00.000Z",
                reversesEntryId: null,
                eventTitle: "Thursday XD",
                eventStartsAt: "2027-02-12T18:00:00.000Z",
                waivable: true,
                reversible: true,
              },
            ],
      }),
    ),
  );
  await page.route("**/api/v1/admin/payment-claims/clm_bo_dup/reject", (route) => {
    rejectKey = route.request().headers()["idempotency-key"] ?? null;
    pendingClaims = pendingClaims.filter((c) => c.id !== "clm_bo_dup");
    return route.fulfill(reply(200, { claimId: "clm_bo_dup", status: "rejected" }));
  });
  await page.route("**/api/v1/admin/payment-claims/clm_bo_ok/confirm", (route) => {
    confirmKey = route.request().headers()["idempotency-key"] ?? null;
    pendingClaims = pendingClaims.filter((c) => c.id !== "clm_bo_ok");
    settled = true;
    return route.fulfill(
      reply(200, { claimId: "clm_bo_ok", status: "confirmed", entryId: "led_p1" }),
    );
  });

  await page.goto("/admin/money/claims");
  await page.getByRole("link", { name: "Bo Berg" }).click();
  await expect(page).toHaveURL(/\/admin\/money\/members\/mem_bo$/);

  await expect(page.getByRole("heading", { name: "Pending Claims (2)" })).toBeVisible();
  await expect(
    page.getByText("Reported by member — not included in balance until confirmed."),
  ).toBeVisible();
  const pendingList = page.getByRole("list", { name: "Pending payment claims" });
  await expect(pendingList.getByRole("listitem")).toHaveCount(2);

  // Accessibility check while pending claims section is rendered
  await settle(page);
  const pendingAxe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const pendingSerious = pendingAxe.violations.filter(
    (v) => v.impact === "serious" || v.impact === "critical",
  );
  expect(pendingSerious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  // Soft guardrail inside Record Payment sheet
  await page.getByRole("button", { name: "Record Payment" }).click();
  const sheet = page.getByRole("dialog", { name: "Record payment for Bo Berg" });
  await expect(sheet.getByRole("note")).toHaveText(
    "2 pending claims (340 kr total) on file — confirm them instead if this is the same payment.",
  );
  await sheet.getByRole("button", { name: "Close" }).click();

  // Reject one claim with reason
  await page.getByRole("button", { name: "Reject Bo Berg 100 kr" }).click();
  await page.getByLabel("Reason").fill("Duplicate claim");
  await page.getByRole("button", { name: "Reject Claim" }).click();
  await expect(page.getByRole("heading", { name: "Pending Claims (1)" })).toBeVisible();
  expect(rejectKey).toBeTruthy();

  // Confirm the remaining claim and verify balance & UI update
  await page.getByRole("button", { name: "Confirm Bo Berg 240 kr" }).click();
  await expect(page.getByRole("heading", { name: /Pending Claims/i })).toHaveCount(0);
  await expect(page.getByText("Settled")).toBeVisible();
  await expect(page.getByText("Payment · -240 kr")).toBeVisible();
  expect(confirmKey).toBeTruthy();

  await expect(page.locator(".bcq-toast").last()).toHaveCSS("opacity", "1");
  await settle(page);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});
