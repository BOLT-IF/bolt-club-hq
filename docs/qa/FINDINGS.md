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

## I1 — Correctness core: RSVP, money, authz, time (2026-12-02, running)

Method: 4 read-only collector agents produced fact sheets (/tmp/i1-facts/{rsvp,money,authz,time}.md), coordinator closed the static UNKNOWNs, then probe tests under `tests/qa/` execute the leads (run: `DATABASE_URL=… npx vitest run --config tests/qa/vitest.config.ts`). Probes are NOT in CI: a probe may fail on purpose while proving a bug.

Static round results (before execution): zero strict Clock-rule violations; every registered route carries a guard and `core/route-guard.test.ts` enforces it; `originGuard` IS mounted on `/api/v1/*` (app.ts:19); erasure pseudonymises `clerk_user_id` (erasure.ts:252) so erased members cannot authenticate with their old id.

```
### F-I1-001: Scheduler drops future wake-ups scheduled during a due run
Sev: S2 · Lens: member | engineer · Area: scheduler · Status: confirmed (failing probe test)
Where: src/worker/scheduler/schedule.ts:62-67 (markDue writes only when earlier), src/worker/scheduler/run.ts:208-212 (delete after read)
Repro: tests/qa/scheduler-probes.db.test.ts "keeps a future wake-up scheduled by a hook during a due run" — fails: readNextDue returns null after the run instead of the future instant.
Expected / Actual: a hook calling markDue(future) during a due run arms the next wake-up / the value is never written (stored value is still the past trigger, so "earlier wins" rejects it) and the stale key is then deleted — the wake-up is gone.
Impact: reminders (reminders/tick.ts:10), rsvp-close (close-tick.ts:20), push retries (push-cron.ts:64), attendance alerts (alert-tick.ts:81) can all lose their next wake-up; latency until the next request-path markDue or the 24h maintenance run (run.ts:157). A member's "RSVP closes in 2h" reminder can arrive a day late or never.
Evidence: probe output above; /tmp/i1-facts/time.md §1.
Suggested fix: let a due run clear the served `next_due_at` BEFORE hooks run (so markDue writes cleanly), and re-put the served value if the run fails so retry semantics stay. Alternative: markDue gains a now param and treats a stored value already in the past as absent. · Effort S
Cost-benefit: small fix, removes a whole class of silently-late notifications.
```

```
### F-I1-002 (candidate): RSVP invariants depend solely on the event FOR UPDATE lock — no unique (event_id, member_id) index
Sev: S2-if-confirmed · Lens: engineer · Area: rsvp · Status: probe in flight (rsvp-probes #2)
Where: db/schema/club.ts (rsvp table, no unique index), src/worker/rsvp/model.ts:183-210
Note: every write path locks the event row first, so the lock likely holds; the missing DB constraint is the invariant's single point of failure. The parallel-duplicate probe decides whether it is theoretical.
Suggested fix if confirmed-or-not: add the unique index anyway (belt and braces; AGENTS.md rule 5 spirit). · Effort S
```

Other static leads pending execution probes: refill asymmetry between claim.ts:172/180 and postclose.ts:279/287 (possible wrong refund target); stored tier trusted after pass revocation (close.ts:106, claim.ts:82 — member not recharged); offer-phase silently demotes surplus offered rows to waitlisted (claim.ts:240-254) with no notification; canImmediateConfirm confirms past the promote cutoff when the waitlist is empty (postclose.ts:491 vs promote.ts:32); server/client DST disagreement for the repeated hour 2027-10-31 02:30 (recurrence.ts:97-106 gives 00:30Z, app stockholm.ts:21-27 gives 01:30Z); poll closesAt parsed in the browser zone (AdminPollsPage.tsx:74); five separate Stockholm-offset implementations.

Product decisions to confirm with Ashok (not bugs until confirmed): captains see passholders' paymentRef (rendered in SeriesPage.tsx:305); admins see erased/pseudonymised rows in /admin/members; RSVP close wall time shifts by 1h on the day before DST transitions (recurrence.ts:144-145); "24h before" is absolute 24h, not same-wall-clock-time.

### Executed probe results (tests/qa/, run via tests/qa/vitest.config.ts)

**Authz matrix — CLEAN.** 54 route variants x 8 personas, 0 mismatches (tests/qa/authz-matrix.db.test.ts, passing). originGuard verified live (403 bad_origin on foreign Origin); erased personas stop at every guard except a data-free /me stub; event-edit and attendance rights correctly follow canManageEvent (admin / one-off creator / own-series captain); paymentRef is admin-only on profile PATCH; no event-existence leak (404 uniformly for missing ids). This file is a permanent executable authz regression matrix.

**RSVP races/boundaries — 19 probes, 15 pass.** The event FOR UPDATE lock held under a 20-way concurrent duplicate-PUT race (one row), the last-spot race partitions correctly, claim races produce exactly one winner with exactly one charge, and all boundary instants (rsvpCloseAt, materialChangeAt+24h) flip exactly as documented.

```
### F-I1-003: Late immediate-confirm after cutoff never refunds the late-canceller (double charge)
Sev: S2 · Lens: member (money) · Area: rsvp/postclose · Status: confirmed (failing probe P8c)
Where: src/worker/rsvp/postclose.ts:414 (processRefills only in auto phase), :418+ (offer-phase branch returns without refills), :577 (putLateRsvp passes newlyConfirmed)
Repro: tests/qa/rsvp-probes.db.test.ts P8c (control P8b at +31h refunds correctly). Event past promote cutoff; member A confirmed+charged then late-cancels (outside free window); member B PUTs after cutoff, waitlist empty, seat free -> B confirmed+charged; A's charge never reversed.
Expected / Actual: one seat, one active charge / two members charged for the same seat; A stays at net +fee until some later refill path happens to run.
Suggested fix: run processRefills in the offer-phase branch of putLateRsvp too (or unconditionally after any post-close confirm). · Effort S
```

```
### F-I1-004: Claim-path refill refunds the wrong target when a guest cancelled before the host
Sev: S2 · Lens: member (money) · Area: rsvp/claim · Status: confirmed (failing probe P5-A2)
Where: src/worker/rsvp/claim.ts:172 (guest refill time = hostCancelledAt ?? g.requestedAt, ignores g.cancelledAt) vs postclose.ts:279 (uses g.cancelledAt first)
Repro: tests/qa/rsvp-probes.db.test.ts P5-A2 (P5-A1 postclose variant passes). Host+guest both late-cancel, guest first; a claim triggers the claim-path refill; the HOST's charge is reversed instead of the guest's (member-before-guest tiebreak on equal timestamps).
Expected / Actual: earliest-cancelled target refunded first (postclose semantics) / wrong member refunded on the claim path.
Suggested fix: make claim.ts:172 use g.cancelledAt ?? hostCancelledAt ?? g.requestedAt, matching postclose.ts:279. · Effort S
```

```
### F-I1-005: Pass revoked between rsvpCloseAt and the close tick leaves tier 1 — member pays nothing
Sev: S3 · Lens: admin (treasurer) · Area: passes/rsvp · Status: confirmed (failing probe P4b)
Where: src/worker/passes/model.ts:186 (downgrade filters rsvpCloseAt > now), src/worker/rsvp/close.ts:106 (stored tier trusted)
Repro: tests/qa/rsvp-probes.db.test.ts P4b (P4a pre-close revoke works; P4c post-close revoke is a documented product question). Revoke lands after rsvpCloseAt but before the lazy close tick: downgradedRsvps=0, tier stays 1, close charges nothing while the pass charge was reversed on revoke.
Suggested fix: include not-yet-closed events in the downgrade filter (rsvpCloseAt > now OR closedProcessedAt IS NULL). Product call needed for already-closed events (P4c). · Effort S
```

```
### F-I1-006: Members who lose an offer race are silently demoted to waitlisted
Sev: S3 (UX) · Lens: member · Area: rsvp/claim · Status: confirmed (failing probe P7)
Where: src/worker/rsvp/claim.ts:240-254 (clearRemainingOffersIfFull), no notification anywhere in claim.ts or capacity.ts:420+
Repro: tests/qa/rsvp-probes.db.test.ts P7. Post-close capacity raise offers ALL waitlisted (3 offered for 1 seat); the first claim demotes the other two to waitlisted with zero inbox/push signal.
Expected / Actual: demoted members learn their offer vanished / they discover it on their next app open.
Suggested fix: notify demoted members in clearRemainingOffersIfFull (category event_changes). · Effort S
Also note P1b: all tier-1 members are told "confirmed" pre-close with no seat counting (model.ts:216, documented in rsvp.md:18) — four of six get silently demoted at close. Same notification gap, bigger audience. Consider capping pre-close confirmations or setting expectations in copy.
```

```
### F-I1-007: No unique index on rsvp(event_id, member_id) — lock held, invariant unenforced at DB level
Sev: S4 (hardening) · Lens: engineer · Area: rsvp/db · Status: probe passed (lock holds under 20-way race); constraint still missing
Where: db/schema/club.ts (rsvp table), src/worker/rsvp/model.ts:183-194
Suggested fix: add the unique index (migration) as belt-and-braces for the invariant the lock currently guarantees alone. · Effort S
```


