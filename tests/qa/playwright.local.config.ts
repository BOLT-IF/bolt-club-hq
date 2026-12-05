import { defineConfig, devices } from "@playwright/test";

/**
 * QA probe Playwright config (docs/qa/WHITEBOX-PLAN-v2.md I3). Runs against an
 * ALREADY RUNNING `wrangler dev` (ENV=test via .dev.vars) seeded by
 * scripts/qa/reset-and-seed.sh; it never starts a server. Pick the server with
 * E2E_BASE_URL (a11y prober: http://localhost:8789, journey prober: :8788).
 * Not part of `npm run test:e2e` / CI.
 */
const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:8788";

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  outputDir: "../../test-results/qa-pw",
  fullyParallel: true,
  workers: Number(process.env.QA_WORKERS ?? 3),
  retries: 0,
  reporter: "list",
  timeout: 60_000,
  use: { baseURL, trace: "off", screenshot: "off", serviceWorkers: "block" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "iPhone", use: { ...devices["iPhone 14"] } },
    { name: "Android", use: { ...devices["Pixel 7"] } },
  ],
});
