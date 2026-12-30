/**
 * Page-side service worker glue (S0.3). Imported from the app entry; no React.
 *
 * - registerServiceWorker(): registers /sw.js and surfaces update prompts.
 * - clearAppCaches(): exported logout hook. Call it when the user signs out.
 * - The stale badge is shown while an allowlisted API response came from cache.
 */
import { MSG, type ClientMessage, type WorkerMessage } from "./messages";

const PROMPT_TEST_ID = "update-prompt";
const BADGE_TEST_ID = "stale-badge";
const APP_CACHE_PREFIX = "bolt-club-hq-";
const CLEAR_CACHE_TIMEOUT_MS = 1500;

/**
 * Deletes every cache this app created. Resolves once the worker confirms the purge,
 * or falls back to direct Cache Storage deletion if there is no controlling worker
 * or the worker does not reply within `CLEAR_CACHE_TIMEOUT_MS`.
 */
export async function clearAppCaches(timeoutMs: number = CLEAR_CACHE_TIMEOUT_MS): Promise<void> {
  const controller = "serviceWorker" in navigator ? navigator.serviceWorker.controller : null;
  if (controller) {
    const confirmed = await new Promise<boolean>((resolve) => {
      const channel = new MessageChannel();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        channel.port1.close();
        resolve(false);
      }, timeoutMs);
      channel.port1.onmessage = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        channel.port1.close();
        resolve(true);
      };
      const message: ClientMessage = { type: MSG.CLEAR_APP_CACHES };
      controller.postMessage(message, [channel.port2]);
    });
    if (confirmed) return;
  }
  if (typeof caches === "undefined") return;
  const names = await caches.keys();
  await Promise.all(
    names.filter((name) => name.startsWith(APP_CACHE_PREFIX)).map((name) => caches.delete(name)),
  );
}

function showUpdatePrompt(registration: ServiceWorkerRegistration): void {
  if (document.querySelector(`[data-testid="${PROMPT_TEST_ID}"]`)) {
    return;
  }
  const bar = document.createElement("div");
  bar.setAttribute("data-testid", PROMPT_TEST_ID);
  bar.setAttribute("role", "status");
  bar.style.cssText =
    "position:fixed;left:0;right:0;bottom:0;padding:12px 16px max(12px,env(safe-area-inset-bottom));background:#272e38;color:#fff;border-top:3px solid #fd8d27;display:flex;gap:12px;align-items:center;justify-content:space-between;font:14px system-ui,sans-serif;z-index:2147483647";

  const text = document.createElement("span");
  text.textContent = "A new version is available.";

  const reload = document.createElement("button");
  reload.type = "button";
  reload.textContent = "Reload";
  reload.style.cssText =
    "min-height:44px;padding:10px 16px;border:0;border-radius:10px;background:#fd8d27;color:#0f172a;font-weight:700;cursor:pointer";
  reload.addEventListener("click", () => {
    const waiting = registration.waiting;
    if (!waiting) {
      window.location.reload();
      return;
    }
    // The page reloads once the new worker takes control (see controllerchange below).
    const message: ClientMessage = { type: MSG.SKIP_WAITING };
    waiting.postMessage(message);
  });

  bar.append(text, reload);
  document.body.append(bar);
}

function showStaleBadge(): void {
  if (document.querySelector(`[data-testid="${BADGE_TEST_ID}"]`)) {
    return;
  }
  const badge = document.createElement("span");
  badge.setAttribute("data-testid", BADGE_TEST_ID);
  // #206 (honest copy): the SW caches /api/v1/config only — no member data is
  // available offline — so the badge must not claim "saved data". Cache-own-data
  // is a possible future contract (private devices confirmed); until then, truth.
  badge.textContent = "You're offline";
  badge.style.cssText =
    "position:fixed;top:max(8px,env(safe-area-inset-top));right:8px;padding:4px 8px;border-radius:999px;background:#ffc439;color:#111;font:12px system-ui,sans-serif;z-index:2147483647";
  document.body.append(badge);
}

function hideStaleBadge(): void {
  document.querySelector(`[data-testid="${BADGE_TEST_ID}"]`)?.remove();
}

export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator) || !import.meta.env.PROD) {
    return;
  }

  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<WorkerMessage>) => {
    if (event.data.type === MSG.STALE) {
      showStaleBadge();
    } else {
      hideStaleBadge();
    }
  });

  // Reload once the new worker has taken over after the user accepted the prompt.
  let updateAvailable = false;
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!reloading && updateAvailable) {
      reloading = true;
      window.location.reload();
    }
  });

  // Module scripts run after parsing and may execute after `load` has already fired,
  // so register now if the document is complete, otherwise wait for it.
  const start = (): void => {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then((registration) => {
        const announce = (): void => {
          updateAvailable = true;
          showUpdatePrompt(registration);
        };
        if (registration.waiting && navigator.serviceWorker.controller) {
          announce();
        }
        registration.addEventListener("updatefound", () => {
          const installing = registration.installing;
          if (!installing) {
            return;
          }
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              announce();
            }
          });
        });
      })
      .catch(() => undefined);
  };

  if (document.readyState === "complete") {
    start();
  } else {
    window.addEventListener("load", start);
  }
}
