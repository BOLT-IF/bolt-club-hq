/// <reference lib="webworker" />
/**
 * Service worker (vite-plugin-pwa injectManifest, S0.3).
 *
 * - Precaches the app shell from the injected manifest.
 * - Navigations get the cached shell, except under the denylist (/api, /e, /s, /media).
 * - Allowlisted GET API routes are network-first with a 3 s timeout, then cache, and the
 *   page is told when it is serving stale data.
 * - Logout clears every app cache (CLEAR_APP_CACHES).
 * - A new worker waits until the user accepts the update prompt (SKIP_WAITING).
 */
import { MSG, type ClientMessage, type WorkerMessage } from "./messages";
import "./push";
import {
  API_CACHE,
  NETWORK_TIMEOUT_MS,
  SHELL_CACHE,
  isAppCacheName,
  isNavigationFallbackAllowed,
  isNetworkFirstRoute,
} from "./routes";

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: (string | { url: string; revision: string | null })[];
};

/**
 * The shell is served at "/". Requesting /index.html gets a 307 from the assets binding
 * (single-page-application handling), and cache.addAll() rejects redirects, so the shell
 * is precached under "/" and /index.html itself is never precached.
 */
const SHELL_URL = "/";
const precacheManifest = self.__WB_MANIFEST;

function precacheUrls(): string[] {
  const urls = precacheManifest.map((entry) => (typeof entry === "string" ? entry : entry.url));
  return [...new Set(urls)].filter((url) => url !== "index.html").map((url) => `/${url}`);
}

/** Deterministic build-versioned shell cache name so installing SWs never overwrite live "/" and activate evicts old chunks. */
function manifestShellCache(): string {
  const sig = precacheManifest
    .map((entry) => (typeof entry === "string" ? entry : `${entry.url}:${entry.revision ?? ""}`))
    .sort()
    .join("|");
  let hash = 5381;
  for (let i = 0; i < sig.length; i++) {
    hash = ((hash << 5) + hash + sig.charCodeAt(i)) >>> 0;
  }
  return `${SHELL_CACHE}-${hash.toString(36)}`;
}

const ACTIVE_SHELL_CACHE = manifestShellCache();
const precachedPaths = new Set(precacheUrls());

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(ACTIVE_SHELL_CACHE).then(async (cache) => {
      await cache.addAll([...precacheUrls(), SHELL_URL]);
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      // Drop caches from older app versions; keep the current ones.
      await Promise.all(
        names
          .filter(
            (name) => isAppCacheName(name) && name !== ACTIVE_SHELL_CACHE && name !== API_CACHE,
          )
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event: ExtendableMessageEvent) => {
  const data = event.data as ClientMessage | undefined;
  if (data?.type === MSG.SKIP_WAITING) {
    void self.skipWaiting();
    return;
  }
  if (data?.type === MSG.CLEAR_APP_CACHES) {
    event.waitUntil(
      (async () => {
        const names = await caches.keys();
        await Promise.all(names.filter(isAppCacheName).map((name) => caches.delete(name)));
        event.ports[0]?.postMessage({ cleared: true });
      })(),
    );
  }
});

async function networkFirst(request: Request, event: FetchEvent): Promise<Response> {
  const cache = await caches.open(API_CACHE);
  try {
    const response = await fetchWithTimeout(request, NETWORK_TIMEOUT_MS);
    if (response.ok) {
      event.waitUntil(cache.put(request, response.clone()).catch(() => undefined));
    }
    event.waitUntil(notifyClients({ type: MSG.FRESH }).catch(() => undefined));
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) {
      event.waitUntil(notifyClients({ type: MSG.STALE }).catch(() => undefined));
      return cached;
    }
    return Response.error();
  }
}

function fetchWithTimeout(request: Request, ms: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, ms);
  return fetch(request, { signal: controller.signal }).finally(() => {
    clearTimeout(timer);
  });
}

async function notifyClients(message: WorkerMessage): Promise<void> {
  const clients = await self.clients.matchAll({ type: "window" });
  for (const client of clients) {
    client.postMessage(message);
  }
}

async function appShell(): Promise<Response> {
  const cached = await caches.match(SHELL_URL, { cacheName: ACTIVE_SHELL_CACHE });
  return cached ?? fetch(SHELL_URL);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  if (request.mode === "navigate") {
    if (!isNavigationFallbackAllowed(url.pathname)) {
      return; // Let the browser handle it: the Worker answers /api, /e, /s and /media.
    }
    event.respondWith(appShell().catch(() => fetch(request)));
    return;
  }

  if (isNetworkFirstRoute(url.pathname)) {
    event.respondWith(networkFirst(request, event));
    return;
  }

  // Precached static assets (JS, CSS, icons, manifest) are served cache-first, so the shell
  // still renders offline. Anything else is left to the network.
  if (isPrecachedAsset(url.pathname)) {
    event.respondWith(
      caches
        .match(request, { cacheName: ACTIVE_SHELL_CACHE })
        .then((cached) => cached ?? fetch(request)),
    );
  }
});

function isPrecachedAsset(pathname: string): boolean {
  return precachedPaths.has(pathname);
}
