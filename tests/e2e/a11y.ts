import type { Page } from "@playwright/test";

/**
 * Waits for every running animation (the 180-220 ms `bcq-rise` entrance fade on
 * `.bcq-main > *` and sheets) plus two frames, so an axe scan measures the
 * SETTLED colors. Without this, axe blends the fade's live opacity and reports
 * phantom contrast failures — the root cause of the flaky a11y gate (#189 /
 * F-I3-007), and guaranteed on lazy-mounted pages since route splitting (#191)
 * restarts the fade on every navigation. 10-34 ms in practice.
 */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          resolve();
        });
      });
    });
  });
}
