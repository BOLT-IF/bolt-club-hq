import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { settle } from "./a11y";

// WebKit's service worker bypasses page.route() once sw.js claims the client.
test.use({ serviceWorkers: "block" });

/** BULK_SCREENSHOTS=1 writes the reviewer PNGs to test-results/admin-bulk/. */
const SHOTS = process.env.BULK_SCREENSHOTS === "1";
async function shot(page: Page, info: TestInfo, name: string, fullPage = true) {
  // desktop (1280×800) and iPhone 14 (390×844); Android would overwrite the same files.
  if (!SHOTS || info.project.name === "Android") return;
  await settle(page);
  const path = `test-results/admin-bulk/${name}.png`;
  const viewport = page.viewportSize();
  if (!fullPage || !viewport) {
    await page.screenshot({ path });
    return;
  }
  // A fullPage capture paints fixed/sticky bars at their viewport spot mid-page. Growing the
  // viewport to the document height lets them rest where a user who scrolled to the end sees them.
  const height = await page.evaluate<number>("document.documentElement.scrollHeight");
  await page.setViewportSize({ width: viewport.width, height: Math.max(height, viewport.height) });
  await settle(page);
  await page.screenshot({ path });
  await page.setViewportSize(viewport);
}

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  status,
  contentType: "application/json",
  headers,
  body: JSON.stringify(body),
});

const member = (id: string, displayName: string, email: string, status = "active") => ({
  id,
  displayName,
  rosterName: displayName.split(" ")[0],
  email,
  role: id === "mem_admin" ? "admin" : "member",
  status,
  paymentRef: `BC-${id.slice(2).toUpperCase()}`,
  joinedAt: "2025-08-20T10:00:00.000Z",
  leftAt: null,
});

const MEMBERS = [
  member("mem_admin", "Ulrika Hedlund", "ulrika.hedlund@example.se"),
  member("m_anna", "Anna Berg", "anna.berg@example.se"),
  member("m_erik", "Erik Lindqvist", "erik.lindqvist@example.se"),
  member("m_sara", "Sara Nilsson", "sara.nilsson@example.se"),
  member("m_johan", "Johan Ek", "johan.ek@example.se"),
  member("m_maja", "Maja Holm", "maja.holm@example.se"),
  member("m_oskar", "Oskar Lund", "oskar.lund@example.se"),
  member("m_elin", "Elin Strand", "elin.strand@example.se"),
  member("m_karin", "Karin Sjöberg", "karin.sjoberg@example.se"),
  member("m_lars", "Lars Andersson", "lars.andersson@example.se", "inactive"),
  member("m_emma", "Emma Sjögren", "emma.sjogren@example.se"),
  member("m_mikael", "Mikael Forsberg", "mikael.forsberg@example.se"),
  member("m_ida", "Ida Wallin", "ida.wallin@example.se", "pending"),
  member("m_nils", "Nils Bergström", "nils.bergstrom@example.se"),
  member("m_linnea", "Linnea Dahl", "linnea.dahl@example.se"),
];

const CHARGE_ROWS = [
  "anna.berg@example.se;450;Fall 2026 court fees",
  "erik.lindqvist@example.se;450;Fall 2026 court fees",
  "sara.nilsson@example.se;450;Fall 2026 court fees",
  "johan.ek@example.se;650;Fall 2026 court fees – competition group",
  "maja.holm@example.se;450;Fall 2026 court fees",
  "oskar.lund@example.se;300;Fall 2026 court fees – junior",
  "elin.strand@example.se;450;Fall 2026 court fees",
  "karin.sjoberg@example.se;650;Fall 2026 court fees – competition group",
  "lars.andersson@example.se;450;Fall 2026 court fees",
  "EMMA.SJOGREN@EXAMPLE.SE;450;Fall 2026 court fees",
  "mikael.forsberg@example.se;450;Fall 2026 court fees",
  "ida.wallin@example.se;300;Fall 2026 court fees – junior",
  "nils.bergstrom@example.se;450;Fall 2026 court fees",
  "linnea.dahl@exmaple.se;450;Fall 2026 court fees",
];

/** Swedish Excel saves semicolons and a "Display Name"-style header; both are accepted. */
function chargesCsv(fixed: boolean): Buffer {
  const rows = CHARGE_ROWS.map((r) =>
    fixed ? r.replace("linnea.dahl@exmaple.se", "linnea.dahl@example.se") : r,
  );
  return Buffer.from(`\uFEFFEmail;Amount;Note\r\n${rows.join("\r\n")}\r\n`, "utf8");
}

async function mockAdmin(page: Page) {
  // The iPhone install prompt is covered elsewhere; here it would push the page below the fold.
  await page.addInitScript(() => {
    window.localStorage.setItem("bcq.install.dismissed", "1");
  });
  await page.route("**/api/v1/**", (route) => route.fulfill(reply(200, {})));
  await page.route("**/api/v1/config", (route) =>
    route.fulfill(
      reply(200, { flags: { events: true, money: true, inbox: true, polls: true, privacy: true } }),
    ),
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
  await page.route("**/api/v1/polls", (route) => route.fulfill(reply(200, { polls: [] })));
  await page.route("**/api/v1/admin/join-requests", (route) =>
    route.fulfill(reply(200, { requests: [] })),
  );
  await page.route("**/api/v1/admin/members", (route) =>
    route.fulfill(reply(200, { members: MEMBERS })),
  );
}

/** Charges succeed; Erik's was already charged by an earlier run, so the server replays it. */
async function mockAdjustments(page: Page): Promise<string[]> {
  const charged: string[] = [];
  await page.route("**/api/v1/admin/adjustments", async (route) => {
    const body = route.request().postDataJSON() as { memberId: string };
    charged.push(body.memberId);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const replayed = body.memberId === "m_erik";
    await route.fulfill(
      reply(
        201,
        { entryId: `led_${body.memberId}`, balanceSek: 450 },
        replayed ? { "Idempotent-Replayed": "true" } : {},
      ),
    );
  });
  return charged;
}

async function expectNoAxeViolations(page: Page, step: string) {
  await settle(page);
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(
    results.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`),
    `axe on ${step}`,
  ).toEqual([]);
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate<number>(
    "document.documentElement.scrollWidth - window.innerWidth",
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

test("desktop: upload, review an error, fix it, confirm and see results", async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, "Bulk Actions is a desktop tool; the narrow state is tested separately");
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockAdmin(page);
  const charged = await mockAdjustments(page);

  await page.goto("/admin");
  const hubRow = page.getByRole("link", { name: /Bulk Actions/ });
  await expect(hubRow).toHaveAttribute("href", "/admin/bulk");
  await shot(page, testInfo, "01-hub-desktop", false);

  await hubRow.click();
  await expect(page.getByRole("heading", { level: 1, name: "Bulk Actions" })).toBeVisible();
  await expect(page.getByRole("table", { name: "CSV columns for Import Members" })).toBeVisible();
  await expectNoAxeViolations(page, "upload (import)");
  await shot(page, testInfo, "02-upload-import");

  await page.getByRole("tab", { name: "Add Charges" }).click();
  await expect(page.getByRole("table", { name: "CSV columns for Add Charges" })).toBeVisible();
  await expectNoAxeViolations(page, "upload (charges)");
  await shot(page, testInfo, "03-upload-charges");

  await page.getByLabel("Choose File").setInputFiles({
    name: "hostterminen-2026.csv",
    mimeType: "text/csv",
    buffer: chargesCsv(false),
  });
  await expect(page.getByText("hostterminen-2026.csv")).toBeVisible();
  await expect(page.getByText("1 row needs fixing before you can continue.")).toBeVisible();
  await expect(page.getByRole("radio", { name: "Errors (1)" })).toBeChecked();
  await expect(page.getByText("No member has this email.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();
  await expectNoAxeViolations(page, "review with errors");
  await shot(page, testInfo, "04-review-errors");

  await page.getByLabel("Choose Another File").setInputFiles({
    name: "hostterminen-2026.csv",
    mimeType: "text/csv",
    buffer: chargesCsv(true),
  });
  await expect(page.getByText(/^Ready to charge 14 members 6\s400 kr in total\.$/)).toBeVisible();
  await expect(page.getByRole("radio", { name: "All (14)" })).toBeChecked();
  await expect(page.getByText("Inactive", { exact: true })).toBeVisible();
  await expect(page.getByText("Pending", { exact: true })).toBeVisible();
  await expectNoAxeViolations(page, "review ready");
  await expectNoHorizontalOverflow(page);
  await shot(page, testInfo, "05-review-ready");

  await page.getByRole("button", { name: /^Charge 6\s400 kr$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Charge 14 Members?" });
  await expect(dialog.getByText(/6\s400 kr in total/)).toBeVisible();
  expect(charged).toEqual([]);
  await expectNoAxeViolations(page, "confirm dialog");
  await shot(page, testInfo, "06-confirm", false);

  await dialog.getByRole("button", { name: "Charge Members" }).click();
  await expect(page.getByRole("heading", { name: "13 Members Charged" })).toBeVisible();
  expect(charged).toHaveLength(14);
  await expect(page.getByRole("cell", { name: "Already Charged" })).toBeVisible();
  await expect(page.getByRole("link", { name: "View Balances" })).toHaveClass(/bcq-btn--primary/);
  await expect(page.getByRole("radio", { name: "Already Charged (1)" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry Failed" })).toHaveCount(0);
  // Let the completion toast fade so it doesn't cover the table in the screenshot.
  await expect(page.locator(".bcq-toast")).toHaveCount(0, { timeout: 6000 });
  await expectNoAxeViolations(page, "results");
  await shot(page, testInfo, "07-results");
});

/** Spring intake: nine new players plus three already in the club (one with different casing). */
const IMPORT_CSV = [
  "Display Name,Email,Roster Name,Payment Ref",
  "Astrid Lindgren,astrid.lindgren@example.se,Astrid,",
  "Viktor Engström,viktor.engstrom@example.se,,BC-VIKTOR",
  "Anna Berg,anna.berg@example.se,,",
  "Freja Nyström,freja.nystrom@example.se,Freja N,",
  "Hugo Larsson,hugo.larsson@example.se,,",
  "Erik Lindqvist,Erik.Lindqvist@Example.se,,",
  "Wilma Söderberg,wilma.soderberg@example.se,Wilma,BC-WILMA",
  "Alvin Persson,alvin.persson@example.se,,",
  "Sara Nilsson,sara.nilsson@example.se,,",
  "Ebba Gustafsson,ebba.gustafsson@example.se,Ebba G,",
  "Theo Axelsson,theo.axelsson@example.se,,",
  "Selma Björk,selma.bjork@example.se,Selma,",
].join("\r\n");

test("desktop: import members with a mix of new and existing rows", async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, "Bulk Actions is a desktop tool; the narrow state is tested separately");
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockAdmin(page);
  const sent: { rows: Array<{ email: string; openingBalanceSek: number }> } = { rows: [] };
  await page.route("**/api/v1/admin/members/import", async (route) => {
    const body = route.request().postDataJSON() as typeof sent;
    sent.rows = body.rows;
    const rows = body.rows;
    await route.fulfill(
      reply(200, {
        createdMembers: rows.length,
        existingMembers: 0,
        openingEntriesCreated: 0,
        results: rows.map((r, row) => ({
          row,
          memberId: `m_new${String(row)}`,
          email: r.email,
          memberAction: "created",
          openingBalanceSek: 0,
          openingEntryId: null,
        })),
      }),
    );
  });

  await page.goto("/admin/bulk");
  await expect(page.getByRole("tab", { name: "Import Members" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByLabel("Choose File").setInputFiles({
    name: "vårintag-2027.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(IMPORT_CSV, "utf8"),
  });
  await expect(page.getByText("Ready to import 9 new members.")).toBeVisible();
  await expect(page.getByRole("radio", { name: "Already Members (3)" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "Already a Member" })).toHaveCount(3);
  await expectNoAxeViolations(page, "import review");
  await shot(page, testInfo, "10-review-import");

  await page.getByRole("button", { name: "Import 9 Members" }).click();
  const dialog = page.getByRole("dialog", { name: "Import 9 Members?" });
  await expect(dialog.getByText(/3 existing members are left unchanged/)).toBeVisible();
  await dialog.getByRole("button", { name: "Import" }).click();

  await expect(page.getByRole("heading", { name: "9 Members Imported" })).toBeVisible();
  expect(sent.rows).toHaveLength(9);
  expect(sent.rows.every((r) => r.openingBalanceSek === 0)).toBe(true);
  await expect(page.getByRole("radio", { name: "Already Members (3)" })).toBeVisible();
  await expect(page.getByRole("link", { name: "View Members" })).toHaveClass(/bcq-btn--primary/);
  await expect(page.locator(".bcq-toast")).toHaveCount(0, { timeout: 6000 });
  await expectNoAxeViolations(page, "import results");
  await shot(page, testInfo, "11-results-import");
});

test("phone: hub row says Open on a computer and the page shows the narrow state", async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(!isMobile, "narrow-screen state only");
  await mockAdmin(page);

  await page.goto("/admin");
  const row = page.getByRole("link", { name: /Bulk Actions/ });
  await expect(row).toHaveAttribute("aria-disabled", "true");
  await expect(row).not.toHaveAttribute("href");
  await expect(row.getByText("Open on a computer")).toBeVisible();
  await expectNoAxeViolations(page, "mobile hub");
  await expectNoHorizontalOverflow(page);
  await shot(page, testInfo, "08-mobile-hub", false);

  await page.goto("/admin/bulk");
  await expect(page.getByRole("heading", { name: "Open on a Computer" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy Link to Bulk Actions" })).toBeVisible();
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await expectNoAxeViolations(page, "mobile page");
  await expectNoHorizontalOverflow(page);
  await shot(page, testInfo, "09-mobile-page", false);
});
