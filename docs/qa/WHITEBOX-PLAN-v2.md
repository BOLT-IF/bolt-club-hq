# BOLT HQ: Whitebox Deep-Dive Plan (v2, fresh)

Drafted 2026-12-02 against `main` at `67290be`. Written from scratch; does not build on `WHITEBOX-PLAN.md`.
Findings go in `docs/qa/FINDINGS.md` (one file, append-only per iteration).

## 0. The bet

Don't test 39 routes x 8 personas evenly. That's ~300 cells of mostly-green busywork. Spend effort where bugs actually are:

- **Fix history says RSVP is the hot zone.** Of 39 `fix:` commits since 2026-11-01, `rsvp` leads (6), then `auth` and `share` (3 each, all about Clerk readiness and redirects), then `privacy`, `members`, `club-fees`. Seven of the last fifteen commits are fixes. That's a system that is still settling, not one ready for a polish pass.
- **Size says the UI is under-factored.** Seven files are 730 to 1,020 lines (`AdminPollsPage`, `HomePage`, `AdminClubFees`, `AdminAudit`, `rsvp/postclose.ts`, `inbox/routes.tsx`, `AdminMemberLedger`). Big files hide state bugs and cost agents context on every edit.
- **Context cost is real.** `AGENTS.md` makes every agent read ~236 KB of docs first, and `DECISIONS.md` alone is 130 KB (621 lines). That cost is paid on every task, forever.

So the order is: correctness of RSVP, money, and auth first. Then the feel of the five screens members use weekly. Then cost and maintainability. Polish last.

## 1. Lenses and what "good" means

| Lens | Bar |
|---|---|
| Member (and guest on a share link) | RSVP in 1 tap from WhatsApp or push. No spinner over 300 ms on Home. Never unsure whether you're going or what you owe. One push per event, never a duplicate. |
| Admin (treasurer, captain) | Any weekly task in 3 taps or fewer. Destructive actions confirm, undo, or both. Ledger and audit agree to the krona. Bulk work needs no repeated forms. |
| Engineer / operator | Every request inside the free-tier CPU cap with room to spare. An idle cron tick does almost nothing. First-load JS stays small. An agent can change one area after reading under 30 KB of docs. |

## 2. Prerequisites (blockers found while drafting)

1. **Postgres runtime: resolved.** Rancher Desktop provides Docker at `~/.rd/bin/docker`. QA shells run `export PATH="$HOME/.rd/bin:$PATH"` before `docker compose up -d postgres`.
2. **`ENV`: resolved, no change to `wrangler.jsonc`.** `ENV: "prod"` stays (it tags Sentry/Cloudflare logs; previews already override to `"dev"`). For the local QA run, create a gitignored `.dev.vars` containing `ENV=test`. `wrangler dev` / the Vite plugin let it override `vars` locally only, which turns on `X-Test-Identity` personas. The I0 harness checks that `.dev.vars` exists and that `ENV=test` before seeding, and never commits it.
3. **Clock control.** Workers code uses injected `Clock`, but nothing lets a running app jump in time. Add a test-only override, gated on `ENV=test` like test identity, plus a guard test proving prod ignores it. Without it, close, refill, 24h-cancel, and DST tests can't be driven end to end.
4. **Seed script.** None exists. Write `scripts/qa/seed.ts` (deterministic, idempotent, local DB only, refuses `neon.tech` unless it's the QA branch).
5. **Tool access from the agent sandbox.** `gh` and the Playwright browser cache need escalated permission. Grant them once at the start of the run.

## 3. Iteration loop

Every iteration runs the same five steps. Iterations differ only in what they target.

```
Collect -> Probe -> Triage (council) -> Fix batch -> Re-verify + promote tests
```

- **Collect** (low-cost agents, parallel): read code and docs for the target areas and produce fact sheets: endpoints, guards, writes, queries, client calls, and UI states per screen. Facts only, no opinions.
- **Probe** (mid-tier agents, parallel by area): run the checks in §4 against the fact sheets and the running app. Every finding gets a repro.
- **Triage** (2 to 3 high-effort reviewers, fresh context, findings only): dedupe, challenge severity, kill false positives, rank by `severity x weekly reach / effort`. Reviewers get findings plus evidence, never the full repo.
- **Fix batch**: `fix/<slug>` PRs, one finding each (or one tight cluster), regression test first, per `AGENTS.md`.
- **Re-verify**: rerun repros and the affected suites. A repro script that caught a real S1/S2 gets promoted into CI. Everything else stays in `tests/qa/` so CI time stays flat.

**Stop rule:** two consecutive iterations with no new S1/S2 findings, and the S3 rate falling.

## 4. Iterations

### I0. Baseline and harness (prerequisite work)

- Unblock §2 items 1 to 4.
- Run typecheck, lint, all Vitest projects, Playwright on three projects, build, `npm audit`. Record pass/fail, duration, and flaky retries. Three runs, so flakiness is measured, not guessed.
- Coverage per Vitest project, joined to a route/endpoint map: which endpoints have no db-level test, and which screens have no UI test.
- Cost baseline: client chunk sizes (gzip), Worker bundle size, SW precache list, queries per request on Home/Events/Money/Inbox (query logger in test env), CPU per request for the top 10 endpoints.

Exit: `FINDINGS.md §Baseline` table, plus a ranked coverage-gap list that sets I1 priorities.

### I1. Correctness core: RSVP, allocation, money, auth

The areas that hurt most when wrong and that keep needing fixes.

| Probe | Method |
|---|---|
| RSVP state machine | Derive the full state table (none / requested / confirmed / offered / declined / cancelled / waitlisted) from `src/worker/rsvp/`. Property-test every transition with `fast-check` against an oracle model: capacity never exceeded, FIFO refill, 24h free-cancel boundary at exactly 24h ± 1 s, capacity reduction, material change, event cancel. |
| Races | 10 to 20 parallel requests for the last spot, claim-a-spot vs refill, push quick action vs in-app tap, double-submit of payment claim, admin confirm while member cancels. Assert DB invariants after each, not just status codes. |
| Money invariants | Integer kronor end to end. Ledger append-only, enforced by trigger. Every write behind an idempotency key with a request hash. Balance is identical across `/me/ledger`, admin balances, Money screen, and member ledger. Club fee proration and discount edges. |
| Authz matrix (API only) | Generate from the route registry: every endpoint x {anonymous, pending, member, captain-other-series, captain-own, admin, exited, erased}. Plus `:id` swap (IDOR) on every member-scoped param. Generated, not hand-written, so it stays complete. |
| Auth and share boot | The Clerk readiness, redirect-loop, and 2.5 s timeout family (#174 to #176). Cold deep link, expired session, slow Clerk, Clerk down, installed iOS PWA standalone. Intent survives sign-in and lands on the right event. |
| Time | Grep for `Date.now()` / `new Date()` outside `Clock`. Drive the clock across 2027-03-28 and 2026-10-25 (DST): event display, close time, reminder time, cron window. |

### I2. The weekly member and admin journeys ("buttery")

Only the journeys that run every week, measured, not eyeballed.

| # | Journey | Measured |
|---|---|---|
| J1 | WhatsApp link to RSVP (cold, signed out) | Taps, wall time, redirect count, OG preview correct |
| J2 | Push to "RSVP" / "Not going" from lock screen | Idempotent, inbox and Home reflect it without a refresh |
| J3 | Open app, see "am I going, what do I owe" | Time to meaningful Home, layout shift, requests fired |
| J4 | Pay: see balance, claim payment, admin confirms | Taps both sides, state sync, copy clarity |
| J5 | Admin weekly: close check, attendance marking, refill, broadcast | Taps per task, bulk actions, undo/confirm on destructive actions |
| J6 | Join request to approved to first RSVP | Dead ends, push onboarding shown exactly once |
| J7 | Poll with image: create, vote, change vote, close | Upload limits, optimistic update, image cache headers |

For each: Playwright trace on a mid-range Android profile (4x CPU throttle, Fast 3G) and iPhone/WebKit. Measure INP (< 200 ms), CLS (< 0.1), tap-to-feedback (< 100 ms), and whether the write is optimistic. Check double-tap protection, disabled state while in flight, focus return after sheets, and scroll restore on back.

### I3. Pixel, accessibility, copy (every route)

Now cover all 39 routes, but cheaply:

- Automated screenshot sweep: every route x {member, admin} x {360, 390, 430, 1280} x {WebKit, Chromium}. Visual diff between iterations. Humans and the council look only at diffs and the worst offenders.
- Lint-style checks for `docs/PWA_UI_Rules.md`: raw hex or inline styles outside `ui.css`, button tier misuse, input font under 16px, touch targets under 44px, missing empty/error/loading states (one script, not manual review).
- axe on every route, a keyboard-only pass, 200% zoom, `prefers-reduced-motion`. WCAG 2.2 AA including 2.5.8 target size.
- Copy: same term everywhere (pass, term, series, session), `kr` formatting, Stockholm dates with weekday, and every error says what to do next.

### I4. Operations and failure

- Cron: simulate a week of ticks; each hook runs once per due window, re-runs are idempotent, and an idle tick touches nothing beyond one KV read.
- Hyperdrive connection pressure: close tick + cron + 20 concurrent users.
- Offline and SW: airplane mode per tab, SW update while open, stale client after deploy, `/me` never cached.
- Dependency failure: Postgres down (`/healthz/ready` 503 and UI message), R2 failure, push 410 cleanup, Clerk slow or down.
- Backups: the restore drill has never run (`CHECKPOINT.md` §3). Treat that as an S2 finding until it passes once.

### I5. Maintainability and context cost

| Target | Proposal to evaluate |
|---|---|
| Agent read list (~236 KB) | Replace with `docs/INDEX.md` (< 5 KB) that routes to per-area docs. Archive `DECISIONS.md` older than 60 days into `docs/history/`. Measure tokens before and after. |
| 700 to 1,000 line files | Split by state ownership (data hook, list, sheet). Each split ships with its existing tests green. |
| API client duplication | Inventory `src/app/api/*` vs per-route `*Api.ts`. One fetch wrapper for errors, timeouts, and idempotency keys. |
| Dead code and deps | Unused exports, unused deps, `spike/` leftovers. |
| Test cost | Slowest 10 tests, flaky list from I0. Promote/demote E2E vs db tests so CI time doesn't grow. |

## 5. Agent model and token budget

| Role | Model tier | Count | Gets |
|---|---|---|---|
| Collectors | Low-cost (Haiku / Luna class) | 1 per area, up to 6 | One area's code + its `docs/areas/*.md`. Never `docs/history/`, `DECISIONS.md`, `worker-configuration.d.ts`, `node_modules`, `dist`. |
| Probers | Sonnet class, high effort | 1 per area | Fact sheet + checklist + running app |
| Council | Opus class, max effort | 2 to 3, independent | Findings + evidence only; one plays "member", one "treasurer", one "staff engineer" |

Areas: (a) RSVP / allocation / events, (b) money / passes / club fees / ledger, (c) auth / members / share / privacy, (d) notifications / push / reminders / scheduler, (e) polls / media / inbox, (f) shell / UI kit / SW / install.

Rough budget: I0 ~0.5 M tokens, I1 ~1.5 M, I2 ~1 M, I3 ~1 M (screenshots dominate, so diff-only review), I4 + I5 ~0.7 M. About 5 M for the first full pass. Re-verify loops cost ~10 to 20% of that each.

## 6. Severity

| Sev | Meaning |
|---|---|
| S1 | Wrong money, data leak, auth bypass, data loss. Immediate heads-up, not batched. |
| S2 | Weekly journey blocked or wrong (lost RSVP, duplicate push, share-link loop, no working restore). |
| S3 | Works but slow, confusing, or inconsistent. |
| S4 | Polish, cost headroom, maintainability. |

## 7. Finding format

```
### F-<iter>-<nnn>: <title>
Sev · Lens · Area · Status
Where: file:line or route + persona
Repro: steps, seed, clock time (script path if any)
Expected / Actual
Evidence: trace, screenshot, query count, CPU ms
Fix: 1-2 lines · Effort S/M/L
```

## 8. What this plan deliberately doesn't do

- Real-device QA and Clerk production (S0.6) are covered by `LAUNCH.md`.
- Load beyond club scale (~150 members).
- A full persona x route matrix in the UI. The authz matrix is generated at API level, where it's cheap and exhaustive; the UI gets journeys and sweeps.
