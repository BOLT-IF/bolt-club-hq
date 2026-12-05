import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, extname } from "node:path";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * I4 offline/ops probes (docs/qa/WHITEBOX-PLAN-v2.md §4 I4). Observation-only: every probe
 * records what it saw into test-results/qa-offline-ops/offline-ops-results.jsonl and prints a
 * `PROBE|…` line; hard assertions are limited to "the probe itself ran".
 *
 * Setup: runs against an already running `wrangler dev` (ENV=test) on E2E_BASE_URL, with the
 * service worker ALLOWED (this overrides tests/qa/playwright.local.config.ts, which blocks it).
 * The persona is the Clerk id `qa_p2_member` (X-Test-Identity takes `member.clerk_user_id`,
 * not the `qa-p2-member` row id).
 * The update-flow probe serves dist/client from its own throw-away Node server (ephemeral
 * port) so the SW script can be byte-bumped without touching dist/ or the shared wrangler.
 */
test.use({ serviceWorkers: "allow" });

// tsconfig.worker.json has no DOM lib; these types cover only what page.evaluate callbacks touch.
declare const navigator: {
  serviceWorker: {
    controller: { scriptURL: string; postMessage(message: unknown): void } | null;
    getRegistration(): Promise<
      | {
          active: { scriptURL: string; state: string } | null;
          waiting: unknown;
          installing: unknown;
          update(): Promise<unknown>;
        }
      | undefined
    >;
    dispatchEvent(event: unknown): boolean;
  };
};
declare const caches: {
  keys(): Promise<string[]>;
  open(name: string): Promise<{ keys(): Promise<{ url: string }[]> }>;
};
declare const MessageEvent: new (type: string, init: { data: unknown }) => unknown;

const PERSONA = process.env.QA_PERSONA ?? "qa_p2_member";
const RESULTS = join(process.cwd(), "test-results", "qa-offline-ops", "offline-ops-results.jsonl");

function record(kind: string, project: string, payload: Record<string, unknown>): void {
  mkdirSync(join(process.cwd(), "test-results", "qa-offline-ops"), { recursive: true });
  const line = JSON.stringify({ kind, project, ...payload });
  appendFileSync(RESULTS, `${line}\n`);
  console.log(`PROBE|${line}`);
}

type ApiMode = "identity" | "abort" | "http500" | "hang";

/** One page.route on /api/v1/** whose behaviour is switched at runtime. */
async function installApiRoute(
  page: Page,
  state: { mode: ApiMode },
  seen: string[] = [],
): Promise<void> {
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    seen.push(`${request.method()} ${new URL(request.url()).pathname}`);
    switch (state.mode) {
      case "identity":
        await route.continue({ headers: { ...request.headers(), "x-test-identity": PERSONA } });
        return;
      case "abort":
        await route.abort("failed");
        return;
      case "http500":
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "internal" }),
        });
        return;
      case "hang":
        // Never answered: models a stalled connection (captive wifi, Hyperdrive stall).
        return;
    }
  });
}

async function waitForController(page: Page): Promise<void> {
  await expect
    .poll(
      () => page.evaluate(() => navigator.serviceWorker.controller !== null).catch(() => false), // context destroyed by a navigation mid-poll: retry
      { timeout: 30_000 },
    )
    .toBe(true);
}

interface Snap {
  outcome: "NO_SHELL" | "SHELL+ERROR" | "SHELL+SPINNER" | "SHELL+EMPTY" | "SHELL+CONTENT";
  retryButton: boolean;
  errorTitle: string;
  badge: boolean;
  text: string;
}

async function snapshot(page: Page): Promise<Snap> {
  const shell = (await page.getByTestId("app-shell").count()) > 0;
  const errorCount = await page.locator("main .bcq-state--error").count();
  const spinner = (await page.locator("main .bcq-skeleton").count()) > 0;
  const empty = (await page.locator("main .bcq-state--empty").count()) > 0;
  const retryButton = (await page.locator("main .bcq-state--error button").count()) > 0;
  const errorTitle =
    errorCount > 0
      ? (await page.locator("main .bcq-state--error .bcq-state__title").first().innerText()).trim()
      : "";
  const badge = (await page.getByTestId("stale-badge").count()) > 0;
  const raw = shell
    ? await page.locator("main").innerText()
    : await page
        .locator("body")
        .innerText({ timeout: 1000 })
        .catch(() => "");
  const outcome: Snap["outcome"] = !shell
    ? "NO_SHELL"
    : errorCount > 0
      ? "SHELL+ERROR"
      : spinner
        ? "SHELL+SPINNER"
        : empty
          ? "SHELL+EMPTY"
          : "SHELL+CONTENT";
  return {
    outcome,
    retryButton,
    errorTitle,
    badge,
    text: raw.replace(/\s+/g, " ").trim().slice(0, 90),
  };
}

/** Waits until the spinner is gone (or `maxMs` passes) and returns the final snapshot. */
async function settle(page: Page, maxMs = 7000): Promise<Snap> {
  const deadline = Date.now() + maxMs;
  await page.waitForTimeout(600);
  let snap = await snapshot(page);
  while (snap.outcome === "SHELL+SPINNER" && Date.now() < deadline) {
    await page.waitForTimeout(400);
    snap = await snapshot(page);
  }
  return snap;
}

const ROUTES: readonly { name: string; path: string }[] = [
  { name: "home", path: "/" },
  { name: "events-list", path: "/events" },
  { name: "event-detail", path: "/events/qa-near-nextweek" },
  { name: "inbox", path: "/inbox" },
  { name: "money", path: "/money" },
  { name: "profile", path: "/profile" },
  { name: "settings-notifications", path: "/settings/notifications" },
  { name: "polls-list", path: "/polls" },
  { name: "poll-detail", path: "/polls/qa-poll-open" },
];

async function bootWithSw(
  _context: BrowserContext,
  page: Page,
  state: { mode: ApiMode },
  seen: string[] = [],
): Promise<void> {
  await installApiRoute(page, state, seen);
  page.on("response", (res) => {
    const url = new URL(res.url());
    if (url.pathname.startsWith("/api/v1/") && res.status() >= 400 && state.mode === "identity") {
      console.log(
        `API-ERR ${String(res.status())} ${url.pathname} fromSW=${String(res.fromServiceWorker())}`,
      );
    }
  });
  await page.goto("/");
  await waitForController(page);
  // Let precache finish (install resolves before activate, but be explicit).
  await expect
    .poll(async () => (await page.evaluate(() => caches.keys())).length, { timeout: 15_000 })
    .toBeGreaterThan(0);
}

test.describe("I4 offline + ops", () => {
  test.describe.configure({ mode: "parallel", timeout: 240_000 });
  // WebKit's service worker bypasses page.route() once sw.js claims the client (see
  // tests/e2e/club-week.spec.ts), so the persona header never reaches the API and every call
  // 401s into /sign-in. Tests that rely on page.route() therefore run on Chromium only
  // (desktop + Pixel 7). The update-flow and healthz probes do not use page.route().
  test.beforeEach(({ browserName }, testInfo) => {
    const routeFree = testInfo.title.startsWith("3.") || testInfo.title.startsWith("4.");
    test.skip(
      browserName === "webkit" && !routeFree,
      "page.route() is bypassed by the SW in WebKit",
    );
  });

  test("0. SW registers and precaches; /me is never cached", async ({
    page,
    context,
  }, testInfo) => {
    const state = { mode: "identity" as ApiMode };
    await bootWithSw(context, page, state);
    // Visit authenticated routes so any accidental caching would show up.
    for (const r of ROUTES) {
      await page.goto(r.path);
      await settle(page);
    }
    const info = await page.evaluate(async () => {
      const names = await caches.keys();
      const detail: Record<string, string[]> = {};
      for (const name of names) {
        const cache = await caches.open(name);
        detail[name] = (await cache.keys()).map((req) => new URL(req.url).pathname);
      }
      const reg = await navigator.serviceWorker.getRegistration();
      return {
        controller: navigator.serviceWorker.controller?.scriptURL ?? null,
        active: reg?.active?.state ?? null,
        detail,
      };
    });
    const apiEntries = Object.entries(info.detail)
      .filter(([name]) => name.includes("api"))
      .flatMap(([, urls]) => urls);
    const shellEntries = Object.entries(info.detail)
      .filter(([name]) => name.includes("shell"))
      .flatMap(([, urls]) => urls);
    record("sw-setup", testInfo.project.name, {
      controller: info.controller,
      active: info.active,
      cacheNames: Object.keys(info.detail),
      shellCount: shellEntries.length,
      shellHasRoot: shellEntries.includes("/"),
      apiCacheUrls: apiEntries,
    });
    expect(info.controller).toContain("/sw.js");
  });

  test("1. offline navigation matrix (reload, cold goto, SPA nav)", async ({
    page,
    context,
  }, testInfo) => {
    const state = { mode: "identity" as ApiMode };
    await bootWithSw(context, page, state);
    for (const r of ROUTES) {
      await page.goto(r.path);
      const online = await settle(page);
      await context.setOffline(true);
      await page.reload().catch(() => undefined);
      const offlineReload = await settle(page);
      await page.goto("about:blank");
      await page.goto(r.path).catch(() => undefined);
      const offlineCold = await settle(page);
      await context.setOffline(false);
      record("matrix", testInfo.project.name, {
        route: r.name,
        path: r.path,
        online,
        offlineReload,
        offlineCold,
      });
    }
    // SPA tab switching while offline, starting from a warm home page.
    await page.goto("/");
    await settle(page);
    await context.setOffline(true);
    for (const label of ["Events", "Money", "Inbox"]) {
      await page
        .getByRole("navigation", { name: "Primary" })
        .getByRole("link", { name: new RegExp(label, "i") })
        .click();
      const snap = await settle(page);
      record("spa-nav-offline", testInfo.project.name, { tab: label, ...snap });
    }
    await context.setOffline(false);
    expect(true).toBe(true);
  });

  test("1b. stale badge lifecycle + offline images", async ({ page, context }, testInfo) => {
    const state = { mode: "identity" as ApiMode };
    await bootWithSw(context, page, state);
    await page.goto("/polls/qa-poll-open");
    await settle(page);
    const onlineImgs = await page.locator("main img").count();
    const onlineBroken = await page
      .locator("main img")
      .evaluateAll(
        (els) =>
          els.filter((el) => (el as unknown as { naturalWidth: number }).naturalWidth === 0).length,
      );
    await context.setOffline(true);
    await page.reload().catch(() => undefined);
    await settle(page);
    const badgeOffline = (await page.getByTestId("stale-badge").count()) > 0;
    const offlineBroken = await page
      .locator("main img")
      .evaluateAll(
        (els) =>
          els.filter((el) => (el as unknown as { naturalWidth: number }).naturalWidth === 0).length,
      );
    await context.setOffline(false);
    await page.waitForTimeout(4000);
    const badgeAfterReconnect = (await page.getByTestId("stale-badge").count()) > 0;
    // SPA navigation while online again does not refetch /config, so FRESH is never sent.
    await page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("link", { name: /events/i })
      .click();
    await settle(page);
    await page.waitForTimeout(2000);
    const badgeAfterSpaNav = (await page.getByTestId("stale-badge").count()) > 0;
    await page.reload();
    await settle(page);
    const badgeAfterReload = (await page.getByTestId("stale-badge").count()) > 0;
    record("stale-badge", testInfo.project.name, {
      onlineImgs,
      onlineBroken,
      offlineBrokenImgs: offlineBroken,
      badgeOffline,
      badgeAfterReconnect,
      badgeAfterSpaNav,
      badgeAfterReload,
    });
    expect(true).toBe(true);
  });

  for (const mode of ["abort", "http500", "hang"] as const) {
    test(`2. API failure UX: ${mode}`, async ({ page, context }, testInfo) => {
      const state = { mode: "identity" as ApiMode };
      await bootWithSw(context, page, state);
      for (const r of ROUTES) {
        state.mode = mode;
        await page.goto(r.path);
        const failed = await settle(page, mode === "hang" ? 6000 : 4000);
        let recovered: Snap | null = null;
        if (failed.retryButton) {
          state.mode = "identity";
          await page.locator("main .bcq-state--error button").first().click();
          recovered = await settle(page);
        }
        record("api-failure", testInfo.project.name, {
          mode,
          route: r.name,
          path: r.path,
          failed,
          recovered,
        });
      }
      expect(true).toBe(true);
    });
  }

  test("2b. API failure while offline (real network loss, SW active)", async ({
    page,
    context,
  }, testInfo) => {
    const state = { mode: "identity" as ApiMode };
    await bootWithSw(context, page, state);
    await context.setOffline(true);
    for (const r of ROUTES) {
      await page.goto("about:blank");
      await page.goto(r.path).catch(() => undefined);
      const snap = await settle(page, 5000);
      record("api-failure", testInfo.project.name, {
        mode: "offline",
        route: r.name,
        path: r.path,
        failed: snap,
        recovered: null,
      });
    }
    await context.setOffline(false);
    expect(true).toBe(true);
  });

  test("3. update flow: fake SKIP_WAITING, real SW bump, multi-tab", async ({
    browser,
    baseURL,
  }, testInfo) => {
    const upstream = new URL(baseURL ?? "http://localhost:8790").origin;
    const dist = join(process.cwd(), "dist", "client");
    const mime: Record<string, string> = {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
      ".png": "image/png",
      ".webmanifest": "application/manifest+json",
      ".txt": "text/plain",
    };
    const swState = { version: "" };
    const server: Server = createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "http://x");
        if (
          url.pathname.startsWith("/api/") ||
          url.pathname.startsWith("/healthz") ||
          url.pathname.startsWith("/media/")
        ) {
          const upstreamRes = await fetch(`${upstream}${url.pathname}${url.search}`, {
            method: req.method ?? "GET",
            headers: { "x-test-identity": PERSONA, accept: "application/json" },
          });
          res.writeHead(upstreamRes.status, {
            "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
          });
          res.end(Buffer.from(await upstreamRes.arrayBuffer()));
          return;
        }
        let file = join(dist, url.pathname === "/" ? "index.html" : url.pathname);
        if (!existsSync(file) || url.pathname.endsWith("/")) file = join(dist, "index.html");
        let body = readFileSync(file);
        if (url.pathname === "/sw.js" && swState.version) {
          body = Buffer.concat([body, Buffer.from(`\n// bump ${swState.version}\n`)]);
        }
        res.writeHead(200, {
          "content-type": mime[extname(file)] ?? "application/octet-stream",
          "cache-control": "no-cache",
        });
        res.end(body);
      })().catch((error: unknown) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const origin = `http://localhost:${String(port)}`;

    const context = await browser.newContext({ serviceWorkers: "allow", baseURL: origin });
    try {
      const pageA = await context.newPage();
      const pageB = await context.newPage();
      await pageA.goto("/");
      await waitForController(pageA);
      await pageB.goto("/");
      await waitForController(pageB);
      await pageA.waitForTimeout(1000);
      const promptCount = (p: Page) => p.getByTestId("update-prompt").count();

      // (a) the "fake SKIP_WAITING" the brief asks about: a page-side message event.
      await pageA.evaluate(() =>
        navigator.serviceWorker.dispatchEvent(
          new MessageEvent("message", { data: { type: "SKIP_WAITING" } }),
        ),
      );
      // (b) a real SKIP_WAITING to the active controller (no waiting worker exists).
      await pageA.evaluate(() =>
        navigator.serviceWorker.controller?.postMessage({ type: "SKIP_WAITING" }),
      );
      await pageA.waitForTimeout(1000);
      const afterFake = { A: await promptCount(pageA), B: await promptCount(pageB) };

      // (c) mark both tabs so a reload is detectable.
      for (const p of [pageA, pageB]) {
        await p.evaluate(() => {
          (globalThis as Record<string, unknown>).__i4marker = 1;
        });
      }
      // (d) new deploy: SW script bytes change; only tab A asks the browser to re-check.
      swState.version = "v2";
      const t0 = Date.now();
      await pageA.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        await reg?.update();
      });
      let shownA = false;
      let shownB = false;
      try {
        await expect(pageA.getByTestId("update-prompt")).toBeVisible({ timeout: 15_000 });
        shownA = true;
      } catch {
        shownA = false;
      }
      const promptMs = Date.now() - t0;
      shownB = (await promptCount(pageB)) > 0;
      const waitingBefore = await pageA.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        return { waiting: reg?.waiting != null, installing: reg?.installing != null };
      });

      // (e) accept in tab A; observe both tabs.
      let bReloaded = false;
      let aReloaded = false;
      if (shownA) {
        await pageA.getByTestId("update-prompt").getByRole("button", { name: "Reload" }).click();
        await pageA.waitForTimeout(4000);
        aReloaded =
          (await pageA.evaluate(() => (globalThis as Record<string, unknown>).__i4marker)) ===
          undefined;
        bReloaded =
          (await pageB.evaluate(() => (globalThis as Record<string, unknown>).__i4marker)) ===
          undefined;
      }
      const afterController = await pageA.evaluate(
        () => navigator.serviceWorker.controller?.scriptURL ?? null,
      );
      const cacheNames = await pageA.evaluate(() => caches.keys());

      // (f) second deploy while no tab calls update(): does anything poll for it?
      swState.version = "v3";
      await pageA.waitForTimeout(8000);
      const promptWithoutNavigation = await promptCount(pageA);
      // A plain navigation (what iOS does when the PWA is relaunched) does trigger the check.
      await pageA.goto("/");
      await pageA.waitForTimeout(3000);
      const promptAfterNavigation = await promptCount(pageA);

      record("update-flow", testInfo.project.name, {
        promptAfterFakeSkipWaiting: afterFake,
        promptShownInTabA: shownA,
        promptMs,
        promptShownInTabB: shownB,
        waitingBefore,
        tabAReloadedAfterAccept: aReloaded,
        tabBReloadedWithoutConsent: bReloaded,
        controllerAfter: afterController,
        cacheNames,
        v3PromptWithoutNavigation8s: promptWithoutNavigation,
        v3PromptAfterNavigation: promptAfterNavigation,
      });
    } finally {
      await context.close();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
    expect(true).toBe(true);
  });

  test("4. ops endpoints: /healthz and /healthz/ready", async ({ request }, testInfo) => {
    const live = await request.get("/healthz");
    const ready = await request.get("/healthz/ready");
    const liveHead = await request.head("/healthz");
    const post = await request.post("/healthz");
    const unknown = await request.get("/healthz/nope");
    const ready2 = await request.get("/healthz/ready");
    record("healthz", testInfo.project.name, {
      live: {
        status: live.status(),
        body: (await live.json()) as unknown,
        reqId: live.headers()["x-request-id"] ?? null,
      },
      ready: { status: ready.status(), body: (await ready.json()) as unknown },
      readyAgain: { status: ready2.status(), body: (await ready2.json()) as unknown },
      liveHeadStatus: liveHead.status(),
      livePostStatus: post.status(),
      unknownPathStatus: unknown.status(),
      unknownPathContentType: unknown.headers()["content-type"] ?? null,
      readyAuthRequired: false,
    });
    const body = (await ready.json()) as { db: { status: string } };
    expect(body.db.status).toBeDefined();
  });
});
