/// <reference lib="dom" />
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/**
 * I3 a11y + pixel probe (docs/qa/WHITEBOX-PLAN-v2.md I3, issues #188 / #189).
 *
 * Sweeps every client route x persona x device project with axe (same tags as the
 * e2e specs: wcag2a + wcag2aa), but unlike them it RECORDS the full node detail
 * (HTML, selector, fg/bg colours, ratio, matching CSS colour declarations, ancestor
 * opacity) to test-results/qa-a11y-results.jsonl, and writes a full-page baseline
 * screenshot per route to test-results/qa-a11y-baseline/<device>/<persona>/<route>.png.
 *
 * It never fails on a violation (it is a probe); it fails only if a page does not render.
 * Run (server already up on :8789, seeded):
 *   E2E_BASE_URL=http://localhost:8789 npx playwright test tests/qa/a11y-sweep.spec.ts \
 *     --config tests/qa/playwright.local.config.ts
 */

type Persona = "member" | "admin" | "captain" | "anon";

const CLERK_ID: Record<Exclude<Persona, "anon">, string> = {
  member: "qa_p2_member", // qa-p2-member (the header carries the CLERK id, not member.id)
  admin: "qa_p5_admin", // qa-p5-admin
  captain: "qa_p4_captain", // qa-p4-captain (captain of qa-series-wait)
};

/** Mid-term view of the March-April 2027 seed (WHITEBOX-PLAN-v2 §2). */
const NOW = process.env.QA_NOW ?? "2027-03-20T12:00:00Z";
const OUT = join(process.cwd(), "test-results");
const RESULTS = join(OUT, "qa-a11y-results.jsonl");

/** Every registered frontend route (src/app/routes/**\/routes.tsx) with seed-backed params. */
const MEMBER_ROUTES = [
  "/",
  "/events",
  "/events/qa-thu-0318",
  "/events/qa-oneoff-club",
  "/money",
  "/money/passes",
  "/passes",
  "/money/claims",
  "/inbox",
  "/history",
  "/polls",
  "/polls/qa-poll-open",
  "/profile",
  "/settings/notifications",
  "/privacy",
  "/install",
];
const ADMIN_ROUTES = [
  "/admin",
  "/admin/approvals",
  "/admin/audit",
  "/admin/broadcast",
  "/admin/members",
  "/admin/money",
  "/admin/money/claims",
  "/admin/money/club-fees",
  "/admin/money/members/qa-p2-member",
  "/admin/polls",
  "/admin/reminders",
  "/admin/settings",
  "/admin/terms",
  "/admin/terms/qa-term-open",
  "/admin/terms/series/qa-series-wait",
  "/admin/terms/series/qa-series-wait/schedule",
];
const ADMIN_EXTRA = ["/", "/events", "/events/new", "/events/qa-thu-0318", "/money", "/inbox"];
const CAPTAIN_ROUTES = ["/", "/events", "/events/qa-thu-0318", "/history"];
const ANON_ROUTES = [
  "/",
  "/sign-in",
  "/sign-out",
  "/join",
  "/join/qa-token",
  "/join/event/qa-thu-0318",
  "/join/series/qa-thursday-mixed",
  "/e/qa-thu-0318",
  "/s/qa-thursday-mixed",
  "/privacy",
  "/install",
];

const MATRIX: ReadonlyArray<readonly [Persona, readonly string[]]> = [
  ["member", MEMBER_ROUTES],
  ["admin", [...ADMIN_ROUTES, ...ADMIN_EXTRA]],
  ["captain", CAPTAIN_ROUTES],
  ["anon", ANON_ROUTES],
];

function routeSlug(path: string): string {
  return path === "/" ? "root" : path.replace(/^\//, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
}

async function usePersona(page: Page, persona: Persona) {
  await page.route("**/api/v1/**", (route) => {
    const headers = { ...route.request().headers(), "x-test-now": NOW };
    if (persona !== "anon") Object.assign(headers, { "x-test-identity": CLERK_ID[persona] });
    return route.continue({ headers });
  });
}

/** Wait until every CSS animation/transition on the page has finished (bcq-rise is 180 ms). */
async function settle(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) {
      const running = document.getAnimations();
      if (running.length === 0) break;
      await Promise.allSettled(running.map((a) => a.finished));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return Math.round(performance.now() - t0);
  });
}

async function waitForContent(page: Page) {
  await expect(page.locator("main#main")).toBeVisible();
  // Skeletons mean data is still loading.
  await page
    .locator(".bcq-skeleton")
    .first()
    .waitFor({ state: "detached", timeout: 8000 })
    .catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => undefined);
}

interface CssProbe {
  readonly computedColor: string;
  readonly computedBg: string;
  readonly fontSize: string;
  readonly fontWeight: string;
  readonly ancestorOpacity: number;
  readonly runningAnimations: readonly string[];
  readonly colorDeclarations: readonly string[];
  readonly classChain: string;
}

/** For a color-contrast node: which CSS declarations set `color`, ancestor opacity, live animations. */
async function probeCss(page: Page, selector: string): Promise<CssProbe | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    let opacity = 1;
    const chain: string[] = [];
    const anims: string[] = [];
    for (let n: Element | null = el; n; n = n.parentElement) {
      opacity *= Number(getComputedStyle(n).opacity);
      chain.push(
        `${n.tagName.toLowerCase()}.${(n.getAttribute("class") ?? "").split(" ").join(".")}`,
      );
      for (const a of n.getAnimations()) {
        anims.push(
          `${(a as Partial<CSSAnimation>).animationName ?? "transition"}@${String(Math.round(Number(a.currentTime)))}ms`,
        );
      }
    }
    const decls: string[] = [];
    const visit = (rules: CSSRuleList, sheet: string) => {
      for (const r of Array.from(rules)) {
        if (r instanceof CSSStyleRule) {
          let hit: boolean;
          try {
            hit = el.matches(r.selectorText);
          } catch {
            hit = false;
          }
          if (hit && r.style.getPropertyValue("color")) {
            decls.push(
              `${r.selectorText} { color: ${r.style.getPropertyValue("color")} } [${sheet}]`,
            );
          }
        } else if ("cssRules" in r) {
          visit((r as CSSGroupingRule).cssRules, sheet);
        }
      }
    };
    for (const s of Array.from(document.styleSheets)) {
      try {
        visit(s.cssRules, (s.href ?? "inline").split("/").pop() ?? "inline");
      } catch {
        // cross-origin sheet
      }
    }
    return {
      computedColor: cs.color,
      computedBg: cs.backgroundColor,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      ancestorOpacity: Math.round(opacity * 1000) / 1000,
      runningAnimations: anims,
      colorDeclarations: decls.slice(0, 6),
      classChain: chain.slice(0, 6).join(" < "),
    };
  }, selector);
}

async function runAxe(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const nodeOut = async (
    ruleId: string,
    impact: string | null | undefined,
    n: (typeof results.violations)[number]["nodes"][number],
  ) => {
    const data = (n.any[0]?.data ?? {}) as Record<string, unknown>;
    const target = typeof n.target[0] === "string" ? n.target[0] : null;
    return {
      ruleId,
      impact: n.impact ?? impact ?? null,
      target: n.target,
      html: n.html.slice(0, 320),
      summary: (n.failureSummary ?? "").split("\n").slice(0, 2).join(" | "),
      contrast:
        ruleId === "color-contrast"
          ? {
              fg: data.fgColor,
              bg: data.bgColor,
              ratio: data.contrastRatio,
              expected: data.expectedContrastRatio,
              fontSize: data.fontSize,
              fontWeight: data.fontWeight,
              reason: data.messageKey,
            }
          : undefined,
      css: ruleId === "color-contrast" && target ? await probeCss(page, target) : undefined,
    };
  };
  const violations = [];
  for (const v of results.violations) {
    for (const n of v.nodes) violations.push(await nodeOut(v.id, v.impact, n));
  }
  const incompleteContrast = [];
  for (const v of results.incomplete) {
    if (v.id !== "color-contrast") continue;
    for (const n of v.nodes) incompleteContrast.push(await nodeOut(v.id, "incomplete", n));
  }
  return { violations, incompleteContrast };
}

test.beforeAll(() => {
  mkdirSync(OUT, { recursive: true });
});

for (const [persona, routes] of MATRIX) {
  for (const path of routes) {
    test(`a11y ${persona} ${path}`, async ({ page }, testInfo) => {
      const device = testInfo.project.name;
      await usePersona(page, persona);
      const started = Date.now();
      const response = await page.goto(path);
      await waitForContent(page);
      const settleMs = await settle(page);

      const axe = await runAxe(page);
      const heading = await page
        .locator("main h1, main h2")
        .first()
        .textContent({ timeout: 1000 })
        .catch(() => null);
      const state = await page.evaluate(() => ({
        text: document.body.innerText.length,
        installPrompt: document.querySelector(".bcq-install") !== null,
        stillLoading: document.querySelector(".bcq-skeleton") !== null,
        nothingHere: /Nothing here yet|Something went wrong|isn.t available/i.test(
          document.body.innerText,
        ),
        unauthorised: /Admins only|Sign in|not allowed/i.test(
          document.querySelector("main")?.textContent ?? "",
        ),
      }));

      const dir = join(OUT, "qa-a11y-baseline", device, persona);
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, `${routeSlug(path)}.png`), fullPage: true });

      appendFileSync(
        RESULTS,
        JSON.stringify({
          device,
          persona,
          path,
          status: response?.status() ?? null,
          heading: heading?.trim().slice(0, 60) ?? null,
          settleMs,
          ms: Date.now() - started,
          ...state,
          ...axe,
        }) + "\n",
      );
      const serious = axe.violations.filter(
        (v) => v.impact === "serious" || v.impact === "critical",
      );
      testInfo.annotations.push({
        type: "axe",
        description: `${String(axe.violations.length)} nodes (${String(serious.length)} serious/critical)`,
      });
      expect(response?.ok()).toBe(true);
    });
  }
}
