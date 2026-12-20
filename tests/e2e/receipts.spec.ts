import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Download, type Page } from "@playwright/test";
import type {
  AdminReceiptView,
  ReceiptLine,
  ReceiptListItem,
  ReceiptPeriodOption,
  ReceiptPreview,
  ReceiptRecipient,
  ReceiptSnapshot,
} from "../../src/domain/receipts/types";
import { settle } from "./a11y";

// Block the service worker so WebKit/iPhone does not bypass page.route() after clients.claim().
test.use({ serviceWorkers: "block" });

/**
 * S12.9: End-to-end Playwright suite for Receipts (Kvitto) across Desktop, iPhone/WebKit, and
 * Android. Follows the repo's tests/e2e/ convention (CI's e2e-tests job runs wrangler dev with
 * ENV=prod, so X-Test-Now/X-Test-Identity are disabled): the API is backed by a deterministic
 * in-memory state machine (no click-through ledger setup), while the browser loads the real
 * /receipts/v2/ fonts & logo and draws real PDF bytes with pdf-lib + fontkit.
 */

const RECIPIENT: ReceiptRecipient = {
  orgName: "BOLT Idrottsförening",
  orgNr: "802552-8749",
  addressLine1: "Krögers Promenad 1",
  addressLine2: "Sollentuna 191 37",
  email: "styrelsen.boltif@gmail.com",
  reference: "Ashok Bommisetti",
};

const ISSUED_ON = "2027-03-10";
const PERIOD_KEY = "2027";
const PERIOD_LABEL = "2027";
const MEMBER_ID = "mem_ada";
const MEMBER_NAME = "Ada Lovelace";
const ADMIN_ID = "mem_admin";
const ADMIN_NAME = "Ulrika Hedlund";

const SEED_LINES: readonly ReceiptLine[] = [
  { description: "Thursday XD (1 session)", unitPriceSek: 120, quantity: 1, sumSek: 120 },
  { description: "Spring Membership 2027", unitPriceSek: 160, quantity: 1, sumSek: 160 },
];
const SEED_TOTAL = 280;

const reply = (status: number, body: unknown) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

interface StoredReceipt {
  id: string;
  number: string;
  issuedOn: string;
  periodKind: "calendar_year";
  periodKey: string;
  periodLabel: string;
  payer: { name: string; address: string | null; personnummer: string | null };
  recipient: ReceiptRecipient;
  lines: ReceiptLine[];
  totalSek: number;
  layoutVersion: number;
  status: "active" | "replaced" | "voided";
  memberId: string;
  memberName: string;
  issuedByName: string;
  replacedById: string | null;
  replacedByNumber: string | null;
  voidReason: string | null;
  needsReview: boolean;
}

class FakeReceiptsStore {
  private seq = 0;
  readonly receipts: StoredReceipt[] = [];
  role: "member" | "admin" = "member";
  readonly issuedKeys: string[] = [];

  private activeForPeriod(): StoredReceipt | undefined {
    return this.receipts.find((r) => r.status === "active" && r.periodKey === PERIOD_KEY);
  }

  periods(): ReceiptPeriodOption[] {
    const active = this.activeForPeriod();
    return [
      {
        ref: { kind: "calendar_year", key: PERIOD_KEY },
        label: PERIOD_LABEL,
        availableCount: active ? 0 : SEED_LINES.length,
        availableSek: active ? 0 : SEED_TOTAL,
        alreadyOnReceipts: active ? [{ number: active.number, count: SEED_LINES.length }] : [],
        excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
      },
    ];
  }

  preview(): ReceiptPreview | null {
    if (this.activeForPeriod()) return null;
    return {
      ref: { kind: "calendar_year", key: PERIOD_KEY },
      periodLabel: PERIOD_LABEL,
      lines: SEED_LINES.map((line) => ({ ...line })),
      totalSek: SEED_TOTAL,
      previewHash: "hash_2027_v1",
      alreadyOnReceipts: [],
      excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
      payerDefaults: { name: MEMBER_NAME },
    };
  }

  issue(body: {
    payer: { name?: string; address: string | null; personnummer: string | null };
    lineDescriptions?: string[];
  }): ReceiptSnapshot {
    this.seq += 1;
    const number = `2027${String(this.seq).padStart(4, "0")}`;
    const lines: ReceiptLine[] = SEED_LINES.map((line, i) => ({
      ...line,
      description: body.lineDescriptions?.[i] ?? line.description,
    }));
    const stored: StoredReceipt = {
      id: `rcp_${String(this.seq)}`,
      number,
      issuedOn: ISSUED_ON,
      periodKind: "calendar_year",
      periodKey: PERIOD_KEY,
      periodLabel: PERIOD_LABEL,
      payer: {
        name: body.payer.name ?? MEMBER_NAME,
        address: body.payer.address,
        personnummer: body.payer.personnummer,
      },
      recipient: RECIPIENT,
      lines,
      totalSek: SEED_TOTAL,
      layoutVersion: 2,
      status: "active",
      memberId: MEMBER_ID,
      memberName: MEMBER_NAME,
      issuedByName: this.role === "admin" ? ADMIN_NAME : MEMBER_NAME,
      replacedById: null,
      replacedByNumber: null,
      voidReason: null,
      needsReview: false,
    };
    this.receipts.unshift(stored);
    return toSnapshot(stored);
  }

  voidReceipt(id: string, reason: string): boolean {
    const target = this.receipts.find((r) => r.id === id);
    if (!target || target.status !== "active") return false;
    target.status = "voided";
    target.voidReason = reason;
    return true;
  }

  listItems(): ReceiptListItem[] {
    return this.receipts.map((r) => ({
      id: r.id,
      number: r.number,
      periodLabel: r.periodLabel,
      periodKind: r.periodKind,
      issuedOn: r.issuedOn,
      totalSek: r.totalSek,
      status: r.status,
      needsReview: r.needsReview,
      memberId: r.memberId,
      memberName: r.memberName,
      replacedById: r.replacedById,
      replacedByNumber: r.replacedByNumber,
      voidReason: r.voidReason,
    }));
  }

  adminView(id: string): AdminReceiptView | null {
    const r = this.receipts.find((item) => item.id === id);
    if (!r) return null;
    return {
      id: r.id,
      number: r.number,
      issuedOn: r.issuedOn,
      periodLabel: r.periodLabel,
      payer: r.payer,
      recipient: r.recipient,
      lines: r.lines,
      totalSek: r.totalSek,
      layoutVersion: r.layoutVersion,
      status: r.status,
      memberId: r.memberId,
      memberName: r.memberName,
      issuedByName: r.issuedByName,
      replacedById: r.replacedById,
      replacedByNumber: r.replacedByNumber,
      voidReason: r.voidReason,
      needsReview: r.needsReview,
      stateHash: r.status === "active" ? "state_hash_1" : null,
      reviewDetail: [],
    };
  }
}

function toSnapshot(r: StoredReceipt): ReceiptSnapshot {
  return {
    id: r.id,
    number: r.number,
    issuedOn: r.issuedOn,
    periodLabel: r.periodLabel,
    payer: r.payer,
    recipient: r.recipient,
    lines: r.lines,
    totalSek: r.totalSek,
    layoutVersion: r.layoutVersion,
    status: "active",
  };
}

async function expectNoAxeViolations(page: Page, routeLabel: string) {
  await settle(page);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(
    serious.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`),
    `axe on ${routeLabel}`,
  ).toEqual([]);
}

async function readDownloadBytes(download: Download): Promise<Buffer> {
  const path = await download.path();
  return readFile(path);
}

async function installMocks(page: Page, store: FakeReceiptsStore, unmocked: string[]) {
  await page.addInitScript(() => {
    window.localStorage.setItem("bcq.install.dismissed", "1");
    window.localStorage.removeItem("bcq.receipt-payer.v1");
  });

  // Catch-all registered first (Playwright evaluates routes in reverse order).
  await page.route("**/api/v1/**", (route) => {
    unmocked.push(`${route.request().method()} ${route.request().url()}`);
    return route.abort();
  });

  await page.route("**/api/v1/config", (route) =>
    route.fulfill(
      reply(200, {
        flags: { events: true, money: true, inbox: true, polls: true, receipts: true },
      }),
    ),
  );
  await page.route("**/api/v1/notifications", (route) =>
    route.fulfill(reply(200, { items: [], unreadCount: 0 })),
  );
  await page.route("**/api/v1/me", (route) =>
    route.fulfill(
      reply(
        200,
        store.role === "admin"
          ? {
              id: ADMIN_ID,
              displayName: ADMIN_NAME,
              role: "admin",
              status: "active",
              paymentRef: "BC-ADMIN",
              seriesIds: [],
            }
          : {
              id: MEMBER_ID,
              displayName: MEMBER_NAME,
              role: "member",
              status: "active",
              paymentRef: "BC-ADA",
              seriesIds: [],
            },
      ),
    ),
  );

  // Member receipts endpoints (register specific routes after parameterized :id regex,
  // since Playwright evaluates routes in reverse order).
  await page.route(/\/api\/v1\/me\/receipts\/(?!periods$|preview(?:\?|$))[^/?]+$/, (route) => {
    const id = route.request().url().split("/").pop() ?? "";
    const found = store.receipts.find((r) => r.id === id);
    if (!found) return route.fulfill(reply(404, { error: "receipt_not_found" }));
    if (found.status !== "active") {
      return route.fulfill(
        reply(410, {
          error: "receipt_not_active",
          status: found.status,
          replacedById: found.replacedById,
          replacedByNumber: found.replacedByNumber,
          voidReason: found.voidReason,
        }),
      );
    }
    return route.fulfill(reply(200, toSnapshot(found)));
  });
  await page.route("**/api/v1/me/receipts/periods", (route) =>
    route.fulfill(reply(200, { periods: store.periods() })),
  );
  await page.route("**/api/v1/me/receipts/preview?*", (route) => {
    const preview = store.preview();
    if (!preview) return route.fulfill(reply(409, { error: "nothing_to_receipt" }));
    return route.fulfill(reply(200, preview));
  });
  await page.route("**/api/v1/me/receipts", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill(reply(200, { receipts: store.listItems() }));
    }
    const key = route.request().headers()["idempotency-key"];
    if (key) store.issuedKeys.push(key);
    const body = route.request().postDataJSON() as {
      payer: { name?: string; address: string | null; personnummer: string | null };
      lineDescriptions?: string[];
    };
    const snapshot = store.issue(body);
    return route.fulfill(reply(201, snapshot));
  });

  // Admin receipts endpoints
  await page.route(/\/api\/v1\/admin\/receipts(\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const status = url.searchParams.get("status") ?? "all";
    const items = store.listItems().filter((item) => {
      if (status === "needs_review") return item.needsReview;
      if (status === "all") return true;
      return item.status === status;
    });
    return route.fulfill(reply(200, { receipts: items, needsReviewCount: 0 }));
  });
  await page.route(/\/api\/v1\/admin\/receipts\/[^/?]+$/, (route) => {
    const id = route.request().url().split("/").pop() ?? "";
    const view = store.adminView(id);
    if (!view) return route.fulfill(reply(404, { error: "receipt_not_found" }));
    return route.fulfill(reply(200, view));
  });
  await page.route(/\/api\/v1\/admin\/receipts\/[^/?]+\/void$/, async (route) => {
    const parts = route.request().url().split("/");
    const id = parts[parts.length - 2] ?? "";
    const body = route.request().postDataJSON() as { reason: string };
    const ok = store.voidReceipt(id, body.reason);
    if (!ok) return route.fulfill(reply(409, { error: "not_active" }));
    return route.fulfill(reply(200, { status: "voided" }));
  });

  // Bulk receipts dependencies
  await page.route("**/api/v1/terms", (route) =>
    route.fulfill(
      reply(200, {
        terms: [
          {
            id: "term_vt27",
            season: "spring",
            year: 2027,
            clubYear: 2026,
            startsOn: "2027-01-11",
            endsOn: "2027-05-30",
          },
        ],
      }),
    ),
  );
  await page.route("**/api/v1/admin/members*", (route) =>
    route.fulfill(
      reply(200, {
        members: [
          {
            id: MEMBER_ID,
            displayName: MEMBER_NAME,
            email: "ada@example.com",
            status: "active",
            role: "member",
          },
        ],
      }),
    ),
  );
}

test("member issues a calendar-year receipt, downloads a valid PDF, and /money/receipts passes axe", async ({
  page,
}) => {
  const store = new FakeReceiptsStore();
  const unmocked: string[] = [];
  await installMocks(page, store, unmocked);

  await page.goto("/money/receipts");
  await expect(page.getByRole("heading", { level: 1, name: "Receipts" })).toBeVisible();
  await expect(page.getByText("2 items · 280 kr ready")).toBeVisible();
  await expectNoAxeViolations(page, "/money/receipts");

  await page.getByRole("button", { name: /2027.*2 items · 280 kr ready/i }).click();
  await expect(page.getByRole("dialog", { name: "Receipt for 2027" })).toBeVisible();
  await page.getByRole("button", { name: "Issue Receipt" }).click();

  expect(store.issuedKeys).toHaveLength(1);
  expect(store.issuedKeys[0]).toBeTruthy();

  await expect(page.getByRole("dialog", { name: "Receipt 20270001" })).toBeVisible();
  const saveButton = page.getByRole("button", { name: /^(Save|Download) PDF$/ });
  await expect(saveButton).toBeEnabled({ timeout: 20_000 });

  const [download] = await Promise.all([page.waitForEvent("download"), saveButton.click()]);
  expect(download.suggestedFilename()).toBe("kvitto-20270001-Ada-Lovelace.pdf");

  const bytes = await readDownloadBytes(download);
  expect(bytes.byteLength).toBeGreaterThan(1000);
  expect(bytes.subarray(0, 4).toString("ascii")).toBe("%PDF");

  expect(unmocked).toEqual([]);
});

test("admin voids a receipt, member sees Voided with no Save button, and freed items return to preview", async ({
  page,
}) => {
  const store = new FakeReceiptsStore();
  // Seed the ledger state deterministically: one active receipt already issued on the 2027 items.
  store.issue({
    payer: { name: MEMBER_NAME, address: null, personnummer: null },
    lineDescriptions: SEED_LINES.map((l) => l.description),
  });
  store.role = "admin";

  const unmocked: string[] = [];
  await installMocks(page, store, unmocked);

  await page.goto("/admin/money/receipts");
  await expect(page.getByRole("heading", { level: 1, name: "Receipts" })).toBeVisible();
  await expect(page.getByRole("button", { name: /20270001/ })).toBeVisible();
  await expectNoAxeViolations(page, "/admin/money/receipts");

  await page.getByRole("button", { name: /20270001/ }).click();
  await expect(page.getByRole("dialog", { name: "Receipt 20270001" })).toBeVisible();
  await page.getByRole("button", { name: "Receipt actions" }).click();
  await page.getByRole("button", { name: "Void Receipt" }).click();

  await expect(page.getByRole("dialog", { name: "Void receipt 20270001?" })).toBeVisible();
  await page.getByLabel("Reason").fill("Wrong payer name");
  await page.getByRole("button", { name: "Void Receipt" }).click();

  await expect(page.getByText("Voided: Wrong payer name").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Save|Download) PDF$/ })).toHaveCount(0);

  // Switch to member view and confirm status-only voided row + freed items back in the statement.
  store.role = "member";
  await page.goto("/money/receipts");
  await expect(page.getByText("2 items · 280 kr ready")).toBeVisible();

  await page.getByRole("button", { name: /Past Receipts \(1\)/i }).click();
  await expect(page.getByText("20270001")).toBeVisible();
  await expect(page.getByText("Voided", { exact: true })).toBeVisible();
  await expect(page.getByText("Voided: Wrong payer name")).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Save|Download) PDF$/ })).toHaveCount(0);

  await page.getByRole("button", { name: /2027.*2 items · 280 kr ready/i }).click();
  const sheet = page.getByRole("dialog", { name: "Receipt for 2027" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText("Thursday XD (1 session)")).toBeVisible();
  await expect(sheet.getByText("Spring Membership 2027")).toBeVisible();
  await expect(sheet.getByLabel("Name")).toHaveCount(0);
  await expect(sheet.getByLabel("Line 1 Description")).toHaveCount(0);
  await expect(sheet.getByText("280 kr")).toBeVisible();

  expect(unmocked).toEqual([]);
});

test("admin bulk receipts route renders cleanly and passes axe", async ({ page }, info) => {
  const store = new FakeReceiptsStore();
  store.role = "admin";
  const unmocked: string[] = [];
  await installMocks(page, store, unmocked);

  await page.goto("/admin/money/receipts/bulk");
  if (info.project.name === "desktop") {
    await expect(page.getByRole("heading", { level: 1, name: "Bulk Receipts" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Period" })).toHaveValue("term_vt27");
  } else {
    await expect(page.getByText("Open on a Computer")).toBeVisible();
  }
  await expectNoAxeViolations(page, "/admin/money/receipts/bulk");
  expect(unmocked).toEqual([]);
});
