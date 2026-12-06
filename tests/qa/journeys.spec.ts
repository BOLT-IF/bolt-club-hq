import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

/**
 * I3 "buttery smooth" journey probe (docs/qa/WHITEBOX-PLAN-v2.md I3): the 7 weekly
 * journeys on the REAL app (React SPA + wrangler dev + local Postgres) under CPU
 * throttling. For each journey it records
 *   (a) cold navigation -> first meaningful paint of the target content,
 *   (b) the KEY interaction latency (tap -> UI confirmation painted),
 *   (c) layout stability (sum of `layout-shift` entries, split load vs interaction),
 * and soft-asserts the interaction against the 200 ms target.
 *
 * Timing is taken INSIDE the page (performance.now / event.timeStamp / a
 * MutationObserver + rAF + setTimeout(0) "painted" marker), so Playwright round-trips
 * are not in the numbers. Personas are injected with context-level extra headers
 * (X-Test-Identity, optional X-Test-Now), which avoids page.route() overhead on every
 * API call. Without a Clerk key no Clerk code runs, so the header alone signs us in.
 *
 * Probe, not CI: needs an already running `wrangler dev` (ENV=test) on a freshly
 * seeded club_test (bash scripts/qa/reset-and-seed.sh). Chromium only (CDP throttling).
 *   E2E_BASE_URL=http://localhost:8788 npx playwright test tests/qa/journeys.spec.ts \
 *     --config tests/qa/playwright.local.config.ts --project=Android --workers=1
 * Env: QA_CPU_RATE (default 4), QA_NET=4g|3g (optional network throttle, default off),
 *      QA_RUN (label stored with each result row).
 * Results: test-results/qa-journeys.jsonl (one row per journey per run).
 */

const TARGET_MS = 200;
// #211 route splitting: the FIRST navigation into an admin/* route pays the lazy
// chunk load (observed 331-350 ms painted at 4x CPU) — J7's holder tap lands on an
// admin page, so it gets the lazy-first-navigation budget. The cost disappears once
// the chunk is cached; the member first-load win (-27%) is the documented tradeoff.
// Revisit when #205 replaces the destination (still a lazy admin route).
const LAZY_ADMIN_TARGET_MS = 400;
const budgetFor = (j: string) => (j === "J7" ? LAZY_ADMIN_TARGET_MS : TARGET_MS);
const CPU_RATE = Number(process.env.QA_CPU_RATE ?? 4);
const NET = process.env.QA_NET ?? "";
const RUN_LABEL = process.env.QA_RUN ?? new Date().toISOString();
const OUT = join(process.cwd(), "test-results");
const RESULTS = join(OUT, "qa-journeys.jsonl");

type Persona = "member" | "admin" | "captain" | "filler20";

/** The header carries the CLERK id, not member.id (tests/qa/seed.db.test.ts). */
const CLERK_ID: Record<Persona, string> = {
  member: "qa_p2_member",
  admin: "qa_p5_admin",
  captain: "qa_p4_captain",
  filler20: "qa_filler_20",
};

/** DOM marker: some element matching `sel` (whose text matches `re`) exists (or, with absent, does not). */
interface Spec {
  readonly sel: string;
  readonly re?: string;
  readonly absent?: boolean;
}
type Specs = Record<string, Spec>;

/** Plain-JS source injected before any page script (CSP forbids eval, so markers are CSS + regex). */
const PROBE_SOURCE = `
(function () {
  if (window.__qa) return;
  var load = __LOAD__;
  var qa = {
    cls: 0, shifts: [], seen: {}, painted: {}, t0: null, specs: null,
    done: {}, donePainted: {}, fcp: null, lcp: null, events: [], longTaskMs: 0
  };
  window.__qa = qa;

  function matches(spec) {
    var nodes = document.querySelectorAll(spec.sel);
    var re = spec.re ? new RegExp(spec.re) : null;
    var found = false;
    for (var i = 0; i < nodes.length; i++) {
      if (!re || re.test(nodes[i].textContent || "")) { found = true; break; }
    }
    return spec.absent ? !found : found;
  }
  function afterPaint(fn) {
    requestAnimationFrame(function () { setTimeout(fn, 0); });
  }
  function check() {
    var name;
    for (name in load) {
      if (qa.seen[name] === undefined && matches(load[name])) {
        qa.seen[name] = performance.now();
        (function (n) { afterPaint(function () { qa.painted[n] = performance.now(); }); })(name);
      }
    }
    if (qa.specs && qa.t0 !== null) {
      for (name in qa.specs) {
        if (qa.done[name] === undefined && matches(qa.specs[name])) {
          qa.done[name] = performance.now() - qa.t0;
          (function (n) { afterPaint(function () { qa.donePainted[n] = performance.now() - qa.t0; }); })(name);
        }
      }
    }
  }
  var mo = new MutationObserver(check);
  mo.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  document.addEventListener("DOMContentLoaded", check);
  window.addEventListener("load", check);
  document.addEventListener("click", function (e) {
    if (qa.specs && qa.t0 === null) { qa.t0 = e.timeStamp; check(); }
  }, true);

  function desc(n) {
    if (!n) return "?";
    var c = n.className && typeof n.className === "string" ? "." + n.className.split(" ")[0] : "";
    return (n.nodeName || "#text").toLowerCase() + c;
  }
  function observe(type, cb, extra) {
    try {
      var o = new PerformanceObserver(function (l) { l.getEntries().forEach(cb); });
      var opts = { type: type, buffered: true };
      for (var k in extra) opts[k] = extra[k];
      o.observe(opts);
    } catch (e) { /* unsupported */ }
  }
  observe("layout-shift", function (e) {
    if (e.hadRecentInput) return;
    qa.cls += e.value;
    qa.shifts.push({
      t: Math.round(e.startTime), v: Math.round(e.value * 10000) / 10000,
      nodes: (e.sources || []).slice(0, 3).map(function (s) { return desc(s.node); })
    });
  });
  observe("paint", function (e) { if (e.name === "first-contentful-paint") qa.fcp = e.startTime; });
  observe("largest-contentful-paint", function (e) { qa.lcp = e.startTime; });
  observe("longtask", function (e) { qa.longTaskMs += Math.max(0, e.duration - 50); });
  observe("event", function (e) {
    if (e.name === "click" || e.name === "pointerup" || e.name === "pointerdown") {
      qa.events.push({ n: e.name, start: e.startTime, dur: e.duration, delay: e.processingStart - e.startTime });
    }
  }, { durationThreshold: 16 });

  qa.arm = function (specs) {
    qa.t0 = null; qa.done = {}; qa.donePainted = {}; qa.specs = specs; qa.armedAt = performance.now();
  };
  qa.snapshot = function () {
    var nav = performance.getEntriesByType("navigation")[0];
    var api = performance.getEntriesByType("resource")
      .filter(function (r) { return r.name.indexOf("/api/v1") !== -1; })
      .map(function (r) {
        return { url: r.name.replace(location.origin, ""), start: Math.round(r.startTime), dur: Math.round(r.duration) };
      });
    return JSON.parse(JSON.stringify({
      cls: qa.cls, shifts: qa.shifts, seen: qa.seen, painted: qa.painted, t0: qa.t0, armedAt: qa.armedAt,
      done: qa.done, donePainted: qa.donePainted, fcp: qa.fcp, lcp: qa.lcp, events: qa.events,
      longTaskMs: qa.longTaskMs,
      nav: nav ? { ttfb: nav.responseStart, dcl: nav.domContentLoadedEventEnd, load: nav.loadEventEnd } : null,
      api: api,
      jsHeapMb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null
    }));
  };
})();
`;

interface Snapshot {
  readonly cls: number;
  readonly shifts: ReadonlyArray<{ t: number; v: number; nodes: string[] }>;
  readonly seen: Record<string, number>;
  readonly painted: Record<string, number>;
  readonly t0: number | null;
  readonly armedAt: number | null;
  readonly done: Record<string, number>;
  readonly donePainted: Record<string, number>;
  readonly fcp: number | null;
  readonly lcp: number | null;
  readonly events: ReadonlyArray<{ n: string; start: number; dur: number; delay: number }>;
  readonly longTaskMs: number;
  readonly nav: { ttfb: number; dcl: number; load: number } | null;
  readonly api: ReadonlyArray<{ url: string; start: number; dur: number }>;
  readonly jsHeapMb: number | null;
}

interface Journey {
  readonly id: string;
  readonly title: string;
  readonly persona: Persona;
  readonly path: string;
  /** Pins the server clock (X-Test-Now) and the browser Date (page.clock) together. */
  readonly now?: string;
  /** Target-content markers; the FIRST key is the primary "meaningful paint". */
  readonly load: Specs;
  /** Optional steps run (untimed) after the cold load and before the key interaction. */
  readonly prepare?: (page: Page) => Promise<void>;
  /** The key interaction: a tap and the UI states that confirm it. */
  readonly interact: {
    readonly watch: Specs;
    /** The latency that counts against the 200 ms target (earliest of these markers). */
    readonly primary: readonly string[];
    readonly tap: (page: Page) => Promise<void>;
  };
  readonly setup?: (api: Api) => Promise<void>;
  readonly teardown?: (api: Api) => Promise<void>;
}

/** Tiny API helper for data setup/cleanup (outside the measured page). */
class Api {
  constructor(
    private readonly request: APIRequestContext,
    private readonly now?: string,
  ) {}

  async call(
    method: "GET" | "POST" | "PUT" | "DELETE",
    persona: Persona,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const response = await this.request.fetch(`/api/v1${path}`, {
      method,
      headers: {
        "X-Test-Identity": CLERK_ID[persona],
        "Idempotency-Key": randomUUID(),
        ...(this.now ? { "X-Test-Now": this.now } : {}),
      },
      ...(body === undefined ? {} : { data: body }),
    });
    const json: unknown = await response.json().catch(() => null);
    return { status: response.status(), json };
  }
}

const RSVP_EVENT = "qa-near-24h"; // instant-confirm, relative to seed time (open for ~19 h after reseed)

/**
 * Back to "no active RSVP" so every run starts from the same state. Fails fast when the
 * seed's near-term events were already closed: J6 pins X-Test-Now into 2027, and any request
 * under that clock lazily closes every event due before it, so reseed between runs
 * (bash scripts/qa/reset-and-seed.sh, or QA_SEED=1 vitest on your DB).
 */
async function resetRsvps(api: Api) {
  const before = await api.call("GET", "member", `/events/by-slug/${RSVP_EVENT}`);
  const status = (before.json as { event?: { status?: string } } | null)?.event?.status;
  expect(status, `${RSVP_EVENT} must be "scheduled": reseed the database before each run`).toBe(
    "scheduled",
  );
  for (const id of [RSVP_EVENT, "qa-near-nextweek"]) {
    await api.call("DELETE", "member", `/events/${id}/rsvp`);
  }
}

/** Teardown variant: never throws, never fails a finished journey. */
async function cleanRsvps(api: Api) {
  for (const id of [RSVP_EVENT, "qa-near-nextweek"]) {
    await api.call("DELETE", "member", `/events/${id}/rsvp`).catch(() => undefined);
  }
}

async function ready(page: Page, name: string, timeoutMs = 20_000) {
  await page.waitForFunction(
    (n) =>
      (window as unknown as { __qa: { painted: Record<string, number> } }).__qa.painted[n] !==
      undefined,
    name,
    { timeout: timeoutMs, polling: 50 },
  );
}

/** All animations (bcq-rise 180 ms etc.) finished, so the next CLS/latency number is clean. */
async function quiesce(page: Page) {
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
  await page.evaluate(`(async () => {
    for (let i = 0; i < 5; i++) {
      const running = document.getAnimations();
      if (running.length === 0) break;
      await Promise.allSettled(running.map((a) => a.finished));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  })()`);
}

const round = (n: number | null | undefined) =>
  n === null || n === undefined ? null : Math.round(n);

async function throttle(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_RATE });
  if (NET === "4g") {
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 40,
      downloadThroughput: (9 * 1024 * 1024) / 8,
      uploadThroughput: (1.5 * 1024 * 1024) / 8,
    });
  } else if (NET === "3g") {
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 150,
      downloadThroughput: (1.6 * 1024 * 1024) / 8,
      uploadThroughput: (750 * 1024) / 8,
    });
  }
}

function defineJourney(j: Journey) {
  test(`${j.id} ${j.title} [${j.persona}]`, async ({ page, request, browserName }, testInfo) => {
    test.skip(browserName !== "chromium", "CPU throttling needs CDP (chromium)");
    mkdirSync(OUT, { recursive: true });
    const api = new Api(request, j.now);
    await j.setup?.(api);
    try {
      await page.context().setExtraHTTPHeaders({
        "X-Test-Identity": CLERK_ID[j.persona],
        ...(j.now ? { "X-Test-Now": j.now } : {}),
      });
      if (j.now) await page.clock.setFixedTime(new Date(j.now));
      await page.addInitScript({
        content: PROBE_SOURCE.replace("__LOAD__", JSON.stringify(j.load)),
      });
      await throttle(page);

      // (a) cold navigation (fresh context = empty HTTP cache, no service worker)
      const primaryLoad = Object.keys(j.load)[0] ?? "";
      const response = await page.goto(j.path, { waitUntil: "commit" });
      expect(response?.ok(), `${j.path} HTTP status`).toBe(true);
      await ready(page, primaryLoad);
      for (const name of Object.keys(j.load)) await ready(page, name).catch(() => undefined);
      await quiesce(page);
      const loadSnap = await page.evaluate<Snapshot>("window.__qa.snapshot()");

      await j.prepare?.(page);
      await quiesce(page);

      // (b) the key interaction
      await page.evaluate((specs) => {
        (window as unknown as { __qa: { arm: (s: unknown) => void } }).__qa.arm(specs);
      }, j.interact.watch);
      await j.interact.tap(page);
      await page.waitForFunction(
        (names) => {
          const qa = (window as unknown as { __qa: { donePainted: Record<string, number> } }).__qa;
          return names.some((n) => qa.donePainted[n] !== undefined);
        },
        [...j.interact.primary],
        { timeout: 15_000, polling: 25 },
      );
      await page.waitForTimeout(700); // let late shifts / second-stage updates land
      await quiesce(page);
      const snap = await page.evaluate<Snapshot>("window.__qa.snapshot()");

      const painted = (n: string) => snap.donePainted[n];
      const primaryHits = j.interact.primary
        .map((n) => [n, painted(n)] as const)
        .filter((p): p is readonly [string, number] => p[1] !== undefined)
        .sort((a, b) => a[1] - b[1]);
      const [winner, interactionMs] = primaryHits[0] ?? ["", Number.NaN];
      const t0 = snap.t0 ?? Infinity;
      const clsLoad = snap.shifts.filter((s) => s.t < t0).reduce((a, s) => a + s.v, 0);
      const clsTap = snap.shifts.filter((s) => s.t >= t0).reduce((a, s) => a + s.v, 0);
      const worstEvent = Math.max(
        0,
        ...snap.events.filter((e) => e.start >= t0 - 1).map((e) => e.dur),
      );

      const row = {
        run: RUN_LABEL,
        device: testInfo.project.name,
        journey: j.id,
        persona: j.persona,
        cpuRate: CPU_RATE,
        net: NET || "none",
        ttfbMs: round(loadSnap.nav?.ttfb),
        fcpMs: round(loadSnap.fcp),
        lcpMs: round(loadSnap.lcp),
        coldPaintedMs: Object.fromEntries(
          Object.keys(j.load).map((n) => [n, round(loadSnap.painted[n])]),
        ),
        coldLongTaskMs: round(loadSnap.longTaskMs),
        interactionMs: round(interactionMs),
        interactionWinner: winner,
        interactionAllMs: Object.fromEntries(
          Object.keys(j.interact.watch).map((n) => [n, round(snap.donePainted[n])]),
        ),
        eventTimingMs: round(worstEvent),
        cls: Math.round(snap.cls * 10000) / 10000,
        clsLoad: Math.round(clsLoad * 10000) / 10000,
        clsInteraction: Math.round(clsTap * 10000) / 10000,
        shifts: snap.shifts.slice(0, 6),
        api: snap.api.map((a) => `${a.url}:${String(a.dur)}ms@${String(a.start)}`),
      };
      appendFileSync(RESULTS, JSON.stringify(row) + "\n");
      console.log(`[journey] ${JSON.stringify(row)}`);
      testInfo.annotations.push({
        type: "journey",
        description: `cold=${String(row.coldPaintedMs[primaryLoad])}ms tap=${String(row.interactionMs)}ms (${winner}) cls=${String(row.cls)}`,
      });

      expect
        .soft(Number.isFinite(interactionMs), "interaction confirmation never painted")
        .toBe(true);
      expect
        .soft(
          interactionMs,
          `${j.id} tap -> ${winner} painted (budget ${String(budgetFor(j.id))} ms)`,
        )
        .toBeLessThan(budgetFor(j.id));
      expect.soft(snap.cls, `${j.id} cumulative layout shift`).toBeLessThan(0.1);
    } finally {
      await j.teardown?.(api);
    }
  });
}

const stockholmToday = () =>
  new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });

/** Claim created fresh per run so the confirm tap is repeatable (the seed claims are one-shot). */
let claimAmount = 0;

// ---------------------------------------------------------------- 1
defineJourney({
  id: "J1",
  title: "share link -> event page -> RSVP tap -> confirmation",
  persona: "member",
  path: `/e/${RSVP_EVENT}`,
  load: {
    title: { sel: "#event-title", re: "Near-Term Quick Match" },
    goingButton: { sel: ".bcq-rsvp__actions button", re: "^Going$" },
  },
  interact: {
    watch: {
      confirmed: { sel: ".bcq-rsvp__head .bcq-chip", re: "Confirmed|Requested" },
      cancelButton: { sel: ".bcq-rsvp__actions button", re: "Cancel RSVP" },
    },
    primary: ["confirmed"],
    tap: async (page) => {
      await page.getByRole("button", { name: "Going", exact: true }).click();
    },
  },
  setup: resetRsvps,
  teardown: cleanRsvps,
});

// ---------------------------------------------------------------- 2
defineJourney({
  id: "J2",
  title: "inbox -> notification tap -> event detail",
  persona: "member",
  path: "/inbox",
  load: {
    list: { sel: "ul.bcq-inbox li.bcq-inbox__card", re: "Challenge Night" },
  },
  interact: {
    watch: {
      title: { sel: "#event-title", re: "Challenge Night" },
      rsvpReady: { sel: ".bcq-rsvp__actions button", re: "Going|Cancel RSVP" },
    },
    primary: ["title"],
    tap: async (page) => {
      await page
        .locator("button.bcq-inbox__trigger", { hasText: "Challenge Night" })
        .first()
        .click();
    },
  },
});

// ---------------------------------------------------------------- 3
defineJourney({
  id: "J3",
  title: "money page -> ledger list (+ How to Pay tap)",
  persona: "member",
  path: "/money",
  load: {
    ledger: { sel: 'ul[aria-label="Ledger entries"] li' },
    balance: { sel: ".bcq-money-balance__figure", re: "kr" },
  },
  interact: {
    watch: {
      payPanel: { sel: "#money-how-panel .bcq-pay-row, #money-how-panel .bcq-pay-card__fallback" },
    },
    primary: ["payPanel"],
    tap: async (page) => {
      await page.locator("button.bcq-pay-card__trigger").click();
    },
  },
});

// ---------------------------------------------------------------- 4
defineJourney({
  id: "J4",
  title: "home -> next event card -> RSVP status (quick Going)",
  persona: "member",
  path: "/",
  load: {
    unanswered: { sel: ".bcq-home__card", re: "Unanswered Events" },
    nextRsvps: { sel: ".bcq-home__card, .bcq-home__compact", re: "Next RSVPs" },
  },
  interact: {
    watch: {
      statusChip: {
        sel: ".bcq-home__divided-row",
        re: "Near-Term Quick Match.*(Confirmed|Requested)",
      },
      leftUnanswered: {
        sel: ".bcq-home__unanswered-item",
        re: "Near-Term Quick Match",
        absent: true,
      },
    },
    primary: ["statusChip", "leftUnanswered"],
    tap: async (page) => {
      await page
        .getByRole("button", { name: "Going to Near-Term Quick Match", exact: true })
        .click();
    },
  },
  setup: resetRsvps,
  teardown: cleanRsvps,
});

// ---------------------------------------------------------------- 5
defineJourney({
  id: "J5",
  title: "admin claims queue -> confirm a claim -> row updates",
  persona: "admin",
  path: "/admin/money/claims",
  load: {
    queue: { sel: 'ul[aria-label="Pending payment claims"] li' },
  },
  interact: {
    watch: {
      rowGone: {
        get sel() {
          return 'ul[aria-label="Pending payment claims"] li';
        },
        get re() {
          return `Filler 20${String(claimAmount)} kr`;
        },
        absent: true,
      },
      toast: { sel: ".bcq-toast", re: "Payment confirmed" },
    },
    primary: ["toast", "rowGone"],
    tap: async (page) => {
      await page
        .getByRole("button", { name: `Confirm Filler 20 ${String(claimAmount)} kr` })
        .click();
    },
  },
  setup: async (api) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      claimAmount = 500 + Math.floor(Math.random() * 480);
      const res = await api.call("POST", "filler20", "/me/payment-claims", {
        amountSek: claimAmount,
        paidOn: stockholmToday(),
        note: `journey probe ${String(claimAmount)}`,
      });
      if (res.status === 201) return;
    }
    throw new Error("could not create a throw-away payment claim for J5");
  },
});

// ---------------------------------------------------------------- 6
defineJourney({
  id: "J6",
  title: "admin events review: closed event details (list -> tap -> attendees)",
  persona: "admin",
  path: "/events/qa-thu-0325",
  // 30 min after RSVP close (2027-03-24T17:00Z), 30 min before start: the "closed, review" window.
  now: "2027-03-24T17:30:00Z",
  load: {
    title: { sel: "#event-title", re: "Thursday Mixed 25 Mar" },
    attendees: { sel: ".bcq-attendees__list li" },
  },
  prepare: async (page) => {
    // Untimed SPA hop to the list, so the timed tap is the list -> closed-event-detail step.
    await page
      .getByRole("navigation", { name: "Primary" })
      .getByRole("link", { name: /Events/ })
      .click();
    await page.locator("a.bcq-events__item", { hasText: "Thursday Mixed 25 Mar" }).waitFor();
  },
  interact: {
    watch: {
      title: { sel: "#event-title", re: "Thursday Mixed 25 Mar" },
      attendees: { sel: ".bcq-attendees__list li" },
    },
    primary: ["title"],
    tap: async (page) => {
      await page.locator("a.bcq-events__item", { hasText: "Thursday Mixed 25 Mar" }).click();
    },
  },
});

// ---------------------------------------------------------------- 7
defineJourney({
  id: "J7",
  title: "captain series view -> pass holders list (+ holder tap)",
  persona: "captain",
  path: "/admin/terms/series/qa-series-wait",
  load: {
    passHolders: { sel: ".bcq-pass-holders-row", re: "Filler 11" },
  },
  interact: {
    watch: {
      holderLedger: { sel: "#admin-ledger-title" },
      holderError: { sel: ".bcq-state--error, .bcq-state--empty" },
    },
    primary: ["holderLedger", "holderError"],
    tap: async (page) => {
      await page.locator("a.bcq-pass-holders-row", { hasText: "Filler 11" }).click();
    },
  },
});
