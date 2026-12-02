# BOLT HQ: Whitebox Deep-Dive Findings

Working log for [`WHITEBOX-PLAN-v2.md`](./WHITEBOX-PLAN-v2.md). One file, appended per iteration.
Format per plan §7. Fixes land as `fix/<slug>` PRs after triage; findings are recorded, not fixed, in-iteration.

## I0 — Baseline & harness (2026-12-02, `main` @ `67290be`)

### Baseline

Local stack: Docker Postgres 18 (Rancher Desktop, `~/.rd/bin`), `wrangler dev --local` with `.dev.vars` (`ENV=test`), deterministic seed (`scripts/qa/reset-and-seed.sh`). `npm audit` is unusable on this machine (internal npm registry returns 403 for the advisory API) — treated as an environment caveat, not an app finding. Baseline e2e ran with `.dev.vars` present (worker `ENV=test`); CI runs `ENV=prod` — no spec sends the test headers, so results are comparable, but it is a divergence to remember.

| Gate | Result | Notes |
|---|---|---|
| typecheck | pass (7 s) | app + worker + node configs |
| lint (eslint + prettier) | pass (19 s) | |
| vitest domain+ui | pass (7 s) | 68 files / 474 tests |
| vitest worker | pass (7 s) | 40 files / 272 tests |
| vitest db | pass (103 s) | 50 files / 494 tests |
| build | pass (2 s) | see cost baseline |
| e2e (Playwright, 3 projects) | **FAIL — varies per run** | run 1: 5 failed / 95 passed; runs 2–3: 1 failed / 94–95 passed; all failures are axe `color-contrast` (see F-I0-001/F-I0-002) |
| `npm audit` | blocked (env) | internal registry 403 |

### Cost baseline (plan I5 targets in parentheses)

- Client first-load JS: **182 KB gzipped** (target < 200 KB) — passing with ~9% headroom; single `index-*.js` bundle, no route-level code splitting.
- CSS: 15 KB gz. `sw.js`: 2 KB. SW precache: 16 entries / 1,082 KB raw.
- Worker bundle (wrangler dev report): 356.91 KiB raw across 3 modules.
- e2e suite runtime: 14–25 s per run (3 browser projects, mocked APIs).
- Route x test map: **every client route dir appears in at least one e2e spec**. Worker-side, the naive "no test sibling" scan overstates gaps (many files are covered via area-level `*.test.ts` and `tests/scenarios/`); the accurate endpoint-level map is an I1 deliverable.

### Harness built and verified (I0 deliverables)

- **`X-Test-Now` clock override** (`feat/qa-test-clock`): pins per-request `Clock` when `ENV=test`; throws under other ENVs or on non-ISO values (mirrors `X-Test-Identity`). Verified live: `qa-mon-0322` flips `scheduled → closed` exactly when the pinned instant passes its `rsvpCloseAt`.
- **Personas via `X-Test-Identity`**: anonymous → 401, pending applicant → 403 on admin routes, admin persona → real member row. Unknown identity creates a pending member row (direct sign-in flow, intended per #78) — useful for J2, also means every stray header value mints rows in the test DB.
- **Seed** (`feat/qa-seed`): `scripts/qa/reset-and-seed.sh` drops/recreates local `club_test`, migrates, loads a deterministic dataset (37 members incl. personas P1–P7, 19 events across the 2027-03-28 DST change + near-term block, 9 ledger rows, 4 payment claims, club fees, 2 polls, push subs, prefs, reminder rules, audit entries).

### Findings

```
### F-I0-001: Ghost button and admin screens fail WCAG AA color contrast
Sev: S3 · Lens: member | admin · Area: ui/a11y · Status: open
Where: src/app/components/ui/ui.css:204 (.bcq-btn--ghost), src/app/components/install/install.css:1 (.bcq-install bg var(--bcq-card))
Repro: npx playwright test --project=Android s7.1-share.spec.ts (any local run); also s6.5b-reminders (all 3 projects) and s5.3-passes (Android)
Expected / Actual: axe serious=0 / color-contrast violations. Share screen evidence: `.bcq-btn--ghost` "Not now" fg #bb6421 on #fefefe = 4.19:1 (needs 4.5:1).
Evidence: test-results/s7.1-share-share-link-flow-9dacd-member-sees-request-to-join-Android/error-context.md
Note: token --bcq-brand-deep is #b45309 (4.6:1 on white, passes) but axe measured #bb6421 — where the rendered color diverges from the token is part of the fix investigation (join-page context or an ancestor filter/opacity).
Fix: darken ghost ink or background to reach 4.5:1; pin the token-vs-rendered divergence first. · Effort S
```

```
### F-I0-002: The a11y CI gate is not actually gating
Sev: S3 (high priority) · Lens: engineer · Area: ci · Status: open
Where: .github/workflows/ci.yml e2e-tests job + tests/e2e/*.spec.ts axe checks
Repro: local `npx playwright test` three times on 67290be: failures vary run-to-run (5 → 1 → 1, different specs each time); CI on the same commit is green.
Expected / Actual: deterministic a11y results / nondeterministic locally, invisible in CI.
Evidence: this file's baseline table; docs/qa/baseline-2026-12-02.md
Mechanism hypothesis (to pin in I2/I3): timing-dependent components (InstallPrompt mounting late) change which elements exist when axe analyzes; CI retries (2) plus slower CI machines may consistently miss the violating state. A gate that only passes because the violation renders late is not a gate.
Fix: make axe runs deterministic (dismiss gate InstallPrompt explicitly in specs / wait for stable state), then re-check whether CI still passes. · Effort S–M
```

```
### F-I0-003: @cloudflare/vitest-pool-workers is deprecated (renamed to vitest-plugin)
Sev: S4 · Lens: engineer · Area: ci/maintainability · Status: open
Where: vitest.config.ts; warning printed on every db-project run
Expected / Actual: supported test pool / package "will not receive future updates"
Fix: `npx @cloudflare/codemods vitest:pool-workers-to-vitest-plugin` migration in a quiet window. · Effort S
```

```
### F-I0-004: First-load JS has little headroom under the 200 KB budget
Sev: S4 · Lens: engineer (member on mid-range Android) · Area: perf/cost · Status: open
Where: vite build output (single index-*.js, 182 KB gz)
Expected / Actual: route-level code splitting per plan I5 / one bundle for all 39 routes + Clerk
Fix: I5 — check chunk composition; consider lazy route modules for admin-only screens. · Effort M
```

```
### F-I0-005: Agent read-list is ~236 KB before any task starts
Sev: S4 · Lens: engineer · Area: maintainability/context cost · Status: open
Where: AGENTS.md required reading: CHECKPOINT 12 KB, STATUS 8 KB, DECISIONS 130 KB (621 lines, newest-first single file), PLAN 33 KB, STORIES 38 KB, PWA_UI_Rules 13 KB
Fix (I5 proposal): docs/INDEX.md < 5 KB; archive DECISIONS entries older than 60 days into docs/history/; measure token cost before/after. · Effort S–M
```

Open questions queued for I1: exact CI-vs-local axe divergence mechanism (F-I0-002); endpoint x persona authz matrix (generated); RSVP state-machine property tests; the token-vs-rendered color divergence (F-I0-001).
