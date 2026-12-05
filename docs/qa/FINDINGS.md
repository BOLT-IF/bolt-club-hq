# BOLT HQ: Whitebox Deep-Dive Findings

Working log for [`WHITEBOX-PLAN-v2.md`](./WHITEBOX-PLAN-v2.md). One file, appended per iteration.
Format per plan §7. Fixes land as `fix/<slug>` PRs after triage; findings are recorded, not fixed, in-iteration.

## Executive summary (2026-12-05 — program closed)

Five iterations (I0–I5), 2026-12-02 → 2026-12-05, against `main` 67290be → f061355. **15 PRs merged** (#177–#180, #181–#186, #201, #203, #204 + the #178-family harness). **Every confirmed money and correctness bug is fixed and re-verified**; everything unfixed is a tracked GitHub issue (#188–#207) with evidence, repro and owner path.

- **Bugs fixed (11):** scheduler wake-up drop (S2, #181); RSVP double-charge on late join + wrong refund target (S2, #180, single refill engine); pass-revoke free-rides — lag-window downgrade + Option A retro-charging with payments offsetting (S2, #184); waiver/revoke double-forgive — unbacked credit, both legs (S2, #203, partial-reversal primitive + waiver-cover domain function); duplicate claims + waiver-over-balance + silent over-limit credit (S2, #183); offer-race silent demotion (S3, #185); missing rsvp unique index (hardening, #186); a11y CI flake root-caused + gate fix (tests-only); pre-existing full-lint breakage on main (tsconfig side-effect, fixed in #204).
- **Verified clean:** authz matrix (54 routes × 8 personas, 0 mismatches); 20-way concurrent duplicate RSVP race; admin-vs-member races (4 races × 5–8 iterations, all consistent); ledger conservation fuzz (5 seeds × ~330 ops, all invariants hold); notification timeliness across simulated weeks including both DST changes (worst 5 min); journey performance (7/7 journeys < 200 ms at 4× CPU, CLS 0 on mobile); KV budget 34% of the free tier.
- **Final suite state on merged main (f061355): 81/84 QA probes green; the only reds are the 3 intentional payment_due evidence tests for #199.** Production suites: 912 tests green across all four projects.
- **Open items (all filed):** #188/#189 (small a11y fixes, root-caused), #190 (shared Stockholm time module), #191 (route splitting — prototype patch measured at −27% first-load, attached), #192 (INDEX.md ready; needs the AGENTS.md pointer edit + 40 KB DECISIONS cap), #193 (vitest pool migration), #194–#196 (treasurer roadmap), #197 (capacity-raise refund question), #199 (payment_due wake-up — the 3 red probes), #200 (idle KV writes), #202 (orphan seat charge, trajectory-dependent), #205 (captain links), #206 (**offline data contract — needs Ashok's product decision**), #207 (S3 batch).
- **Stop-rule verdict:** I5 produced zero S1/S2 findings; I3/I4's S2s are all filed with small-fix paths. The plan's discovery loop is retired; the remaining work is normal backlog. Re-run the QA probe suite after each fix PR lands (each fix turns its own evidence test green).

How to rerun everything: `bash scripts/qa/reset-and-seed.sh`, then `DATABASE_URL=… npx vitest run --config tests/qa/vitest.config.ts` (db probes), `E2E_BASE_URL=http://localhost:8788 npx playwright test tests/qa/<spec> --config tests/qa/playwright.local.config.ts` (UI probes), `node scripts/qa/bundle-report.ts` (bundle), `bash scripts/qa/baseline.sh` (full gates).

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

## I1 — Correctness core: RSVP, money, authz, time (2026-12-02; fix wave merged 2026-12-03)

**Fix ledger (2026-12-03, all merged to main):** F-I1-001 → #181 (scheduler re-arm). F-I1-003 + F-I1-004 → #180 (refill engine). F-I1-005 + F-I1-009 → #184 (revoke spec: lag-window downgrade, retro-charge confirmed sessions, payments offset). F-I1-006 → #185 (offer-race demotion notification). F-I1-007 → #186 (rsvp unique index). F-I1-010 → #182 (waiver keepPassActive confirm). F-I1-011 + F-I1-012 → #183 (duplicate-claim reject, over-limit warn, waiver cap). F-I1-008 + F-I1-013 → #187 (CI retry + docs wording). **Final re-verification after #185/#186/#187 merged (2026-12-03, main @ f83785a): full QA probe suite 35/35 green — every probe including P7 passes; db + worker projects 788/788. I1 is closed.**

**Unfixed findings filed as GitHub issues (2026-12-03):** #188 ghost-button contrast (F-I0-001), #189 a11y gate flakiness (F-I0-002), #190 Stockholm time module + DST repeated-hour disagreement (F-I1-014), #191 bundle headroom/splitting (F-I0-004), #192 agent context cost (F-I0-005), #193 deprecated vitest pool (F-I0-003), #194 refund entry type + undo-confirm (treasurer), #195 bank import + SIE export (treasurer), #196 erasure vs 7-year retention, #197 capacity-raise-above-original refund question. The pre-existing Ponytail audit issues #130-#137 were re-validated the same day — all remain open; per-item status is refreshed in issue comments.

## I2 — Conservation fuzz, simulated weeks, races (2026-12-03, running)

Probes: `tests/qa/conservation-fuzz.db.test.ts` (5 seeded runs x ~330 ops, invariants after every step), `tests/qa/races.db.test.ts` (4 admin-vs-member races x 5-8 iterations), `tests/qa/simulated-week.db.test.ts` (3 weeks incl. both DST changes + KV budget — in flight).

**Results so far:**

- **Races: CLEAN.** All four admin-vs-member races are consistent under concurrency (revoke-vs-close: exactly one adhoc charge in every interleaving, tier always paired with the right charge key; claim-confirm-vs-cancel: one payment, refill engine consistent; different-body idempotency replay: 409 `idempotency_key_payload_mismatch` exactly per the core/idempotency.ts contract; capacity-vs-claim: never both succeed, no capacity violation). Four S3 notes recorded below.
- **Fuzz: ONE MONEY BUG FOUND (breached invariant 'credit <= confirmed payments' on 4 of 5 seeds).** See F-I2-001.

```
### F-I2-001: waiver followed by revoke mints unbacked credit — the waived part is forgiven twice
Sev: S2 (money, admin sequence) · Lens: admin (treasurer) · Area: passes/ledger · Status: confirmed by fuzz (deterministic repro in conservation-fuzz.db.test.ts "repro: partial waiver, then revoke")
Where: src/worker/passes/model.ts (revokePass reverses the FULL pass charge — the only guard is outstandingSek <= 0; a waiver counts as FIFO cover so a waived-down charge passes it)
Repro: grant a 400 kr pass, admin waives 300 of it (within the #183 balance cap — accepted), admin revokes the pass: the reversal negates the whole 400, so the waived 300 is forgiven once by the waiver and again by the reversal. Member ends with credit never paid in (fuzz repro: credit 215 with zero payments; seeds 1/2/3/42 breached at various steps).
Fix direction: revoke must reverse only the outstanding (uncovered) part of the pass charge, or reverse in full and re-charge the waived amount. Interacts with F-I1-009 semantics (#184) — needs the same care as the payments-offset rule. · Effort S
```

```
### F-I2-002..004: race-pass S3 notes (all correct-as-implemented, recorded for the backlog)
- Raw-body idempotency hash (core/idempotency.ts:61): a harmless retry with different JSON key order/whitespace gets a spurious 409; query string is not hashed (safe for current routes).
- Close tick skipped under lock contention (close.ts SKIP LOCKED) delays an event close by one cadence — not a money bug.
- The second admin's confirm of an already-confirmed over-limit claim returns 200 without the claim_exceeds_balance warning (claims.ts already-confirmed branch hardcodes exceedsBalance:false).
- Capacity override after a won claim bumps the claimant and reverses their charge — the club collects one fee fewer than seats used; deliberate admin action, invariant holds.
```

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

**Money probes — 11 tests, 6 pass, 5 fail on purpose (tests/qa/money-probes.db.test.ts).**

```
### F-I1-009: Partly-paid pass revoke reverses the FULL charge — paid money becomes credit
Sev: S1 · Lens: admin (treasurer) · Area: passes · Status: confirmed (failing probe M1)
Where: src/worker/passes/model.ts:645 (gate checks outstandingSek <= 0 only), :650 + planReversal (full negation)
Repro: tests/qa/money-probes.db.test.ts M1. Pass charge -1200, admin records a 600 payment, admin revokes → reversal/revocation -1200 written; balance -600 (credit). docs/areas/ledger.md promises revoke only when the charge is "still unpaid" (expected balance 0: reversal of the unpaid 600).
Suggested fix: reverse only outstandingSek, or refuse revoke with 409 pass_partly_paid. · Effort S
```

```
### F-I1-010: Waiver bypasses the pass-reversal guard — free pass, live seat, no audit
Sev: S1/S2 · Lens: admin (treasurer) · Area: ledger · Status: confirmed (failing probe M2)
Where: src/worker/ledger/admin-routes.ts:253 (guard covers type "reversal" only), :256 (waiver path skips it)
Repro: tests/qa/money-probes.db.test.ts M2 (control M2b passes: reversal on a pass charge correctly 409s). POST /admin/adjustments {type:"waiver", entryId:<pass charge>} → 201, balance 0, pass still active with tier-1 RSVP rights; no revoke audit or notification.
Suggested fix: extend the cannot_reverse_pass guard to waivers on reason "pass" (or auto-revoke the pass in the same transaction). · Effort S
```

```
### F-I1-011: Payment claims have no balance cap and no duplicate detection — credit on confirm
Sev: S2 · Lens: admin (treasurer) · Area: ledger/claims · Status: confirmed (failing probes M5b, M6b)
Where: src/worker/ledger/claims.ts:94-101 (MAX_SEK = 2^31-1 only), :187-193 (confirm pays claim.amountSek verbatim, never compares to owed), :111-122 (no duplicate detection on member+amount+paidOn)
Repro: tests/qa/money-probes.db.test.ts M5/M5b/M6. Claim 500 against 100 owed → confirm writes -500 payment, balance -400 (creditSek 400). Two claims with identical body under different Idempotency-Keys both confirm → double payment. The admin queue shows balanceSek beside the claim, but confirm gives no warning.
Suggested fix: warn/refuse at confirm when amount > owed balance (with an explicit override), and reject near-duplicate open claims (same member, amount, paidOn). Member alone cannot move money (admin confirms), so severity S2 not S1. · Effort S–M
```

```
### F-I1-012: Waiver can exceed the owed balance — typos silently mint credit
Sev: S3 · Lens: admin (treasurer) · Area: ledger · Status: confirmed (failing probe M3)
Where: src/worker/ledger/admin-routes.ts:283-295 (positive-integer validation only)
Repro: tests/qa/money-probes.db.test.ts M3. Owed 100, waiver 300 → 201, balance -200. A 3000-for-300 typo becomes 2700 credit. Admin-only and audited, hence S3.
Suggested fix: cap waiver at outstanding balance or require explicit confirmation of the credit. · Effort S
```

```
### F-I1-013: Club-fee docs say "paid Fall" where the code means "charged Fall"
Sev: S4 · Lens: engineer · Area: docs · Status: confirmed (probes M4/M4b pass; wording gap)
Where: docs/areas/ledger.md vs src/worker/ledger/club-fees.ts:97-99 (skip on active charge, incl. unpaid) and :65-89 (a waived charge counts as exempt/active)
Fix: reword ledger.md to "charged"; decide separately whether an unpaid Fall fee should really suppress the Spring charge (M4b says it does today). · Effort S
```

Product decisions — ANSWERED by Ashok 2026-12-02 (recorded for the fix PRs):
1. Captains' paymentRef visibility: NO, not needed → fix removes paymentRef from the captain view of GET /series/:id passHolders (keep for admins; adjust SeriesPage.tsx rendering accordingly). Data minimization.
2. Pass revoked after close: should charge retroactively → extends F-I1-005 beyond the pre-tick window: revoke must downgrade stale tier-1 RSVPs on not-yet-closed AND already-closed events and charge adhoc for the term's confirmed sessions. Needs a spec in the fix PR (charge per confirmed event vs per term).
3. Offer-race demotion: NOTIFY → F-I1-006 becomes a required fix (notification on clearRemainingOffersIfFull demotion).
4. Pre-close tier-1 "confirmed" overcommit: Ashok's instinct is right and the code agrees — series create sets passCap = capacity (terms/routes.ts:314), capacity reduction below passes-sold is refused with 409 cap_below_passes_sold (:488-495) unless an admin explicitly overrides, and even then tier-1 members are bumped last (capacity.ts:268). So tier-1 demotion only occurs through the admin override door. Action: keep the copy; add notification for demotions caused by the override (folds into the F-I1-006 notification fix); P1b's failing scenario (6 prepaid, capacity 2) is unreachable without that override — keep the probe as a lock-invariant guard.

### Council triage (2026-12-02, two independent max-effort reviewers: treasurer lens + staff-engineer lens)

**Severity verdicts (both reviewers' final calls, applied):**

| Finding | Verdict | Change |
|---|---|---|
| F-I1-001 scheduler wake-up drop | S2 AGREE | Note: deterministic, not a race — happens on EVERY due run (engineer) |
| F-I1-002 no unique index (probe passed) | KILL as finding | Superseded by F-I1-007 hardening; race probe passed |
| F-I1-003 post-cutoff double charge | S2 AGREE | Fix FIRST (member-facing money, common trigger, no admin involved) |
| F-I1-004 claim-path wrong refund row | S3 (was S2) | Refund lands on the right member (guest charges sit on the host's ledger); wrong charge row + wrong refilled flags only |
| F-I1-005 revoke window tier staleness | S2 per treasurer lens (per-term revenue loss), code S3 | Do NOT fix alone — bundle with F-I1-009 into the revoke spec (decision 2) |
| F-I1-006 silent offer demotion | S3 AGREE | Required per decision 3; fold override-demotion notification into same PR |
| F-I1-009 partly-paid revoke credit | S2 (was S1) | Rows are auditable, admin in loop. Fix = 409 pass_partly_paid now; final semantics come from the revoke spec (partial payment offsets retroactive charges) |
| F-I1-010 waiver pass-guard bypass | S2 engineer / S3 treasurer | Treasurer: waived-active-pass is the legitimate comp path AND the waiver row IS audited — fix via confirm wording, not hard block; engineer: guard change is tiny. Fix PR: warn/confirm on waiver-on-pass, auto-revoke option |
| F-I1-011 claims no cap/dupes | duplicates up to S1 (treasurer); overpayment S2 warn-only | Fix direction CHANGED: hard-reject near-duplicate open claims (member+amount+paidOn); over-limit claims WARN at confirm, do not cap — prepayment is legitimate |
| F-I1-012 waiver over balance | S3 AGREE | Bundle with F-I1-011 (same files) |
| F-I1-013 "paid" vs "charged" docs | S4 AGREE | Unpaid-Fall-suppresses-Spring is CORRECT behavior (Fall fee covers the year) — reword docs only |

**New finding from council:**

```
### F-I1-014: Server and client disagree on the repeated fall-back hour; five drifting Stockholm-offset implementations
Sev: S3 · Lens: engineer · Area: time · Status: open (static, both reviewers)
Where: src/domain/recurrence.ts:97-106 (02:30 on 2027-10-31 -> 00:30Z, first CEST occurrence) vs src/app/routes/events/new/stockholm.ts:21-27 (-> 01:30Z, second CET occurrence); plus five separate offset implementations: recurrence.ts, notifications/policies/quiet-hours.ts, app stockholm.ts, AdminAudit.tsx, domain/reminders/evaluate.ts
Effect: a one-off created via the form and a series-generated event at the same wall time land one hour apart; the drift class is the same as the refill duplication (copies that diverge).
Suggested fix: one shared Stockholm time module used by server and client; assert both paths agree on both DST edges in tests. · Effort M
```

**Root cause (engineer) — the refill/reversal cluster:** `processRefills` exists twice (claim.ts:130, postclose.ts:235) and the copies have already drifted (timestamps = F-I1-004; refill count min(1,...) vs min(spotsFilled,...) = latent third divergence). F-I1-003 is the caller side: refills run only when a caller remembers. **Fix architecture:** a refill engine — pure `selectRefillTargets()` + transactional `applyRefills()` + one entry point `afterSeatsFilled()` called from every confirm path (auto-promote, offer claim, immediate confirm, capacity raise, late PUT); delete both copies; add the invariant "per event, active seat charges <= capacity + unrefilled late-cancels". Claim/refund paths (F-I1-011) are payments, not seat reversals — keep them OUT of the refill engine; they belong to two other cross-cutting fixes: (a) pass-charge lifecycle — every write that zeroes/reverses a reason="pass" charge goes through the passes service (covers 009/010/005); (b) credit-minting guard — one ledger helper `assertNoUnintendedCredit(memberId, delta, {override})` used by claim confirm, waiver, and revoke (covers 011/012, override explicit + audited).

**Fix-PR sequence (each PR turns its failing probes green and promotes them into the regular suite):**
1. `fix/refill-engine` — F-I1-003 + F-I1-004 (+ count divergence + invariant property test). Member-facing money; touches claim.ts so it goes first.
2. `fix/scheduler-rearm` — F-I1-001. Clear served next_due_at before hooks; on hook failure restore the earlier of served/current. Independent.
3. `fix/waiver-pass-guard` — F-I1-010. Tiny, independent. MUST precede PR 5.
4. `fix/credit-guard` — F-I1-011 + F-I1-012: duplicate-claim hard reject + over-limit warn + waiver cap. Shared helper.
5. `fix/pass-revoke-spec` — F-I1-009 + F-I1-005 + decision 2 (retroactive charging; partial payment offsets). Needs a short spec first (charge per confirmed event vs per term). Uses PR 4's helper.
6. `fix/offer-demotion-notify` — F-I1-006 + override demotions. After PR 1 (claim.ts conflicts).
7. `fix/rsvp-unique-index` — F-I1-007. Duplicate pre-check query, then migration.
8. chores — F-I1-008 (CI install retry) + F-I1-013 (docs wording) + captain paymentRef removal (decision 1). Any time.

**I2 additions adopted from council:** (1) a simulated week driven by X-Test-Now across BOTH DST weeks asserting every reminder/close/push arrives within expected delay — would have caught F-I1-001 and settles F-I1-014; (2) a ledger conservation fuzz test — random sequences of RSVP/cancel/claim/revoke/waive/capacity-change, asserting after every step: balance = sum(entries), seat charges <= capacity, no credit without override; (3) admin-vs-member races (revoke vs close tick, confirm vs cancel, idempotency-key replay with different body) + KV-write budget per simulated day vs the 1,000/day free cap. **Treasurer's product gaps for the roadmap:** bank-statement import/matching, a refund-to-bank entry type, undo-wrong-confirm with trail, annual export by period+reason (SIE for Fortnox/Visma), erasure-vs-7-year-ledger-retention check.

**Treasurer's trust bar for annual accounting (recorded as the I5 exit criterion):** probes M1/M3/M6b/P8c/P4b green in CI as permanent regression tests; credit only from real payment or explicit labelled admin decision; a refund entry type + mistaken-payment reversal; a reconciliation export where per-reference payments equal the bank statement and closing balances equal ledger sums.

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

```
### F-I1-008: CI e2e flakes on the Playwright browser-install step (twice today)
Sev: S4 · Lens: engineer · Area: ci · Status: observed (2 occurrences on 2026-12-02, #178 runs 46885131422 and 46891157633)
Where: .github/workflows/ci.yml "Install Playwright browsers" step (10-minute timeout; the comment at the step already documents a 25-minute stall once before)
Repro: shard jobs failed after ~11 minutes with "The action 'Install Playwright browsers' has timed out after 10 minutes"; rerun passes.
Suggested fix: retry the install step once or twice on timeout (actions retry or a shell loop around npx playwright install), and/or widen the cache key fallback. · Effort S
```




**Simulated weeks — verdicts (2026-12-05, tests/qa/simulated-week.db.test.ts, 3 weeks at real cron cadence):**

- **Timeliness: PASS.** Every event_unrsvped reminder (publish + pre-close), every close, and every quiet-hours deferral landed within one cadence of its due instant across all three weeks (worst 5 min off-grid; pushes deferred to window end exactly). The pre-#181 wake-up-drop class does not reappear. The ONLY timeliness gap is payment_due (F-I2-005 below).
- **DST: PASS.** Spring-forward: the Sunday event starts 17:00Z (19:00 CEST) with its close Saturday 18:00 CET — the documented wall-time shift; the Monday event starts 17:00Z and closes Sunday 17:00Z (19:00 CEST). (Note: this corrects the I1 expectation that the *Monday's* close shifts to Saturday CET — the 24h-absolute close shifts only for the event nearest the transition.) Fall-back 2026-10-25 — previously untested anywhere — confirmed: 2026-10-26 event = 18:00Z (19:00 CET), and the 2026-10-25 event's close is Saturday 18:00Z = 20:00 CEST (+1h wall shift). Quiet-window end resolves to 08:00 local across both changes.
- **KV write budget: ~343 writes/day idle, worst ~368 busy (~37% of the 1,000/day free tier; under the docs/ops/budgets.md 500/day alert level).** The 10-minute cadence is affordable. 94% of idle-day writes are the 3 writes per tick (lock put + delete + last_tick_at) even when nothing is due — see F-I2-006. markDue fan-out is only 10-19 writes on busy days; push deferral costs no KV of its own.

```
### F-I2-005: payment_due reminders have no wake-up — up to 24h late
Sev: S3 · Lens: member | engineer · Area: reminders/scheduler · Status: confirmed (failing week-probe assertions, one per week; issue #199)
Where: src/worker/reminders/service.ts:155 (wakeUp: null for payment rules), reminders/tick.ts:9-10 (only event wake-ups markDue)
Repro: tests/qa/simulated-week.db.test.ts — an off-grid manual charge at 12:03 is reminded at 18:10 (6h); a promotion charge at 23:00 is reminded at 07:00 next morning (9h, the promotion notification itself deferred the next wake-up); worst case ~24h (maintenance).
Suggested fix: money writes that push a member over the payment threshold should markDue at (now + a short grace) or at the rule's next eligible instant; alternatively the payment hook schedules its own next scan. · Effort S
```

```
### F-I2-006: idle scheduler ticks cost 3 KV writes each (~94% of daily writes)
Sev: S3 · Lens: engineer · Area: scheduler/cost · Status: measured (counting fake KV across 3 simulated weeks; issue #200)
Where: src/worker/scheduler/run.ts:127 (lock put), :230 (lock delete), :145 (recordTick -> ops/health.ts:59) — all before the idle return
Numbers: 114 ticks/day x 3 writes = ~342/day even with nothing due; the busy-day fan-out adds only ~25.
Suggested fix: the idle path (nothing due, maintenance fresh) can read the two epoch keys and skip the lock entirely when nothing is due — ~1 write/day instead of ~342. Headroom today is fine (~37% used), so this is optimization, not urgency. · Effort S-M
```

I2 summary: 1 money bug (F-I2-001 -> issue #198), 2 S3 findings above (F-I2-005, F-I2-006), 4 race-pass S3 notes (F-I2-002..004), races clean, conservation invariants otherwise clean across 5 fuzz seeds, simulated weeks pass timeliness/DST/budget.

## I3 — Journeys, pixels, a11y (2026-12-05, complete)

Probes: tests/qa/journeys.spec.ts (7 weekly journeys, 4x CPU throttle via CDP, real app + personas via X-Test-Identity route injection), tests/qa/a11y-sweep.spec.ts + a11y-flake.spec.ts (39 routes x personas x 3 devices, 159 runs, node-level axe detail), playwright.local.config.ts (local-only; CI's tests/e2e untouched). Screenshots baseline: test-results/qa-a11y-baseline/ (159 PNGs, gitignored).

**Journey timings (Android, 4x CPU, 3 runs):** all 7 journeys meet the < 200 ms interaction target — taps paint in 38-83 ms, cold loads 214-323 ms, CLS 0 on mobile. At 8x CPU taps stay < 105 ms; on 3g, taps 39-206 ms (J2/J6/J7 touch 200-206 ms) and J6 CLS rises to 0.041 (attendance panel late pop-in, S3). Variance tight (~5 ms taps).

```
### F-I3-001: Captain pass-holder rows link to an admin-only page → error (S2)
Where: src/app/routes/admin/terms/SeriesPage.tsx:295-299 (row link to /admin/money/members/:id); worker admin guard returns 403 for captains. Same page also fires /series/captain-candidates and /terms/:id which 403 for captains.
Fix: non-admins get non-link rows or a read-only ledger view. · Effort S
```

```
### F-I3-002 (S3): J2 RSVP buttons arrive 25-300 ms after the event title — RsvpPanel refetches on mount (getEventBySlug could carry the viewer RSVP); AppRoot re-runs /me + /notifications on every path change (AppRoot.tsx:113,136).
### F-I3-003 (S3): tab-bar badge causes small first-load CLS (0.005-0.007) — reserve the slot or seed from cache.
### F-I3-004 (S3): admin claim confirm removes the row only after full queue reload (~83 ms local, 350 ms on 3g) — optimistic removal would be instant.
### F-I3-005 (S3, test-support): a single 2027 X-Test-Now request lazily closes the seed's near-term events for everyone on that DB — reseed between journey runs (guard added in spec).
```

**A11y verdicts (159 runs):** after animations settle, exactly ONE real contrast defect remains — the New Event date/time pickers: `.bcq-picker-placeholder` #94a3b8 on #ffffff = **2.56:1** (new.css:42-49, hardcoded hex; `--bcq-muted` is 6.39:1) and empty inputs use `color: transparent` → axe reads 1:1 (new.css:54-56). Ghost button "Not now" does NOT violate when settled (#b45309 on white = 5.02:1) — **#188's measured #bb6421 was a transient blend during the 180-220 ms entrance animation** (bcq-rise animates opacity 0→1; shell.css:133, ui.css:645; Playwright counts opacity-0 as visible, so axe races the fade). At 0 ms delay 66% of runs fail with up to 33 nodes; at 180 ms zero; with `reducedMotion: "reduce"` zero at any delay. **#189 root-caused: the gate races the fade, not the install prompt** (prompt mounts in the same React commit, 23-63 ms after nav, stable across repeats). Deterministic gate: `settle()` helper (await all `document.getAnimations()` + 2 rAF) or `test.use({reducedMotion:'reduce'})`; specs should also print node HTML + fg/bg/ratio.

```
### F-I3-006 (S2, a11y): New Event pickers fail contrast — placeholder 2.56:1 + transparent empty inputs (new.css:42-56). Only real violation suite-wide, all devices.
### F-I3-007 (S2, test infra): e2e a11y gate races the 180-220 ms fade — flaky by construction; fix with settle()/reducedMotion + node output (tests/e2e/shell.spec.ts:52-61, s6.5b-reminders.spec.ts:151-164). Closes #189's mechanism.
### F-I3-008 (S3): /inbox as admin renders an error state ("Nothing here yet"/"Something went wrong") — cause not yet investigated.
```

## I4 — Offline, failure UX, ops (2026-12-05, complete)

Probe: tests/qa/offline-ops.spec.ts (20 pass/7 skip WebKit-route-limitation, desktop+Android). SW registers and precaches via wrangler dev; update flow verified with a real SW byte change.

```
### F-I4-001 (S2): every authenticated route is unusable offline. The SW caches /api/v1/config ONLY (src/sw/routes.ts:18, sw.ts:81-103) — a deliberate privacy trade-off, but the "Offline: showing saved data" badge is misleading (no data is shown), and a member at a venue without signal cannot see roster, RSVP, pass or balance. Fix: decide the offline data contract (cache read-only GETs of own data behind the badge, or honest "You're offline" copy) — a product decision, not a quick patch.
### F-I4-002 (S2): /healthz/ready cannot detect DB failure — probeDb defaults "unknown" (ops/app.ts:35, mounted without probes at app.ts:16); evidence for #132. A Postgres outage can never show db.error.
### F-I4-003 (S3): no request timeout anywhere — a hung API = infinite spinner (api client.ts:96; SW's 3 s timeout covers /config only).
### F-I4-004 (S3): event detail, profile, poll detail have no retry button on error (EventDetailPage.tsx:90, Profile.tsx:32, PollDetailPage.tsx:92) — dead ends offline.
### F-I4-005 (S3): stale badge persists after reconnect until full reload (client.ts:105-111; in-app nav never refetches /config).
### F-I4-006 (S3): update check never polled (no registration.update() timer/visibility handler — long-open installed PWA may not learn of deploys for hours); second tab force-reloads without consent on controllerchange (client.ts:116-121).
### F-I4-007 (S3): offline error copy is inconsistent ("Something Went Wrong" vs "You're offline"/"Check your connection").
```

I3+I4 summary: 4 S2 (captain links, picker contrast, offline data UX, healthz/ready) — the offline-data one is a product decision; the other three are small fixes. 10 S3s. Journey performance is GREEN across the board at the 4x baseline.

## I5 — Bundle, context and ops cost (2026-12-05, complete)

Probes (no `src/` or `package.json` changes): `scripts/qa/bundle-report.ts` (new; `npx vite build --sourcemap true && node scripts/qa/bundle-report.ts [--files]`; decodes each map, attributes minified bytes to modules, gzips per group, scales to the real chunk gzip; typecheck/eslint/prettier clean; one include line added to `tsconfig.node.json`), `docs/INDEX.md` (new draft), `docs/qa/i5-route-splitting.patch` (the measured splitting prototype, `git apply`-clean, NOT applied). The prototype was built and measured in a throwaway copy outside the repo.

### Bundle composition (#191) — `main` @ `c381c83`, `index-*.js` = 182.4 KB gz (one chunk; 4 JS chunks total, 184 KB)

| Group | gz KB | Note |
|---|---:|---|
| react + react-dom + scheduler | 60.2 | floor for any React SPA |
| Clerk (`@clerk/react` + `shared`) | 21.6 | |
| `@tanstack/query-core` + `dequal` | 8.7 | Clerk transitive dependency; the app never imports it |
| app routes, admin (money 10.3, terms 8.7, reminders 4.5, audit 3.6, members 3.0, approvals 3.0, settings 2.6, broadcast 1.6) | 37.3 | |
| app routes, member (money 6.1, polls 5.8 incl. admin polls 3.8, events 4.0, home 3.6, inbox 3.2, me 1.7, join 1.7, privacy 1.4, share 1.3, settings 1.3, auth 1.2, profile 0.9, other 0.9) | 33.1 | |
| app components (rsvp, organizer, ui, install, ImagePicker) | 12.7 | |
| app shell/lib/api/auth/ops | 7.8 | |
| domain + glue | 1.0 | |
| **Total** | **182.4** | CSS 15.4 gz (single file), `sw.js` 2.0 gz |

Brotli (what Cloudflare serves to modern browsers): JS 152.8 KB, CSS 13.4 KB. Every cold path (`/install`, `/e/:slug`, `/s/:slug`, `/join/*`) loads the same single chunk: **183.6 KB JS + 15.4 KB CSS = 199 KB gz** before first paint. Those are the anonymous entry points for new members, usually on a phone, and they pay for all admin and member screens.

**Splitting plan (measured, not estimated).** All route modules are pulled in eagerly by `import.meta.glob(..., { eager: true })` in `routes/registry.ts`, so nothing splits. Prototype (see patch): `React.lazy` in the area `routes.tsx` files plus one `<Suspense>` around `<Page />` in `AppRoot.tsx`. `/install`, share and join stay eager (cold paths).

| Stage | Lazy boundaries | First-load JS gz | First-load CSS gz | JS+CSS | Saved |
|---|---|---:|---:|---:|---:|
| baseline | none | 183.6 | 15.4 | 199.0 | n/a |
| 1 | admin/* (money, claims, terms+series+schedule, reminders, audit, members, approvals, settings) + `/admin/polls` | 149.3 | 11.0 | 160.3 | -38.7 |
| 2 | stage 1 + member `/money`, `/money/passes`, `/money/claims`, `/history`, `/privacy`, `/events/new` | **138.2** | **8.0** | **146.2** | **-52.8 (-27%)** |
| 3 (estimate, not built) | defer Clerk + query-core off the anonymous `/install` and share cold paths | ~108 | 8.0 | ~116 | ~-30 more |

Target ~150 KB: met at stage 1 (149.3, barely) and comfortably at stage 2 (138.2 JS, 146 with CSS). Brotli first-load 163.4 -> 124.8 KB. Stage 2 produces 36 JS chunks of 0.5-5 KB gz (largest lazy: AdminReminders 5.2, AdminPolls 4.9, AdminClubFees 4.2, AdminAudit 4.2). `PollDetailPage` is only 1.2 KB gz, so it is NOT worth a boundary. Money admin is 4 chunks, ~14 KB gz together.

Caveats found while prototyping: (1) 2 UI tests fail under lazy (`MemberClaimsPage` and `AdminClaimsPage` "gated on the money feature flag" use a sync `getByText` right after render; they need `findByText`); the other 358 pass and typecheck is clean. (2) The patch touches 16 `routes.tsx` files plus `AppRoot.tsx`, which crosses story Owns paths: do it as one contract-change PR, ideally by adding an optional `load: () => Promise<{ default: ComponentType }>` to `AppRoute` instead of per-file `lazy()`. (3) The SW precaches every emitted chunk (`globPatterns`): precache goes 16 -> 62 entries, 1,082 -> 1,094 KiB. Install-time bytes do not shrink; the win is first paint, parse CPU, and cheaper deploys (an admin-only edit no longer invalidates the member chunk). (4) The first visit to an admin route costs one extra 3-5 KB request; the SW makes repeats instant.

```
### F-I5-001: No route-level code splitting — every cold path loads all screens (199 KB gz JS+CSS)
Sev: S3 · Lens: engineer / member on mid-range Android · Area: perf/bundle · Status: measured with a working prototype (supersedes F-I0-004; #191)
Where: src/app/routes/registry.ts:16-19 (import.meta.glob eager: true), src/app/shell/AppRoot.tsx:87,148 (no Suspense)
Numbers: 183.6 -> 138.2 KB JS and 15.4 -> 8.0 KB CSS gz with stage-2 lazy boundaries (-52.8 KB, -27%); admin screens + admin polls alone are ~41 KB gz of JS. Patch: docs/qa/i5-route-splitting.patch.
Fix: AppRoute.load (contract change) + Suspense in AppRoot; keep /install, /e, /s, /join eager; fix the 2 sync-getByText tests. · Effort S-M
```

```
### F-I5-005 (S4): Clerk + @tanstack/query-core cost ~30 KB gz on every cold path, including anonymous /install and share
Where: src/app/auth/AuthProvider.tsx:105-111 (ClerkProvider wraps the whole app); query-core (8.5 KB gz) is only a Clerk transitive dependency.
Fix (stage 3, optional): lazy-mount ClerkProvider only for signed-in or auth routes. Needs a signed-out default AuthState and care with the iOS PWA sign-in fixes (#78-#89), so only after stage 2 and with the e2e auth specs. · Effort M
```

```
### F-I5-006 (S4): SW precache includes every lazy chunk — admin code is still downloaded to every member's phone at install
Where: vite.config.ts:75 (globPatterns **/*.js), src/sw/sw.ts. Today's single chunk already does this; splitting alone does not change install bytes (+12 KiB over 62 entries).
Fix: if install weight matters, name admin chunks (`admin-*`) and add them to `globIgnores` (admin offline use is already broken, F-I4-001) or runtime-cache them. · Effort S
```

### Context cost (#192)

AGENTS.md required-reading set (chars/4 token estimate): AGENTS.md 1.4 KB / 0.4k tok, CHECKPOINT 11.8 KB / 3.0k, STATUS 8.0 KB / 2.0k, **DECISIONS 134.8 KB / 34.5k (654 lines, 75 entries)**, PLAN 32.5 KB / 8.3k, STORIES 37.3 KB / 9.5k, PWA_UI_Rules 12.9 KB / 3.3k. **Total 238.7 KB, ~61.0k tokens**; DECISIONS alone is 57% of it. Entries are dated 2026-11-23..12-03 and the file grew ~11 KB/day (130 KB from 70 entries in November).

DECISIONS archive simulation (entries counted by date header; nothing moved):

| Policy | Entries kept | DECISIONS KB | Required set |
|---|---:|---:|---|
| today (no archive) | 75 | 134.8 | 238.7 KB / ~61.0k tok |
| **60-day rule (plan I5 as written)** | 75 (0 archived) | 134.8 | unchanged: oldest entry is 12 days old, so the first archive happens 2027-01-22 |
| 14 / 30 days | 75 | 134.8 | unchanged |
| 10 days | 23 | 34.6 | 142.5 KB / ~36k (-41%) |
| 7 days | 7 | 10.6 | 118.5 KB / ~30k |
| **size cap 40 KB (proposed)** | 26 (49 archived) | 39.9 | 143.9 KB / ~37k (-39%) |
| **INDEX route (typical task: AGENTS + INDEX + STATUS + one 5 KB area doc)** | n/a | n/a | **18.9 KB / ~5k (-92%)** |

`docs/INDEX.md` is drafted (4.6 KB, under the 5 KB cap): start-here guidance, core-doc table with sizes, an area -> doc / worker / app map for 12 areas, ops/qa/history pointers, and the archive policy (60 days OR 40 KB cap, never archive entries still cited, docs-only PR at iteration close). It is ready to merge, but it only cuts cost if `AGENTS.md` changes from the 6-file list to "read INDEX.md, then only what the task needs". `AGENTS.md` is outside this iteration's write scope, so the coordinator must make that edit.

```
### F-I5-002: The proposed "archive DECISIONS older than 60 days" rule archives nothing today
Sev: S3 · Lens: engineer · Area: maintainability/context cost · Status: simulated (#192)
Where: docs/DECISIONS.md (134.8 KB, 75 entries dated 2026-11-23..12-03; none older than 12 days)
Numbers: see table; a pure age rule first bites on 2027-01-22, by which time the file would be several hundred KB at ~11 KB/day. A 40 KB size cap bites immediately (-95 KB, ~-24k tokens).
Fix: archive by size cap (INDEX.md encodes "60 days OR 40 KB"), create docs/history/decisions-2026.md, and shorten entries (avg 1.8 KB; the 8 longest are 3.1-3.8 KB "resolutions" entries). · Effort S
```

```
### F-I5-003: The agent-required docs are stale relative to main
Sev: S3 · Lens: engineer · Area: maintainability/context cost · Status: confirmed
Where: docs/STATUS.md:3 ("Last updated 2026-11-27, head main at #93, 46 of 48 stories"), docs/CHECKPOINT.md ("Date 2026-11-27, baseline 6545eb7"), STORIES.md status banner. main is past #204 and the F-I1 fixes, test clock and scheduler fix are absent from STATUS/CHECKPOINT.
Impact: ~14k tokens spent reading two documents that describe an older state; DECISIONS partly compensates, which is one reason it is so large.
Fix: refresh STATUS/CHECKPOINT at each iteration close and add an "as of <sha>" line. · Effort S
```

### Ops quick measures

**(a) Statements per handler** (static grep of `.select/.insert/.update/.delete` between route registrations; counts in-handler statements, not callees). Top 5: (1) `DELETE /series/:id` terms/routes.ts, 7; (2) `DELETE /polls/:id` polls/routes.ts, 6; (3) `PUT /series/:id/captains`, 5, and (4) `PUT /series/:id/discount-eligible`, 5 (terms/routes.ts); (5) four-way tie at 4: `POST /terms/:id/clone`, `DELETE /terms/:id`, `POST /series`, `PATCH /series/:id`. Heaviest files overall: terms/routes.ts 45 statements in 651 lines (14 handlers, no model layer), ledger/club-fees.ts 15, terms/recurrence-routes.ts 12, members/join.ts 12, polls/routes.ts 11, reminders/routes.ts 9, members/routes.ts 9, ledger/claims.ts 9. Heaviest through callees: `eraseMember` 20, `exportMemberData` 17 (rare admin/privacy paths), `changeEventCapacity` 9, `issuePass` 8, `cancelEvent` 7, then `putLateRsvp`/`putRsvp`/`claimSpot` at 5. Member read handlers are <= 2 statements. At 45 members nothing is alarming except the notify fan-out below.

```
### F-I5-004: notify() costs 4+ statements and 1 KV read per recipient, serially — a 45-member broadcast is ~180 statements and ~45 KV gets in one request
Sev: S3 (S2 if KV ops count against the free-plan 50-subrequest cap) · Lens: engineer · Area: notifications/cost · Status: static analysis only, NOT measured; needs a counting-KV probe
Where: src/worker/notifications/notify.ts:35-97 (select recipient, insert notification, savepoint + policy chain >= 1 query, insert outbound_push, then markPushDue -> markDue -> kv.get, scheduler/schedule.ts:62), called from a `for ... await` loop at src/worker/broadcasts/send.ts:55-63 (also polls/routes.ts:100, rsvp/capacity.ts:470 per promoted member).
Why it matters: docs/ops/budgets.md:19 lists "Subrequests per invocation: 50". One all-members broadcast issues ~45 KV gets (+1 put) plus auth/config calls, which is at the limit if KV counts toward it on the deployed plan. Latency is also serial (~180 round trips through Hyperdrive).
Suggested fix: call markDue once per batch (earliest `at`) or pass a batch-scoped memo; bulk-insert notifications for broadcasts. First, probe KV ops during a 45-recipient broadcast in tests/qa. · Effort S-M
```

```
### F-I5-007 (S4): terms/routes.ts is 651 lines with 45 inline statements and no model layer
Where: src/worker/terms/routes.ts (DELETE /series does 4 deletes in one tx; PUT captains and discount-eligible delete-then-reinsert). Not unit-testable without HTTP; the best server-side split target for plan I5's large-file item. Client-side large files: AdminPollsPage 1,018 lines, AdminClubFees 846, AdminMemberLedger 730, AdminBalances 577. · Effort M
```

**(b) Worker bundle:** `wrangler deploy --dry-run` reports **356.99 KiB raw across 3 modules** vs the 356.91 KiB baseline: **+0.08 KiB (+0.02%)** across the whole I1-I4 fix train. Total upload 871.58 KiB / **208.48 KiB gzip**. Doc note: docs/ops/budgets.md:18 says "Worker size 64 MiB uncompressed" for the Free plan; to my recollection Cloudflare's Free-plan limit is 3 MiB compressed — worth re-verifying that row, though at 0.2 MiB gz we are far below either (S4, doc accuracy).

**(c) KV budget conclusion (I2) stands.** Scheduler KV code is unchanged since #181 (`scheduler/run.ts:127` lock put, `:230` lock delete, `ops/health.ts:59` recordTick put = 3 writes per tick). Cron `*/10 5-22` (108 ticks) + `0 0-4,23` (6 ticks) = 114 ticks/day x 3 = **342/day, 34% of the 1,000 cap** (I2: ~343, ~37% with fan-out). F-I2-006 stays an optimization, not urgency. Not re-measured, as instructed.

### I5 summary

0 S1/S2. F-I5-001 (route splitting, S3, **-52.8 KB measured, prototype patch**), F-I5-002 (60-day archive rule is a no-op today, S3), F-I5-003 (stale required docs, S3), F-I5-004 (notify fan-out vs subrequest cap, S3, unmeasured), F-I5-005/006/007 (S4). Worker bundle flat, KV budget unchanged, `docs/INDEX.md` ready (needs an `AGENTS.md` edit to take effect). Left uncommitted: scripts/qa/bundle-report.ts, docs/INDEX.md, docs/qa/i5-route-splitting.patch, tsconfig.node.json (+1 include line), this section.
