/// <reference lib="dom" />
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/**
 * I3 / #189 flake probe: does the time between "content visible" and "axe runs" change axe's
 * colour-contrast verdict? Hypothesis: yes, because `.bcq-main > *` and `.bcq-sheet` run a
 * 180-220 ms `bcq-rise` (opacity 0 -> 1) entrance, and axe blends fg/bg with the live opacity.
 *
 * For each target x delay x repetition: load, wait for the "ready" signal the e2e specs use,
 * sleep `delay` ms, run axe (colour-contrast only), and log violations + animation state +
 * when the install prompt mounted. Results: test-results/qa-a11y-flake${process.env.QA_REDUCED === "1" ? "-reduced" : ""}.jsonl
 */

const NOW = "2027-03-20T12:00:00Z";
if (process.env.QA_REDUCED === "1") test.use({ reducedMotion: "reduce" });
const OUT = join(process.cwd(), "test-results");
const RESULTS = join(OUT, `qa-a11y-flake${process.env.QA_REDUCED === "1" ? "-reduced" : ""}.jsonl`);
const DELAYS = [0, 60, 120, 180, 260];
const REPS = 3;

type Persona = "member" | "admin" | "anon";
const CLERK: Record<Exclude<Persona, "anon">, string> = {
  member: "qa_p2_member",
  admin: "qa_p5_admin",
};

interface Target {
  readonly name: string;
  readonly persona: Persona;
  readonly path: string;
  readonly ready: (page: Page) => Promise<void>;
}

const TARGETS: readonly Target[] = [
  {
    name: "shell",
    persona: "anon",
    path: "/",
    ready: (p) => expect(p.getByRole("navigation", { name: "Primary" })).toBeVisible(),
  },
  {
    name: "passes",
    persona: "member",
    path: "/money/passes",
    ready: (p) => expect(p.locator("main h1").first()).toBeVisible(),
  },
  {
    name: "share-join",
    persona: "anon",
    path: "/e/qa-thu-0318",
    ready: (p) => expect(p.locator("main h1").first()).toBeVisible(),
  },
  {
    name: "reminders-sheet",
    persona: "admin",
    path: "/admin/reminders",
    ready: async (p) => {
      await expect(p.getByRole("heading", { level: 1, name: "Reminders" })).toBeVisible();
      await p.getByRole("button", { name: "New Rule" }).click();
      await expect(p.getByRole("button", { name: "{paymentRef}" })).toBeVisible();
    },
  },
];

test.beforeAll(() => {
  mkdirSync(OUT, { recursive: true });
});

for (const target of TARGETS) {
  test(`flake ${target.name}`, async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const device = testInfo.project.name;
    await page.route("**/api/v1/**", (route) => {
      const headers = { ...route.request().headers(), "x-test-now": NOW };
      if (target.persona !== "anon") {
        Object.assign(headers, { "x-test-identity": CLERK[target.persona] });
      }
      return route.continue({ headers });
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __probe: Record<string, unknown> };
      const anims: { name: string; cls: string; t: number }[] = [];
      w.__probe = { anims };
      document.addEventListener(
        "animationstart",
        (e) => {
          const el = e.target as Element;
          anims.push({
            name: e.animationName,
            cls: (el.getAttribute("class") ?? "").split(" ")[0] ?? "",
            t: Math.round(performance.now()),
          });
        },
        true,
      );
      const mo = new MutationObserver(() => {
        if (!w.__probe.installMountMs && document.querySelector(".bcq-install")) {
          w.__probe.installMountMs = Math.round(performance.now());
        }
        if (!w.__probe.navMountMs && document.querySelector(".bcq-tabbar, nav")) {
          w.__probe.navMountMs = Math.round(performance.now());
        }
      });
      mo.observe(document, { childList: true, subtree: true });
    });

    for (const delay of DELAYS) {
      for (let rep = 0; rep < REPS; rep++) {
        await page.goto(target.path);
        await target.ready(page);
        if (delay > 0) await page.waitForTimeout(delay);
        const before = await page.evaluate(() => ({
          axeStartMs: Math.round(performance.now()),
          running: document.getAnimations().length,
          minOpacity: Math.min(
            1,
            ...Array.from(document.querySelectorAll(".bcq-main > *, .bcq-sheet, .bcq-install")).map(
              (n) => Number(getComputedStyle(n).opacity),
            ),
          ),
        }));
        const res = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa"])
          .withRules(["color-contrast"])
          .analyze();
        const probe = await page.evaluate(
          () => (window as unknown as { __probe: unknown }).__probe,
        );
        const nodes = res.violations.flatMap((v) =>
          v.nodes.map((n) => {
            const d = (n.any[0]?.data ?? {}) as Record<string, unknown>;
            return {
              html: n.html.slice(0, 110),
              fg: d.fgColor,
              bg: d.bgColor,
              ratio: d.contrastRatio,
            };
          }),
        );
        appendFileSync(
          RESULTS,
          JSON.stringify({
            device,
            target: target.name,
            delay,
            rep,
            ...before,
            violations: nodes.length,
            nodes,
            probe,
          }) + "\n",
        );
      }
    }
  });
}
