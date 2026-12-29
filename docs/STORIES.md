# Bolt Club HQ: Epics, Stories & Build Order (v3)

> **Status (updated 2026-11-27):** **46 of 48 stories are merged on `main`** (plus post-story PRs `#76`–`#93`). Only **`S0.6`** (real-device spike) and **`S5.6`** (`manager.io` export, blocked on treasurer CSV format) remain. See [`docs/STATUS.md`](./STATUS.md) and [`docs/CHECKPOINT.md`](./CHECKPOINT.md) for current state.

Companion to `PLAN.md` (§ refers to it). This is a greenfield repo: **`BOLT-IF/bolt-club-hq`**. One story (R1) lands in **`BOLT-IF/roster-generator`**. v2 is preserved; dropped content is in `history/DISCARDED-v3.md`.

## The DP framing
- Each story is a subproblem. **Depends on** lists the solved subproblems it reuses.
- **Owns** lists the only paths the story may edit. A CI check enforces this, with a small shared allow-list.
- **Waves** are a topological order. A wave runs fully in parallel, one agent per story.
- Base case: W0 scaffold + W1 contracts. Final answer: all 48 stories merged = the full app.

Sizes: **S** ≤ ½ day of agent effort · **M** ≈ 1 day · **L** ≈ 2 days.

### Definition of done (every story)
1. A failing-tests commit comes first, so CI shows red. Then the code turns it green.
2. These all pass: `npm run typecheck`, `npm run lint`, `npm test` (Vitest: domain, workers-pool against **Postgres**, UI), and the affected Playwright projects.
3. No new migration unless it goes through the integrator queue. CI checks there is a single migration chain.
4. Every new route has a permission guard. Money and RSVP POSTs require an `Idempotency-Key`.
5. The work is behind its area feature flag.
6. `docs/areas/<area>.md` is updated.
7. Stack the PR on its parent when it has exactly one parent. Otherwise branch from main once all parents have merged.
8. The story that implements an interface removes the fake from production wiring, and a test asserts the fake is gone.

---

## Dependency graph (waves)

```
W0  S0.1 scaffold
W1  S0.2 core+schema · S0.3 PWA/SW · S0.4 FE foundation · S0.5 CI/deploy/ops · S0.6 device spike
    S0.7 observability · S4.1 allocation (pure) · R1 roster import (roster repo)
W2  S1.1 Clerk · S2.1 members · S2.3 settings · S3.0 events core · S3.1 terms/series
    S5.1 ledger · S6.1 notifications · S6.4 cron
W3  S1.3 invites/join · S2.4 audit viewer · S3.2 recurrence · S3.3 one-offs · S4.2 RSVP pre-close
    S5.2 member money · S5.4 admin money · S6.2 push · S6.3 prefs
W4  S4.3 close · S5.3 passes · S5.5 claims · S6.5a reminder engine · S6.6 broadcasts
    S7.1 share/OG · S9.1 polls · S10.2 install UX
W5  S4.4a late/refill · S4.4b claim/capacity · S4.4c event changes · S8.1 attendance
    S8.3 roster deep link · S9.2 images (R2) · S6.5b reminder UI · S5.6 manager.io export · S2.5 privacy
W6  S8.2 attendance history · S10.1 home · S11.2 member import
W7  S11.1 club-week scenarios
W8  S11.3 device QA + launch
```

| Wave | Count | Notes |
|---|---|---|
| 0 | 1 | Everything depends on the scaffold. Small, so do it fast. |
| 1 | 8 | S0.6 needs a human with an iPhone and Android phone, plus the domain bought |
| 2 | 8 | |
| 3 | 9 | |
| 4 | 8 | |
| 5 | 9 | |
| 6 | 3 | |
| 7 | 1 | |
| 8 | 1 + human | |

**Critical path (9 steps):** S0.1 → S0.2 → S3.0 → S4.2 → S4.3 → S4.4a → S10.1 → S11.1 → S11.3.

Login is off the critical path. From W2 on, stories use the **test-identity override** from S0.2. It only works in test builds.

---

## E0: Foundations

### S0.1 Repo scaffold: M · W0
- **Depends on:** none · **Owns:** the whole repo (the only story in W0)
- One Worker serves the API and the static assets.
  - npm, TypeScript strict, Vite with `@cloudflare/vite-plugin`, React 19, Hono, Drizzle, `wrangler.jsonc` (bindings for KV, R2, Hyperdrive, cron), ESLint and Prettier.
  - Vitest projects: `domain`, `worker` (`@cloudflare/vitest-pool-workers`), `ui` (jsdom). Playwright projects: desktop, iPhone, Android.
- Folder layout per PLAN §11.4. **Every v1 dependency is pre-added**, so later stories never edit the lockfile: Clerk (backend + React), the Neon driver, fast-check, MSW, axe, `vite-plugin-pwa`, a WebCrypto web-push library, toucan-js.
- Route auto-registration:
  - backend: generated from `src/worker/*/routes.ts` via `import.meta.glob`;
  - frontend: `src/app/routes/*/routes.tsx`.
- `docker-compose.yml` with Postgres for local tests.
- **Tests first:**
  - A probe route is registered automatically on both sides.
  - `wrangler dev` serves `/healthz` and the SPA from the same origin.
  - Each Vitest project and Playwright run executes one passing test.

### S0.2 Core contracts + full schema: L · W1
- **Depends on:** S0.1 · **Owns:** `src/worker/core/`, `db/`, `src/worker/test-support/`, plus integrator-sanctioned additions (2026-11-23): `docs/ops/db.md`, `vitest.config.ts` (db project), `drizzle.config.ts`, `src/worker/types/pg.d.ts` (interim, replace with `@types/pg` at next dependency change), and the one-time `pg` dependency addition (`package.json`, `package-lock.json`, `.github/workflows/generate-lockfile.yml` branch trigger)
- **One initial Drizzle migration** creating every table in PLAN §5.1, plus the append-only ledger trigger.
- **DB access:** go with Hyperdrive if it is available on the free plan. Otherwise use the Neon WebSocket driver. Record the decision in `docs/ops/db.md`. Real transactions are required either way.
- **Core services:**
  - `Clock` with a test override.
  - `audit()`.
  - Permission middleware for member, admin, owner-or-admin and captain-of-series.
  - **Test-identity override**, active only when `ENV=test`.
  - DB idempotency helper, plus HTTP `Idempotency-Key` middleware backed by `IdempotencyRecord`.
  - Outbox event bus.
  - Cron hook registry.
- **Interfaces with recording fakes:** `notify`, `isPrepaid`, `charge`, `reverse`, `publishOg` (KV), `currentMember`.
- Factories for tests.
- **Tests first:**
  - The migration applies cleanly to empty Postgres.
  - The ledger trigger rejects UPDATE and DELETE, apart from a one-time `exported_at`.
  - With 10 concurrent idempotent inserts, exactly 1 row results.
  - The HTTP idempotency middleware replays the stored response.
  - The test-identity override is rejected when `ENV≠test`.
  - The route-guard lint: every `/api/v1` route declares a guard.
  - A transaction holding `FOR UPDATE` blocks a second one (proves the driver choice).

### S0.3 PWA manifest + service worker: M · W1
- **Depends on:** S0.1 · **Owns:** `vite.config.ts` (PWA section), `public/`, `src/sw/`, `tests/e2e/pwa.spec.ts` (integrator-approved spec home, 2026-11-23)
- `vite-plugin-pwa` in **injectManifest** mode.
  - Manifest with icons 192, 512 and maskable. Apple meta tags. Precache the app shell.
  - Allowlisted GET routes: network-first, 3 s timeout, then cache with a "stale" badge.
  - Clear the cache on logout (the hook is exported).
  - `navigateFallback` excludes `/api`, `/e`, `/s` and `/media`.
  - New versions show a prompt to reload.
- **Tests first (Playwright):**
  - The manifest is valid and the service worker registers.
  - Offline + reload still shows `[data-testid=app-shell]`.
  - `/api` requests never receive the fallback page.
  - Caches are empty after logout.
  - The update prompt appears.

### S0.4 Frontend foundation: M · W1
- **Depends on:** S0.1 · **Owns:** `src/app/shell/`, `src/app/components/ui/`, `src/app/api/client.ts`, `src/app/lib/`
- **`apiFetch`:**
  - Sends the Clerk bearer token, an `Idempotency-Key` helper and `X-Client-Version`.
  - Maps errors: 401 goes to sign-in with a return-to, 426 shows a refresh banner.
- **Registries:** routes, nav badges, the More menu, the Admin index.
- **Navigation:** bottom nav (Home · Events · Money · Inbox · More), plus explicit back controls.
- **UI kit:** Button, StatusChip, SpotsBar, Stepper, BottomSheet, Toast, Empty/Error/Skeleton states, ConfirmDialog.
- **Other:** feature-flag hook, MSW fixtures, axe checks in Playwright.
- **Tests first:**
  - Nav works on iPhone and Android.
  - A probe route registers.
  - A disabled flag hides its nav entry.
  - axe reports no serious issues.
  - `apiFetch` maps 401 and 426.

### S0.5 CI, deploy, backups, budgets: M · W1
- **Depends on:** S0.1 · **Owns:** `.github/workflows/`, `scripts/ci/`, `docs/ops/`
- **CI:** typecheck, lint, Vitest with a **Postgres service container**, Playwright sharded across 4 runners (the pattern that already works in the roster repo), the Owns-path check, and the single-migration-chain check.
- **Deploy:** `wrangler deploy` on main, then run migrations, then a smoke test.
- **Scheduled jobs:**
  - weekly encrypted `pg_dump` (the key lives only in secrets; the repo is private);
  - monthly restore drill;
  - monthly Lighthouse run.
- **Docs:**
  - `budgets.md`: verified current free limits for Workers, Cron Triggers, KV, R2, Hyperdrive, Neon and Clerk.
  - Secrets inventory: Clerk keys, VAPID (backed up, **never rotate casually**), Neon URL, healthchecks URL, Sentry DSN, `BOOTSTRAP_ADMIN_EMAIL`.
- **Tests first:**
  - A fixture PR diff that breaks its Owns list fails the check.
  - Two migration heads fail the check.
  - The restore drill restores the latest dump and runs a smoke query.

### S0.6 Real-device spike (human-in-the-loop): M · W1
- **Depends on:** S0.1, plus the domain purchase · **Owns:** `docs/ops/spike-devices.md`, `spike/` (deleted after the spike)
- Set up the domain on Cloudflare and a Clerk production instance. Deploy a throwaway page.
- Prove on an iPhone (in Safari *and* installed) and an Android phone (in Chrome and installed):
  1. Clerk email-code sign-in works, and the session survives relaunch.
  2. Clerk Google sign-in: record per platform whether it works in the installed app.
  3. A WhatsApp share of `/e/x` shows the KV-backed OG preview.
  4. A web push sent from the Worker arrives on the installed iOS app. Measure the CPU time per push encryption.
- **Output:** a decision record covering the Google-in-standalone rule, the push batch size, and any caveats.
- **Tests first:** a scripted check that `/e/x` returns OG tags in under 200 ms from KV.

### S0.7 Observability: S · W1
- **Depends on:** S0.1 · **Owns:** `src/worker/ops/`, `src/app/ops/`
- `/healthz` reports DB status, `last_tick_at` and queue depth.
- Structured logs carry a request ID.
- Sentry free on both sides: toucan-js in the Worker, and the browser SDK with an error boundary.
- Launch-metric counters: link-RSVP rate, push opt-in, time from claim to confirmation.
- **Tests first:** `/healthz` reports the tick as stale after 2× the cron interval; every log line has a request ID; the error boundary renders.

---

## E1: Identity (Clerk)

### S1.1 Clerk integration: M · W2
- **Depends on:** S0.2, S0.4, S0.6 · **Owns:** `src/worker/auth/`, `src/app/routes/auth/`, `src/app/auth/`, plus integrator-sanctioned (2026-11-24): `src/app/main.tsx` (wrap the app in `AuthProvider`)
- **Frontend:**
  - `<ClerkProvider>` and sign-in screens.
  - The installed iOS app leads with **email code**. Google is shown according to the S0.6 rule.
- **Backend:** JWT verification without a network call, using a cached JWKS. The `currentMember` implementation:
  - The first call creates a `pending` Member.
  - It re-asserts the bootstrap admin.
- **RSVP intent** is stored before sign-in and restored after.
- Logout clears the service-worker cache.
- Playwright signs in via Clerk testing tokens.
- **Tests first:**
  - Missing, expired or wrong-issuer JWTs get 401.
  - The first sign-in creates exactly one pending member, even with concurrent requests.
  - The bootstrap email becomes admin.
  - The intent survives the round trip.
  - State-changing requests from a bad `Origin` get 403.

### S1.3 Invites, join requests, approval: M · W3
- **Depends on:** S1.1, S2.1, S6.1 · **Owns:** `src/worker/members/invites*`, `src/worker/members/join*`, `src/app/routes/join/`, `src/app/routes/admin/approvals/`, plus integrator-sanctioned (2026-11-24): `src/worker/members/routes.ts` (one-line mounts of the invites/join sub-apps)
- Invites support expiry, max uses and revocation.
- A JoinRequest can come from an invite, an event link or a series link.
- Pending members see a waiting screen. They get no member directory and no attendee names.
- Admins work through an approval queue. Approval completes the member's stored RSVP intent.
- Each new request sends an `admin_tasks` notification.
- **Tests first:**
  - A pending member can't RSVP or see members, attendees or the ledger.
  - A revoked or expired invite is refused.
  - Approval completes the stored intent.
  - Admins are notified exactly once.

---

## E2: Members, settings, privacy

### S2.1 Members, roles, exit lifecycle: M · W2
- **Depends on:** S0.2, S0.4 · **Owns:** `src/worker/members/` (except invites and join), `src/app/routes/members/`, `src/app/routes/admin/members/`, `src/app/routes/profile/`
- Admin member list.
- Roles, with last-admin protection.
- Unique `payment_ref`.
- Profile, including `roster_name`.
- **Deactivate** (PLAN §6.7): cancels the member's future RSVPs through the `rsvp.cancel` interface.
- **Tests first:**
  - The 4-role permission matrix, table-driven.
  - The last admin can't be demoted.
  - `payment_ref` stays unique under concurrency.
  - An inactive member gets 403 on events and 200 on their own ledger.
  - Every change is audited.

### S2.3 Club settings: S · W2
- **Depends on:** S0.2, S0.4 · **Owns:** `src/worker/settings/`, `src/app/routes/admin/settings/`
- Bank details, quiet hours, days before an unpaid pass can be revoked, promotion cutoff, defaults, account codes, **`roster_app_url`**. The public subset is exposed at `/config`.
- **Tests first:** admin only; IBAN/bankgiro and URL validation; `/config` never leaks private fields.

### S2.4 Audit-log viewer: S · W3
- **Depends on:** S2.1 · **Owns:** `src/worker/audit/`, `src/app/routes/admin/audit/`
- **Tests first:** members get 403; filters work; pagination is stable.

### S2.5 Privacy: export, erasure, retention: M · W5
- **Depends on:** S2.1, S5.1, S6.2, S1.1 · **Owns:** `src/worker/privacy/`, `src/app/routes/privacy/`
- `/me/export` returns the member's data.
- Erasure (PLAN §16) is gated on a zero balance (or a waiver) and **deletes the Clerk user through the Clerk API**.
- Retention purges run as cron hooks.
- A privacy notice page.
- **Tests first:**
  - After erasure, there is no PII and the Clerk delete was called (mocked).
  - Ledger sums are unchanged.
  - The export covers every PII table (schema-driven).
  - The purge deletes only data past its retention window.

---

## E3: Terms, series, events

### S3.0 Events core: M · W2
- **Depends on:** S0.2, S0.4 · **Owns:** `src/worker/events/` (model, list and detail, slugs), `src/app/routes/events/` (list + detail with **slots**), `src/app/api/events.ts`
- Random slugs of 8+ characters for events and series.
- `by-slug` endpoints, plus `series/…/next`.
- Event page slots: `RsvpSlot`, `ShareSlot`, `OrganizerToolsSlot`, `AttendeesSlot`.
- Calls `publishOg` on every write.
- **Tests first:**
  - Slugs are unique and the right length.
  - `next` skips cancelled and closed events.
  - Past events are read-only.
  - Each slot renders what is registered in it.
  - A pending member sees no attendees.

### S3.1 Terms, series, captains, clone: M · W2
- **Depends on:** S0.2, S0.4 · **Owns:** `src/worker/terms/` (except recurrence), `src/app/routes/admin/terms/`
- Term status machine, series CRUD, captains, clone term, derived `pass_cap`.
- **Tests first:** invalid transitions are rejected; clone copies series without events or passes; captain permissions apply only to their own series.

### S3.2 Recurrence, skip-dates, occurrence edits: M · W3
- **Depends on:** S3.0, S3.1 · **Owns:** `src/domain/recurrence*`, `src/worker/terms/recurrence*`, `src/app/routes/admin/terms/schedule*`, plus integrator-sanctioned (2026-11-24): `src/worker/terms/routes.ts` (one-line mount of the recurrence sub-app)
- Weekly generation that is safe across DST changes.
- `rsvp_close_at` is computed in UTC from absolute minutes before start.
- Skip-dates lock at `open_for_passes`.
- An occurrence edit that would push the cap below passes sold is blocked unless overridden.
- **Tests first:**
  - fast-check property: every event lands on the right weekday and local time across both DST shifts.
  - Generation is idempotent and keeps manual edits.
  - The skip-date lock holds.
  - The cap-below-sold block holds.

### S3.3 One-off events: S · W3
- **Depends on:** S3.0 · **Owns:** `src/worker/events/oneoff*`, `src/app/routes/events/new*`, plus integrator-sanctioned (2026-11-24): `src/worker/events/routes.ts` (one-line mount of the one-off sub-app)
- Member one-offs: free, instant. Admin one-offs: optional fee, tiered with no tier 1.
- **Tests first:** a member can't set a fee or tiered allocation; a pass holder is treated as tier 2 at an admin paid one-off; only the owner, a captain or an admin can edit.

---

## E4: RSVP & allocation (critical path)

### S4.1 Allocation engine (pure TS): M · W1
- **Depends on:** S0.1 · **Owns:** `src/domain/allocation/`
- `allocate` (tiered or instant), `waitlistInsert` (A5), `promote` (with the cutoff, A6).
- **Tests first:**
  - The worked example from PLAN §6.2 with its exact output.
  - A table of waitlist order after close.
  - fast-check properties.
  - Instant allocation is pure first-come.

### S4.2 RSVP pre-close: M · W3
- **Depends on:** S3.0, S4.1 · **Owns:** `src/worker/rsvp/` (pre-close), `src/app/components/rsvp/` (pre-close; fills `RsvpSlot`), `src/app/routes/events/routes.tsx` (integrator-sanctioned 2026-11-24: import lines that register this story's event-page slots)
- PUT and DELETE an RSVP, with guests. Tier comes from `isPrepaid` (a fake until S5.3).
- Status shows Confirmed or Requested. Instant mode confirms straight away. Guest stepper.
- Emits `rsvp_changed`.
- **Tests first:**
  - One RSVP per member.
  - The guest limit holds.
  - A cancel before close creates no ledger entries.
  - Instant mode puts people on the waitlist when full.
  - Pending and inactive members are blocked.
  - A double-submitted PUT has a single effect.

### S4.3 Close processing + charges: M · W4
- **Depends on:** S4.2, S5.1, S6.1 · **Owns:** `src/worker/rsvp/close*`, plus integrator-sanctioned (2026-11-24): `src/worker/rsvp/routes.ts` (close hook import + close-on-read wiring), `src/worker/events/routes.ts` (close-on-read wiring on event reads), `src/worker/events/oneoff-routes.ts` (`markDue` on one-off creation)
- Implements PLAN §6.3: a row lock with `SKIP LOCKED`, close-on-read capped at 5 events, registered as a cron hook, charges via the ledger, notifications, and an `event_closed` outbox row.
- **Tests first:**
  - Running close twice gives an identical result.
  - Concurrent closes produce one set of charges (Postgres).
  - A member one-off produces no ledger entries.
  - At an admin paid one-off, everyone is charged.
  - Prepaid members are never charged.
  - Each notification is sent once.

### S4.4a Late RSVP, cancel, promotion, refill: M · W5
- **Depends on:** S4.3 · **Owns:** `src/worker/rsvp/postclose*`, `src/app/components/rsvp/postclose*`, `src/app/routes/events/routes.tsx` (integrator-sanctioned 2026-11-24: import lines that register this story's event-page slots), `src/worker/rsvp/routes.ts` (integrator-sanctioned 2026-11-24: one-line mount of the postclose sub-app)
- **Tests first:**
  - One test per row of the PLAN §6.4 table.
  - Cancelling while spots are free means the charge stands.
  - With two late cancels and one refill, the earliest cancel is reversed.
  - A host cancel cascades to their guests.
  - A promoted member who then cancels is a late cancel.
  - A guest added after close is tier 3.

### S4.4b Claim-a-spot + capacity changes: S · W5
- **Depends on:** S4.3 · **Owns:** `src/worker/rsvp/claim*`, `src/worker/rsvp/capacity*`, `src/app/components/rsvp/claim*`, `src/app/routes/events/routes.tsx` (integrator-sanctioned 2026-11-24: import lines that register this story's event-page slots), `src/worker/rsvp/routes.ts` (integrator-sanctioned 2026-11-24: one-line mount of the claim/capacity sub-apps)
- **Tests first:**
  - In a race between two claims, exactly one wins.
  - Lowering capacity below confirmed tier-1 is blocked without an override.
  - The override waitlists the latest prepaid members and notifies them.
  - Raising capacity promotes from the waitlist.

### S4.4c Event cancellation + material changes: S · W5
- **Depends on:** S4.3, S3.2 · **Owns:** `src/worker/rsvp/eventchange*`, `src/app/components/organizer/edit*`, `src/app/routes/events/routes.tsx` (integrator-sanctioned 2026-11-24: import lines that register this story's event-page slots), `src/worker/rsvp/routes.ts` (integrator-sanctioned 2026-11-24: one-line mount of the eventchange sub-app), `src/worker/rsvp/postclose.ts` (integrator-sanctioned 2026-11-25: 24h material-change free-cancel check in `lateCancelRsvp`)
- **Tests first:**
  - Cancelling an event leaves its net charges at 0.
  - A cancel inside the 24h window after a material change is reversed for free; outside it, normal rules apply.
  - Editing the fee of a closed event returns 409.

---

## E5: Passes & money

### S5.1 Ledger core: M · W2
- **Depends on:** S0.2 · **Owns:** `src/domain/ledger/`, `src/worker/ledger/` (service, me-read)
- `charge`, `reverse`, `recordPayment`, `adjust`, `balance`, `itemize` (FIFO allocation, partial payments, credit). Includes the self-ledger guard.
- **Tests first:**
  - fast-check: the balance always equals the sum of entries.
  - FIFO: a partial payment splits correctly; credit is consumed by later charges.
  - Reversing a reversal is refused.
  - Amounts are integers only.
  - The self-ledger guard works: blocked, and flagged when the admin is the only admin.

### S5.2 Member money screen: S · W3
- **Depends on:** S5.1, S2.3 · **Owns:** `src/app/routes/money/` (except passes and claims), `src/app/api/ledger.ts`
- **Tests first (Playwright):**
  - A member sees only their own entries.
  - Items show the event date and guest name.
  - Credit displays correctly.
  - Requesting another member's ledger returns 403.

### S5.3 Passes: offers, cap, proration, revocation: M · W4
- **Depends on:** S3.2, S5.1, S4.2 · **Owns:** `src/domain/proration*`, `src/worker/passes/`, `src/app/routes/money/passes*`, plus integrator-sanctioned (2026-11-24): `src/worker/rsvp/deps.ts` (replace `nobodyPrepaid` with real `isPrepaid`), `src/app/routes/admin/money/AdminBalances.tsx` ("revocable" filter and pass revocation), `src/app/routes/admin/money/moneyApi.ts`
- Implements `isPrepaid`.
- **Tests first:**
  - Proration table, including round half-up, and a pass is not offered when 0 events remain.
  - Two buyers for one remaining seat: exactly one succeeds.
  - Buying a pass upgrades the member's open RSVPs from Requested to Confirmed.
  - Revocation is gated on N days and the pass still being unpaid. It reverses the charge, frees the seat, downgrades the member's RSVPs and notifies them.
  - There is no refund path.

### S5.4 Admin balances, payments, adjustments: M · W3
- **Depends on:** S5.1, S2.1 · **Owns:** `src/worker/ledger/admin*`, `src/app/routes/admin/money/` (except claims and export), plus integrator-sanctioned (2026-11-24): `src/worker/ledger/routes.ts` (one-line mount of the admin sub-app)
- **Tests first:**
  - Members get 403.
  - A payment updates the balance and the FIFO allocation.
  - A waiver creates a reversal and an audit entry.
  - A double-tapped payment is recorded once.
  - The self-ledger guard applies.

### S5.5 Payment claims ("I've paid"): S · W4
- **Depends on:** S5.2, S5.4, S6.1 · **Owns:** `src/worker/ledger/claims*`, `src/app/routes/money/claims*`, `src/app/routes/admin/money/claims*`, plus integrator-sanctioned (2026-11-24): `src/worker/ledger/routes.ts` (one-line mount of the claims sub-app)
- **Tests first:**
  - A pending claim doesn't change the balance.
  - Confirming creates exactly one payment, even when double-tapped.
  - Rejecting notifies the member with the reason.
  - An admin can't confirm their own claim.

### S5.6 manager.io export: S · W5
- **Depends on:** S5.4, S2.3 · **Owns:** `src/worker/accounting/`, `src/app/routes/admin/money/export*`
- First step: the treasurer confirms the manager.io import format.
- **Tests first:**
  - Golden-file CSV.
  - Totals equal the ledger sum for the period.
  - A second export contains nothing new unless re-export is chosen.

---

## E6: Notifications & reminders

### S6.1 Notification core + inbox + policy chain: M · W2
- **Depends on:** S0.2, S0.4 · **Owns:** `src/worker/notifications/` (core), `src/app/routes/inbox/`, `src/app/api/notifications.ts`
- **Tests first:**
  - `notify` is idempotent.
  - Members see only their own notifications.
  - Deep links resolve to the right screen.
  - A policy can suppress the push while the inbox entry is still written.

### S6.2 Web push from the Worker: M · W3
- **Depends on:** S6.1, S0.3, S0.6 · **Owns:** `src/worker/notifications/push*`, `src/worker/notifications/policies/quiet-hours*`, `src/sw/push*`, plus integrator-sanctioned (2026-11-24): `src/worker/notifications/routes.ts` (one-line mount of the push sub-app), `src/sw/sw.ts` (`import "./push"`), `vitest.config.ts` (ui project also runs `src/sw/**/*.test.ts`), `src/worker/notifications/notify.ts` (one `markPushDue` call + import after the outbound_push insert)
- VAPID with a WebCrypto encryption library.
- Pushes are sent from a cron hook in **batches** sized per the S0.6 measurement.
- The client re-subscribes on every app open. The service worker always calls `showNotification`.
- 404/410 responses delete the subscription; 5xx responses back off.
- Quiet hours. A push-coverage endpoint.
- **Tests first:**
  - Mocked push service: success, 410, and 5xx with retry.
  - A message held by quiet hours is delivered at 08:00 Stockholm.
  - A batch never exceeds the size cap.
  - The SW handler shows a notification for every payload.

### S6.3 Preferences + mute: S · W3
- **Depends on:** S6.1 · **Owns:** `src/worker/notifications/policies/mute*`, `src/worker/notifications/prefs*`, `src/app/routes/settings/notifications*`, plus integrator-sanctioned (2026-11-24): `src/worker/notifications/routes.ts` (one-line mount of the prefs sub-app)
- **Tests first:** a muted category still writes to the inbox but sends no push; global mute overrides per-category settings; everything is on by default.

### S6.4 Cron Triggers: S · W2
- **Depends on:** S0.2 · **Owns:** `src/worker/scheduler/`, the cron section of `wrangler.jsonc`, `wrangler.jsonc`, plus integrator-sanctioned (2026-11-24): `src/worker/index.ts` (`scheduled()` delegates to the scheduler), `src/worker/ops/wiring.test.ts` (KV cleanup between tests)
- `scheduled()` takes an overlap lock, then reads `next_due_at` from KV. If nothing is due, it never touches Neon. Otherwise it runs the registered hooks within a time bound.
- Pings healthchecks.io. Raises an `admin_tasks` alert when the tick is stale.
- **Tests first:**
  - Nothing due means zero DB queries.
  - Overlapping runs: the second is a no-op.
  - A missed run catches up exactly once.
  - A failing hook is recorded and the other hooks still run.

### S6.5a Reminder rules engine: M · W4
- **Depends on:** S6.3, S6.4, S5.1, S4.2 · **Owns:** `src/domain/reminders/`, `src/worker/reminders/`
- **Tests first (fixed timestamps):**
  - A 500 kr balance from 2027-01-01 with a 90-day rule fires on 01-01 and 04-01, and not in between.
  - Paying below the threshold stops the reminders.
  - The un-RSVPed rule skips members who responded.
  - A muted member gets the inbox entry only.
  - The preview count equals the number actually sent.

### S6.5b Reminder admin UI: S · W5
- **Depends on:** S6.5a · **Owns:** `src/app/routes/admin/reminders/`
- **Tests first:** placeholders render; an unknown placeholder is rejected; members get 403.

### S6.6 Broadcasts: S · W4
- **Depends on:** S6.1 · **Owns:** `src/worker/broadcasts/`, `src/app/routes/admin/broadcast/`
- **Tests first:** audiences resolve correctly (all, pass holders, an event's RSVPs, captains); mute is respected; every broadcast is audited.

---

## E7: Sharing

### S7.1 Share links, edge OG, request-to-join: M · W4
- **Depends on:** S3.0, S4.2, S1.3, S0.6 · **Owns:** `src/worker/share/`, `src/app/components/share/` (fills `ShareSlot`), `src/app/routes/share/`, `src/app/routes/events/routes.tsx` (integrator-sanctioned 2026-11-24: import lines that register this story's event-page slots), plus integrator-sanctioned (2026-11-24): `src/worker/events/deps.ts` (replace no-op `publishOg`), `wrangler.jsonc` (`"/e/*"`, `"/s/*"` in `run_worker_first`), `src/worker/index.ts`, `src/worker/app.ts`
- `/e` and `/s` pages are built from KV, falling back to Neon and then to a generic page.
- Pages carry `noindex` and a CSP, and show no attendee names.
- The real `publishOg` implementation.
- Share via the Web Share API, with copy as a fallback.
- The sign-in intent is kept. Non-members are offered "request to join".
- **Tests first:**
  - A malicious title is escaped in every OG attribute.
  - A KV miss falls back as expected.
  - An unknown slug shows a friendly 404.
  - Playwright: logged out → email code → RSVP in at most 1 extra tap.
  - Playwright: a non-member sees "request to join".

---

## E8: Attendance & roster hand-off

### S8.1 Attendance marking: S · W5
- **Depends on:** S4.3 · **Owns:** `src/worker/attendance/`, `src/app/components/organizer/attendance*`, `src/app/routes/events/routes.tsx` (integrator-sanctioned 2026-11-24: import lines that register this story's event-page slots)
- Everyone confirmed defaults to attended. The organizer flips no-shows. Editable for 7 days, then admin only.
- An `admin_tasks` alert fires if attendance is still unmarked 24h after the event. No charges change.
- **Tests first:**
  - A prepaid no-show changes nothing.
  - A non-prepaid no-show's charge stands.
  - Permissions are enforced.
  - The 7-day lock holds.

### S8.2 Member attendance & "why" history: S · W6
- **Depends on:** S8.1, S5.2 · **Owns:** `src/app/routes/me/attendance*`, `src/worker/attendance/me*`, plus integrator-sanctioned (2026-11-24): `src/worker/attendance/routes.ts` (one-line mount of the me-attendance sub-app)
- **Tests first:** every ledger row tied to an event links to the history and back, in both directions.

### S8.3 Roster deep link (club side): S · W5
- **Depends on:** S4.3, S2.3 · **Owns:** `src/domain/roster-link/`, `src/worker/events/roster-link*`, `src/app/components/organizer/roster*`, `contracts/roster-import-v1/` (copy of the fixtures), `src/app/routes/events/routes.tsx` (integrator-sanctioned 2026-11-24: import lines that register this story's event-page slots), plus integrator-sanctioned (2026-11-24): `src/worker/events/routes.ts` (one-line mount of the roster-link sub-app)
- Builds the `roster-import/v1` URL (PLAN §8.1) from confirmed members and guests.
- An "Open in roster generator" button for organizers, captains and admins. A "Copy list" fallback.
- Hidden when `roster_app_url` is unset.
- **Tests first:**
  - Output matches the golden fixtures byte for byte, after decoding.
  - `short` uses `roster_name`, falling back to the first name.
  - Guests are flagged.
  - Ordering is by tier, then confirmation time.
  - A 30-player event stays under 2,000 characters.
  - Members can't see the button; it is hidden when the URL is unset.

### R1 Roster import sheet (in `BOLT-IF/roster-generator`): M · W1
- **Depends on:** none (the contract in PLAN §8.1) · **Owns (roster repo):** `frontend/src/components/ClubImport*`, `frontend/src/lib/clubImport.js`, an additive hook in `frontend/src/hooks/usePlannerState.js`, `contracts/roster-import-v1/` (**canonical fixtures**), `frontend/tests/club-import.spec.*`
- On `/planner#import=…`: decode, validate, and open an "Import from club event" sheet.
  - Match players to the directory by short name, then full name, ignoring case.
  - Unmatched players get "Add to directory", with guests labelled.
  - Confirm before replacing an unsaved draft.
  - Clear the URL fragment after import.
- **Tests first:**
  - The golden fixtures import correctly.
  - Malformed data, oversized data or an unknown `v` shows a banner and the planner still works.
  - Reloading after import doesn't re-import.
  - Unmatched players can be added.
  - The existing planner Playwright suite stays green.

---

## E9: Polls

### S9.1 Polls: M · W4
- **Depends on:** S6.1, S6.4 · **Owns:** `src/worker/polls/`, `src/app/routes/polls/`, plus integrator-approved migration (2026-11-24): `db/schema/comms.ts`, `db/migrations/`, `src/worker/core/db/migration.test.ts` (expect a contiguous chain, not exactly one file)
- **Tests first:**
  - Single- and multi-choice rules are enforced.
  - Voting after close is rejected.
  - Anonymous polls never reveal voters (sweep every endpoint).
  - Visibility modes behave as set.

### S9.2 Image options on R2: S · W5
- **Depends on:** S9.1 · **Owns:** `src/worker/media/`, `src/app/components/ImagePicker*`, plus integrator-sanctioned (2026-11-24): `wrangler.jsonc` (`"/media/*"` in `run_worker_first`), `src/worker/index.ts`, `src/worker/app.ts`, `src/worker/polls/routes.ts`, `src/worker/polls/rules.ts`, `src/worker/polls/model.ts`, `src/app/routes/polls/AdminPollsPage.tsx`, `src/app/routes/polls/PollDetailPage.tsx`, `src/app/routes/polls/api.ts`, `src/app/routes/polls/polls.css`
- Images are resized on the client to ≤ 300 KB. The server checks the real file type, allows at most 8 per poll, and stores them in R2.
- `/media/{key}` serves images to members only, with cache headers.
- A purge cron hook removes images 6 months after the poll closes.
- **Tests first:**
  - Non-images and oversized files are rejected.
  - Members only.
  - The purge deletes only expired images (R2 mocked via Miniflare).
  - Playwright: voting on a poll with images on mobile.

---

## E10: Experience

### S10.1 Home dashboard: S · W6
- **Depends on:** S4.4a, S5.5, S9.1 · **Owns:** `src/app/routes/home/`
- **Tests first:** explicit assertions for four fixtures: a new member, a prepaid member, a member who owes money with a pending claim, and an admin with tasks.

### S10.2 Install & push onboarding: S · W4
- **Depends on:** S6.2, S0.3 · **Owns:** `src/app/components/install/`, plus integrator-sanctioned (2026-11-24): `src/app/routes/install/` (the /install page), `src/app/shell/AppShell.tsx` (one import + one `<InstallPrompt />` line)
- **Tests first:** a user-agent matrix decides which prompt shows; no permission request on first load; no re-ask after a decline.

---

## E11: Launch

### S11.1 Club-week scenarios: M · W7
- **Depends on:** all functional stories · **Owns:** `tests/scenarios/`, `tests/e2e/club-week*`
- The integrator agent starts this from W2 and grows it every wave.
- It runs a full term end to end:
  1. Term setup, captains, passes, and one revocation.
  2. Series events, plus admin-paid and member one-offs.
  3. RSVPs and guests, close, late cancels and refills.
  4. A material change.
  5. Attendance and the roster deep link.
  6. Claims and payments, reminders, a poll, and the manager.io export.
- The final ledger is asserted line by line.

### S11.2 Member import with opening balances: S · W6
- **Depends on:** S2.1, S5.1 · **Owns:** `src/worker/importer/`, plus integrator-sanctioned (2026-11-24): `src/worker/auth/wiring.ts` (link pre-provisioned members by verified email on first sign-in)
- Imported members are pre-provisioned as members without a Clerk link. The link is made on first sign-in, matched by verified email.
- **Tests first:**
  - Balances import exactly.
  - Re-running the import is idempotent.
  - Malformed rows are reported with no partial import.
  - First sign-in links to the imported member, not a duplicate.

### S11.3 Device QA & launch checklist (a checklist, not tests): S · W8
- **Depends on:** S11.1, S10.2 · **Owns:** `docs/LAUNCH.md`
- A real-device matrix covering installation, push, WhatsApp previews, Clerk sign-in and the roster deep link.
- Lighthouse, a restore drill, and a free-tier budget check.
- Rollout per PLAN §14.

---

## E12: Receipts (Kvitto)

Full spec: [`docs/plans/RECEIPTS-PLAN-v6.md`](./plans/RECEIPTS-PLAN-v6.md) (section numbers below refer to it). Approved by Ashok 2026-12-17. Flag `FLAG_RECEIPTS` (off until gates H2 and H4 pass).

```
W0  S12.0 contract (integrator) · chore/pdf-deps (blocked on H1)
W1  S12.1 domain · S12.2 settings · S12.4 receipt UI kit · S12.3 PDF engine (after S12.1 + chore/pdf-deps)
W2  S12.5 worker API
W3  S12.6 member screens · S12.7 admin register & issue-for-member
W4  S12.8 bulk ZIP (stacks on S12.7)
W5  S12.9 E2E, docs, device QA
```

### S12.0 Receipts contract — integrator · S
- **Owns:** `db/migrations/0013_receipts.sql`, `db/migrations/meta/`, `db/schema/receipts.ts`, `db/schema/club.ts`, `db/schema/index.ts`, `drizzle.config.ts`, `src/domain/receipts/types.ts`, `src/domain/receipts/layout-version.ts`, `src/worker/notifications/notify.ts`, `src/worker/notifications/notify.db.test.ts`, `src/worker/core/db/receipts-migration.db.test.ts`, `src/worker/privacy/export.ts`, `src/worker/privacy/privacy.db.test.ts`, `wrangler.jsonc`, `worker-configuration.d.ts`, `docs/STORIES.md`, `docs/INDEX.md`, `docs/plans/`
- **Depends on:** nothing.
- **Tests first:**
  - the migration applies as part of the full chain;
  - a second active `receipt_entry` for the same ledger entry violates the unique index, and making the first one inactive frees it;
  - `notify({ push: false })` writes an inbox row, skips the policy chain and queues no `outbound_push`;
  - the export includes receipts, without admin actor columns or the idempotency key;
  - erasing a member leaves their receipts byte-identical;
  - `check-migrations.sh` passes.
- Do:
  - add §3, §5, §6.2, `layout-version.ts` (`export const CURRENT_LAYOUT_VERSION = 1;`), and `FLAG_RECEIPTS` set to `"off"` in both production and preview (⚑7);
  - register `receipt` for export and `receipt_entry` / `receipt_number_seq` as non-personal in the privacy test, and add receipts to `export.ts` (§6.1);
  - paste §9 into STORIES, and §1 + §1.1 into DECISIONS (⚑1 cites Bokföringslagen and GDPR Art. 17(3)(b));
  - create `docs/areas/receipts.md` (a skeleton linking this plan) and add an INDEX row.

### chore/pdf-deps — integrator · XS (not a story branch, so no Owns check)
- Changes **only** `package.json` and `package-lock.json`: `npm install --save-exact pdf-lib@1.17.1 @pdf-lib/fontkit@1.1.1 fflate@0.8.4`.
- Never run `npm ci` locally; it wipes `node_modules`.
- The `resolved` URLs in `package-lock.json` must work for Cloudflare Workers Builds and GitHub CI. If CI can't reach the PayPal registry, regenerate those entries against `registry.npmjs.org` (same versions) before merging.
- pdf-lib's last release was in 2022. It is stable and has few dependencies, which is acceptable.
- Blocked on gate H1.

### S12.1 Receipts domain — pure · M · high tier
- **Owns:** `src/domain/receipts/` (except `types.ts`), `src/domain/ledger/itemize.ts`, `src/domain/ledger/itemize.test.ts`
- **Depends on:** S12.0.
- **Tests first:**
  1. `paidAt`: a single payment covering several charges; a partial payment followed by a top-up (paidAt = the top-up's createdAt); a waiver-only cover gives a receiptable amount of 0;
  2. receiptable = amount − waiverCover for a partly waived charge;
  3. reversed and `opening_balance` entries are excluded;
  4. period attribution for each reason in the §4.3 table, including a one-off event without a series and a club fee with no matching term;
  5. calendar-year boundary: a payment at `2026-12-31T22:30Z` (23:30 Stockholm) → 2026, and at `2026-12-31T23:30Z` (00:30 on Jan 1) → 2027;
  6. grouping: 9×120 adhoc + 2×120 guest + 1×1200 pass in Spring 2027 → 2 lines `Terminsavgift för badmintonspel, Vårtermin 2027` (1200×1, 120×11); club fee first; manual note used, and truncated at 120;
  7. total equals the sum of receiptable amounts (property test over 200 random ledgers using the existing fuzz seed helper, if present);
  8. personnummer: valid and invalid Luhn, `YYMMDD+XXXX` century rule, samordningsnummer, normalisation;
  9. `formatReceiptNumber(2027, 1) === "20270001"`, and seq 10000 throws;
  10. `previewHash` is stable under input order and changes when an amount changes;
  11. `reviewState`: the flag appears after a reversal, clears with a matching ack hash, and reappears on a further change;
  12. ported `formatCurrency` / `formatDateSwedish` match KvittoMaker's outputs for `1490 → "1 490 kr"` and `"06 september 2025" → "06 September 2025"`.
- Do: §4 fully, plus `format.ts` and `strings.ts` (§7.3). Export `paidAt` from `itemize.ts` and reuse `sortedLiveRows`; **do not change** the behaviour of `itemize` or `waiverCoverSek` (their existing tests must stay green and unedited).

### S12.2 Receipt details in club settings · S
- **Owns:** `src/worker/settings/`, `src/app/routes/admin/settings/`
- **Depends on:** S12.0.
- **Tests first:** `GET /settings` (admin) returns the `receipt` block with the seeded values; `PUT` validates (orgName 1–80, orgNr matching `^\d{6}-\d{4}$`, address lines 1–80, email format, reference 1–80); a non-admin gets 403; the UI section renders and saves.
- Do: add `receipt: ReceiptRecipient` to `ClubSettingsValue` and the defaults. Admin Settings page: a new card section `RECEIPT DETAILS` with 6 inputs (`Organisation Name`, `Org. Number`, `Address Line 1`, `Address Line 2`, `Email`, `Our Reference`) and helper text `Printed as the recipient on every new receipt. Existing receipts keep the details they were issued with.` The receipt block is **not** exposed in `GET /settings/public`.

### S12.3 Receipt PDF engine · M
- **Owns:** `src/app/lib/receipt-pdf/`, `public/receipts/`
- **Depends on:** S12.0, S12.1 (for `format.ts` and `strings.ts`) and `chore/pdf-deps`. With more than one parent it branches from main once all of them have merged (AGENTS.md rule 7).
- **Tests first (Vitest, node env, real pdf-lib):**
  1. drawing a fixture snapshot twice is byte-identical;
  2. extracted text (decompress with `useObjectStreams:false` and inflate the content streams, or use a tiny helper) contains `KVITTO`, `N°: 20270001`, `Betalningsmottagare`, `Momsbefriad verksamhet enligt mervärdesskattelagen (ML)`, `Vårtermin`, `Ö`;
  3. a 40-line fixture produces 2 pages and puts `Sida 2 av 2` on the last;
  4. golden files: each of the 3 v1 fixtures redraws byte-equal to `golden/v1/*.pdf` (§7.5); `drawReceiptPdf` throws `receipt_not_active` for a non-active snapshot and `unknown_layout_version` for version 99;
  5. `receiptFilename` sanitises (`"Åsa Ö/Berg"` → `kvitto-20270001-Åsa-ÖBerg.pdf`);
  6. `savePdf` chooses share vs. download according to mocked `navigator.canShare` / `matchMedia`, and maps `AbortError` → `"cancelled"`;
  7. `zipPdfs` round-trips through fflate `unzipSync`.
- Do: §7 including §7.5. Add a `README.md` in `src/app/lib/receipt-pdf/` covering the font licence, how to regenerate the logo, and the layout-freeze rule written for future contributors. The 3 golden PDFs are also the H3 visual sign-off samples.

### S12.4 Receipt UI kit (presentational, no fetching) · M
- **Owns:** `src/app/components/receipts/`
- **Depends on:** S12.0 (types). It can mock `usePreparedPdf` via props.
- **Components**, all prop-driven, with callbacks for actions:
  - `PeriodKindTabs`, `PeriodList` (B.1), `ExcludedNote`;
  - `ReceiptList` + `ReceiptRow` (B.2), `IssueReceiptSheet` (C, modes `issue | reissue`), `PayerFields`, `LineEditor`;
  - `ReceiptSheet` (D, with an `adminSlot` render prop for F's extras), `StatusPill`;
  - `useRememberedPayer()` (localStorage `bcq.receipt-payer.v1`, plus a `clearRememberedPayer()` export).
- **Tests first (Testing Library):** every copy string in §8.1 C–D appears exactly; Issue is disabled until the name is valid; an invalid personnummer shows `Check the personnummer`; a description over 120 characters is blocked; the remember toggle writes and clears storage; the reissue-mode helper text; the Save button is disabled with `Preparing…` while status is `preparing`; axe has no violations; touch targets are ≥ 44 px (class assertions per the existing UI tests).

### S12.5 Receipts worker API · L · high tier
- **Owns:** `src/worker/receipts/`, plus integrator-sanctioned (2026-12-18): `src/worker/core/idempotency.ts`, `src/worker/core/idempotency.test.ts` (backwards-compatible options so receipts POSTs don't cache 4xx responses, store PII-free replay locators, and re-check receipt status on replay — review of #234, findings 2/5/7; no behaviour change for existing routes)
- **Depends on:** S12.1, S12.2.
- **Tests first (workers-pool against Postgres):**
  1. the authz matrix for every route × {member, other member, admin, inactive member, pending, signed out} (another member's receipt → 404);
  2. flags off → 404;
  3. the issue happy path, with snapshot fields equal to the preview;
  4. an idempotent replay returns the same receipt with no second number;
  5. `preview_stale` after a new payment lands between preview and issue;
  6. **20 concurrent issues** for 20 different members → numbers `20270001…20270020` contiguous, with no gaps or duplicates;
  7. **two concurrent issues** for the same member and period → exactly one succeeds and the other gets 409, with no number burned;
  8. year rollover by the Clock: issuing at 23:59 Stockholm on Dec 31 gives `2026xxxx`, and at 00:01 gives `20270001`;
  9. reissue: the old receipt becomes `replaced`, its entries go inactive, the new one has the same entries and a new number; reissuing a replaced receipt → 409;
  10. void frees the entries for a new statement;
  11. needs review: reverse a covered charge → flagged in the member and admin lists; `keep` with a stale hash → 409; with the current hash → cleared;
  12. an admin issuing for a member → one inbox row, **zero** `outbound_push` rows; a self-issue → no inbox row;
  13. `receipt_details_missing` when orgNr is blank;
  14. no personnummer appears in `audit_log`;
  15. already covered by S12.0 in `privacy.db.test.ts` (erasure keeps receipts unchanged; the export includes them). Don't duplicate it;
  16. receipt immutability: the service has no code path that updates `lines`, `total_sek`, `payer_*`, `number` or `layout_version` (static test over the module's SQL builders, like `production-wiring.test.ts`);
  17. `GET /me/receipts/:id` for a replaced or voided receipt returns 410 `receipt_not_active` whose body contains no `lines`, `payer` or `recipient`; `GET /admin/receipts/:id` returns the full `AdminReceiptView` for any status (⚑4);
  18. a new receipt's `layout_version` equals `CURRENT_LAYOUT_VERSION`, and reissue stamps the *current* version, not the old receipt's.
- Do: §6 exactly. Keep every transaction short; one ledger read per request.

### S12.6 Member receipts screens · M
- **Owns:** `src/app/routes/money/receipts/`, `src/app/routes/money/MoneyPage.tsx`, `src/app/routes/money/money.css`, `src/app/routes/money/money.test.tsx`, `src/app/routes/auth/SignOutPage.tsx`
- **Depends on:** S12.3, S12.4, S12.5. Gate H3 must pass before merge.
- **Tests first:** the `/money` GroupedList shows 3 rows and the Receipts row is hidden when the flag is off; `/money/receipts` loads periods and receipts; the issue flow (mocked API) ends on the Receipt sheet; `preview_stale` re-fetches and keeps the payer fields; reissue sends the new descriptions; Past Receipts rows have no Save button, a replaced row opens the new receipt and a voided row is not tappable; a 410 on open closes the sheet with `This receipt is no longer valid.`; offline shows the existing offline badge plus `Try Again` (follow #206 phase 1); sign-out clears `bcq.receipt-payer.v1`.
- Do: §8.1 A–D, using a `receiptsApi.ts` client in this folder, an `Idempotency-Key` per submit attempt (same pattern as `MemberClaimsPage`), and `usePreparedPdf` from S12.3.

### S12.7 Admin receipts register & issue-for-member · M
- **Owns:** `src/app/routes/admin/money/receipts/` (except `bulk/`), `src/app/routes/admin/money/AdminBalances.tsx`, `src/app/routes/admin/money/AdminMemberLedger.tsx`, `src/app/routes/admin/money/AdminMoney.test.tsx`, `src/app/routes/admin/money/money.css`
- **Depends on:** S12.3, S12.4, S12.5.
- **Tests first:** the Receipts nav row shows the needs-review count; the filter default switches by count; search filters (including by exact number); the admin sheet for a replaced or voided receipt shows the read-only content and banner but no Save/Download, Fix Details or overflow; the void confirm requires a reason and calls the API; Keep As Is sends `stateHash`; the member-ledger `Receipt` button opens the period sheet for that member and does **not** prefill from localStorage; on mobile the register shows `Open on a computer` for Bulk.
- Do: §8.2 E–F, with `receiptsAdminApi.ts` in this folder (S12.8 imports it).

### S12.8 Bulk receipts + ZIP (desktop) · M
- **Owns:** `src/app/routes/admin/money/receipts/bulk/`
- **Depends on:** S12.7 (stack on it). `chore/pdf-deps` must already be on main.
- **Tests first:** CSV parsing with errors (unknown email, bad personnummer, duplicate); the review statuses; a sequential run with idempotency keys of the form `bulk-receipt:{kind}:{key}:{memberId}`; a re-run reports replays as already issued; Retry Failed only retries failures; the ZIP contains N correctly named PDFs; below 768 px it shows `Open on a Computer`.
- Do: §8.2 G.

### S12.9 E2E, docs, device QA checklist · S
- **Owns:** `tests/e2e/receipts.spec.ts`, `docs/areas/receipts.md`, `docs/LAUNCH.md`, `docs/STATUS.md`, `docs/areas/ledger.md`
- **Depends on:** S12.6, S12.7, S12.8.
- **Tests first:** Playwright on Desktop, iPhone/WebKit and Android:
  - seed the ledger **deterministically through the API and the X-Test-Now clock** (never by clicking through screens; see the project memory on flaky click-through setups);
  - member: issue a calendar-year receipt → download → check `%PDF` magic bytes and the filename;
  - admin: void it → the member sees `Voided` with no Save button;
  - member: a new statement includes the freed items;
  - axe pass on all 3 new routes.
- Do: complete the area doc (routes, rules and error codes from §6, plus the §7.5 freeze rule), add §8.3 to LAUNCH, update STATUS and add a cross-link in the ledger doc.
- In `docs/areas/receipts.md`, add a **Manual privacy requests** section for admins:
  - **Access request:** the member's receipts are in the `receipts` array of their export.
  - **Deletion request:** erasing the member leaves issued receipts unchanged (7-year bookkeeping retention, DECISIONS ⚑1). Say so when replying to the member.

---

## E13: Split-total-cost one-offs

Full spec: [`docs/plans/SPLIT-COST-PLAN-v1.md`](./plans/SPLIT-COST-PLAN-v1.md) (section numbers below refer to it). Decisions from the interview with Ashok 2026-12-18. Rides on `FLAG_EVENTS` — no new flag.

```
S13.0 contract (integrator) → S13.1 cost-split domain (pure) → S13.2 worker billing + API
  → S13.3 UI → S13.4 E2E + docs
```

### S13.0 Split-cost contract — integrator · XS
- **Owns:** `db/migrations/0014_event_fee_mode.sql`, `db/migrations/meta/`, `db/schema/club.ts`
- **Depends on:** nothing.
- **Tests first:** the migration applies as part of the full chain; `check-migrations.sh` passes; every pre-existing event reads `adhoc_fee_mode = 'per_person'` with `settled_share_sek IS NULL`; an out-of-range `adhoc_fee_mode` violates the check constraint.
- Do: §2 — the two columns, the check constraint, the `AdhocFeeMode` export. No backfill. The plan doc, DECISIONS entry and this epic are already on main (plan PR); nothing to paste.

### S13.1 Cost-split domain — pure · S
- **Owns:** `src/worker/events/cost-split.ts`, `src/worker/events/cost-split.test.ts`
- **Depends on:** S13.0.
- **Tests first:** the §3 fixed cases (200/15 → 14, surplus 10; 200/8 → 25, surplus 0; 200/1 → 200; 0 attendees → all zeros) and the property tests (`collectedSek >= total`, `surplusSek < attendees`, integer-only inputs, invalid input throws).
- Do: §3 exactly. No floats; no imports outside the module's own types.

### S13.2 Split-cost worker billing + API · M · high tier
- **Owns:** `src/worker/events/cost-split.ts` (wiring only, no behaviour change to the pure functions), `src/worker/events/oneoff-rules.ts`, `src/worker/events/oneoff-rules.test.ts`, `src/worker/events/oneoff-routes.ts`, `src/worker/events/oneoff-routes.db.test.ts`, `src/worker/events/model.ts`, `src/worker/events/routes.ts`, `src/worker/events/routes.db.test.ts`, `src/worker/rsvp/close.ts`, `src/worker/rsvp/close.db.test.ts`, `src/worker/rsvp/refill.ts`, `src/worker/rsvp/refill.test.ts`, `src/worker/rsvp/organizer.ts`, `src/worker/rsvp/organizer.db.test.ts`, `src/worker/rsvp/eventchange.ts`, `src/worker/rsvp/eventchange.db.test.ts`, `src/worker/rsvp/postclose.ts`, `src/worker/rsvp/postclose.db.test.ts`
- **Depends on:** S13.1.
- **Tests first (workers-pool against Postgres):**
  1. close bills a `total`-mode admin one-off: 10 confirmed members + 2 guest seats → every seat charged `ceil(total/12)`, guests to their hosts, `settled_share_sek` persisted;
  2. close replay (idempotency) is a no-op — same keys, same amounts;
  3. zero confirmed seats → no charges, `settled_share_sek` stays NULL;
  4. post-close claim spot / organizer add charges `settled_share_sek`, never `adhocFee`;
  5. refill reverses the cancelled share and charges the replacement the same share; late cancel without refill keeps the charge;
  6. a `total`-mode member one-off bills nobody (display-only, D2);
  7. a `total`-mode paid club event created < 24 h out starts `scheduled` (not `closed`) and charges at close (D6);
  8. `per_person` events are unchanged (regression over the existing close tests);
  9. `POST /events` accepts `adhocFeeMode`, rejects `total` with `adhocFee < 1`, defaults to `per_person`; `GET /events/oneoff/options` returns the modes; detail routes expose `adhocFeeMode` and `settledShareSek`;
  10. `PATCH /events/:id/details` allows fee/mode edits only while `scheduled` and `settled_share_sek IS NULL` (§4).
- Do: §4 and §5. Charge/reversal keys keep today's shape (`close:{eventId}:{memberId}`, `close:{eventId}:guest:{guestId}`).

### S13.3 Split-cost UI · M
- **Owns:** `src/app/routes/events/new/NewEventPage.tsx`, `src/app/routes/events/new/new.test.tsx`, `src/app/routes/events/new/routes.tsx`, `src/app/routes/events/EventDetailPage.tsx`, `src/app/routes/events/slots.tsx`, `src/app/routes/events/slots.test.tsx`, `src/app/routes/events/events.test.tsx`, `src/app/api/events.ts`, `src/app/components/rsvp/RsvpPanel.tsx`, `src/app/components/rsvp/RsvpPanel.test.tsx`
- **Depends on:** S13.2.
- **Tests first:** every copy string in §6 appears exactly (mode toggle labels, scope-dependent helpers, "Cost: {n} kr total, split among attendees", "Each attendee pays {n} kr", "Your share is set when RSVPs close."); the mode toggle switches the fee label to "Total cost (kr)"; no per-head estimate is ever shown before close; member-scope framing kept; axe and touch-target checks per `PWA_UI_Rules.md`.
- Do: §6. Reuse the existing carded create-form structure; no new screens.

### S13.4 Split-cost E2E + docs · S
- **Owns:** `tests/e2e/split-cost.spec.ts`, `docs/areas/events.md`, `docs/areas/ledger.md`, `docs/STATUS.md`
- **Depends on:** S13.3.
- **Tests first:** Playwright, deterministic seeding through the API and the `X-Test-Now` clock (never click-through setups): create a 200 kr / 15-spot club one-off via API → RSVP a known number of members → advance the clock past close → assert each attendee's ledger entry and the event page share copy; a member one-off shows the split informationally with no ledger entries.
- Do: complete the §6 outcomes in `docs/areas/events.md` (new field, mode rules, billing timing), a cross-link in the ledger doc, and STATUS.

---

## E14: Paid club booking rules (Release A)

Full spec: [`docs/plans/BOLT-booking-implementation-plan-v3.md`](./plans/BOLT-booking-implementation-plan-v3.md), [`docs/plans/BOLT-booking-design-v3.md`](./plans/BOLT-booking-design-v3.md), [`docs/plans/BOLT-delivery-checks-v3.md`](./plans/BOLT-delivery-checks-v3.md). Operational note: production is between terms (2026-12-28); `S14.0` still adds an explicit stored per-event policy marker so both clean cutover and grandfathered dates are deterministically supported and tested. Release cadence: run `S14.0 → S14.4` + independent adversarial review at **Gate A**, then stop to evaluate before Release B/C.

```text
S14.0 contracts & rollout
  ├── S14.1 → S14.2 → S14.3
  └── S14.4 (member UX & History)
             │
          Gate A
```

### S14.0 Booking contracts, compatibility and rollout foundation · M · high tier
- **Depends on:** none · **Acceptance:** `A01`
- **Owns:** `db/schema/`, `db/migrations/`, `src/worker/core/`, `src/worker/rsvp/policy*`, `src/worker/rsvp/contracts*`, `src/worker/rsvp/deps.ts`, `src/worker/events/model.ts`, `src/worker/events/routes.ts`, `src/worker/events/routes.db.test.ts`, `src/worker/test-support/`, `wrangler.jsonc`, `src/app/api/client.ts`, `src/app/api/client.test.ts`, `src/app/api/events.ts`, `src/worker/privacy/erasure.ts`, `src/worker/privacy/export.ts`, `src/worker/privacy/privacy.db.test.ts`, `docs/plans/BOLT-delivery-checks-v3.md`, `docs/plans/BOLT-booking-implementation-plan-v3.md`
- Shared policy resolver, action contracts, common test fixtures, inventory of existing paid events/commitments/offers/obligations, minimum additive schema for late history, offer identity, financial attribution, and reliable retries, plus a single temporary activation mechanism with per-event protection marker and stale-client `409 refresh_required` guard.
- **Tests first:**
  1. clean deployment with zero existing bookings;
  2. deployment with an already-booked protected event, waiting players, and prior cancellation obligations;
  3. booking attempted during policy activation;
  4. event rescheduled across the activation date;
  5. old application writing against the expanded schema;
  6. cached PWA attempting an obsolete paid action returns `409 refresh_required`.

### S14.1 Allocation, money, cancellations and passes · L · high tier
- **Depends on:** S14.0 · **Acceptance:** `A03, A07, A08, A09, A10`
- **Owns:** `src/domain/allocation/`, `src/domain/ledger/`, `src/worker/rsvp/close*`, `src/worker/rsvp/refill*`, `src/worker/rsvp/eventchange*`, `src/worker/rsvp/cancel*`, `src/worker/rsvp/postclose.ts`, `src/worker/rsvp/claim.ts`, `src/worker/rsvp/organizer.ts`, `src/worker/rsvp/capacity.ts`, `src/worker/rsvp/deps.ts`, `src/worker/rsvp/model.ts`, `src/worker/rsvp/roster.ts`, `src/worker/events/oneoff-rules*`, `src/worker/events/cost-split*`, `src/worker/passes/`, `src/worker/terms/recurrence-routes*`, `src/worker/terms/recurrence.db.test.ts`, `src/worker/ledger/`, `src/worker/privacy/`, `docs/plans/BOLT-delivery-checks-v3.md`
- Preserve allocation engine and append-only ledger; enforce RSVP-close finality, zero replacement-triggered reversals on new-policy paid events (keeping shared charging functions), persistent late-cancel history, retained fee across re-entry, seat-scoped reversals, commitment-safe event/recurrence edits, and live pass coverage/revocation disclosure.
- **Tests first:** all 17 mandatory financial scenarios in Plan §3 `S14.1` (Anders/Erik cancellation orders at 7/8 and 8/8, Johan replacement, return + correction leaving retained 85 kr intact, covered host with confirmed guest, Ravi/Lina isolation, 200/15 split frozen at 14 kr, empty total-mode event blocking paid entry, pass bought at exact close, pass revocation before and after overdue close, partially waived charge, no-show), repeated across claims, direct joins, organizer additions, and capacity changes.

### S14.2 Waitlist, offer claims and consequential action safety · L · high tier
- **Depends on:** S14.1 · **Acceptance:** `A04, A05, A06`
- **Owns:** `src/worker/rsvp/postclose*`, `src/worker/rsvp/claim*`, `src/worker/rsvp/routes*`, `src/worker/rsvp/capacity.ts`, `src/worker/rsvp/organizer.ts`, `src/worker/rsvp/model.ts`, `src/worker/rsvp/roster.ts`, `src/worker/rsvp/offers*`, `src/worker/rsvp/unique-index.db.test.ts`, `src/worker/rsvp/refill-v2.db.test.ts`, `src/worker/rsvp/close-v2.db.test.ts`, `src/worker/rsvp/eventchange-v2.db.test.ts`, `src/worker/passes/passes-v2.db.test.ts`, `src/worker/notifications/`, `tests/qa/races.db.test.ts`, `tests/qa/rsvp-probes.db.test.ts`, `docs/plans/BOLT-delivery-checks-v3.md`
- Single shared offer reconciliation function after every paid-event roster change; offer genuine vacancies before start to all eligible waiting seats (zero automatic post-close paid promotion); explicit late join when no eligible queue exists; fresh offer IDs; linked self-service guest claims require a confirmed host; durable recoverable action identity recorded inside the business transaction.
- **Tests first (real Postgres concurrency):** all 10 race scenarios in Plan §3 `S14.2` (3 claimants / 1 and 2 vacancies, join waitlist while vacancy opens, leave waitlist after second-device claim, guest edit after host cancel, pass coverage change during claim, old offer reused after withdrawal+reissue, claim racing captain add, 17:59 lost-response recovered after 18:00, event start racing offer dispatch), plus 10:00 and 17:59 vacancies.

### S14.3 Captain roster, removals and capacity · M · high tier
- **Depends on:** S14.2 · **Acceptance:** `A11`
- **Owns:** `src/worker/rsvp/organizer*`, `src/worker/rsvp/capacity*`, `src/worker/rsvp/offers.db.test.ts`, `src/worker/rsvp/refill-v2.db.test.ts`, `src/worker/rsvp/eventchange-v2.db.test.ts`, `src/worker/rsvp/close-v2.db.test.ts`, `src/worker/members/routes.ts`, `src/worker/members/routes.db.test.ts`, `src/app/components/organizer/`, `src/app/components/rsvp/claim-capacity*`, `src/app/components/rsvp/AttendeesPanel*`, `src/app/components/rsvp/api.ts`, `docs/plans/BOLT-delivery-checks-v3.md`
- Fix `/members` directory response vs `AddMemberSheet` filter; two ordinary confirmed post-close removal choices (`Player Cancelled` vs `Reduce Headcount`); separate admin correction on verifiable mistaken entries within the edit window; captain override ahead of outstanding offers with explicit displacement warning (never converting an existing waiter via Add Member before start); stale consequence rejection (`409 stale_action`).
- **Tests first:** captain self-removal for either reason, captain removing own confirmed guest, waiting-player removal without reversal, reduce headcount with unused spots (10/12 → 9/9) and linked guests, last-seat zero guard, override displacing member and guest offers, two concurrent organizers, correction creating pre-start vacancy, blocking queue bypass for existing waiter, post-start recording of waiting player.

### S14.4 Member RSVP experience, History and communication · L
- **Depends on:** S14.0 (integrates against S14.1–S14.3) · **Acceptance:** `A02, A12`
- **Owns:** `src/app/components/rsvp/`, `src/app/routes/events/`, `src/app/routes/home/`, `src/app/routes/inbox/`, `src/app/routes/share/`, `src/app/routes/join/`, `src/app/routes/me/attendance/`, `src/app/routes/settings/`, `src/app/routes/money/passes/`, `src/worker/attendance/me*`, `src/worker/share/`, `src/worker/rsvp/postclose*`, `src/worker/rsvp/routes*`, `src/worker/rsvp/model.ts`, `docs/PUSH_NOTIFICATIONS.md`, `docs/PLAN.md`, `docs/STATUS.md`, `docs/plans/BOLT-delivery-checks-v3.md`
- Consolidate booking and claim UI into one authoritative RSVP card with required copy states from Plan §3 `S14.4`; route paid shortcuts (Home, Inbox, push, share, auth continuation) into the event without mutating bookings; update History (`Late Cancelled` distinct from `No Show`, ordinary attendees see `Not Going`), settings, help, and push copy.
- **Tests first:** 320px and 375×667 layouts, desktop/iPhone/Android Playwright, long names, keyboard/focus/screen-reader announcements, 44px targets, slow connection/double tap/background-foreground recovery, cancel with confirmed+waiting guests, qualifying free-cancel window copy, push disabled while offer remains visible, free-event shortcut regressions.

---

## E15: Invite-only series (Release B)

Full spec: [`docs/plans/BOLT-booking-implementation-plan-v3.md`](./plans/BOLT-booking-implementation-plan-v3.md) §4 (Release B). Depends on **Gate A** (`S14.0`–`S14.4`).

### S15.1 Series access policy and visibility · M · high tier
- **Depends on:** S14.4 (Gate A) · **Acceptance:** `B01, B04`
- **Owns:** `db/schema/club.ts`, `db/migrations/`, `src/worker/core/db/migration.test.ts`, `src/worker/events/audience*`, `src/worker/events/model.ts`, `src/worker/events/routes*`, `src/worker/events/oneoff-routes*`, `src/worker/events/oneoff-rules*`, `src/worker/rsvp/routes*`, `src/worker/rsvp/model.ts`, `src/worker/rsvp/postclose*`, `src/worker/rsvp/claim*`, `src/worker/rsvp/close*`, `src/worker/passes/`, `src/worker/reminders/`, `src/worker/terms/routes*`, `src/worker/terms/validate*`, `src/worker/privacy/export.ts`, `src/worker/privacy/erasure.ts`, `src/worker/privacy/privacy.db.test.ts`, `docs/plans/BOLT-delivery-checks-v3.md`
- Add series access mode (`open` | `restricted`) and one invitation table; enforce one shared access evaluation across feeds (filtered before pagination/limits), detail, attendees, RSVP, claims, reminders, pass purchases/grants, and organizer operations; keep public OG previews free of private names and drafts inaccessible.
- **Tests first:** full access matrix (admin, assigned captain, invited member, active pass holder, event-only participant, uninvited member, inactive member) across list, detail, attendees, booking, claim, purchase, grant, notifications, direct links, revoked invitations, expired passes, removed captains, deactivated accounts, guessed IDs, and forged one-off targeting.

### S15.2 Invited Players and single-event participation · M
- **Depends on:** S15.1 · **Acceptance:** `B02, B03`
- **Owns:** `src/worker/terms/`, `src/worker/rsvp/organizer*`, `src/worker/privacy/`, `src/worker/events/routes.ts`, `src/worker/passes/model.ts`, `src/app/api/events.ts`, `src/app/routes/admin/terms/`, `src/app/routes/admin/money/AssignPassSheet.tsx`, `src/app/routes/admin/money/moneyApi.ts`, `src/app/routes/admin/money/AdminMoney.test.tsx`, `src/app/routes/events/`, `src/app/routes/share/`, `src/app/routes/money/passes/`, `src/app/components/organizer/`, `src/app/components/rsvp/`, `src/app/shell/MoreSheet.tsx`, `docs/STATUS.md`, `docs/plans/BOLT-delivery-checks-v3.md`
- Admin Open / Invite-Only toggle; **Invited Players** editor for admins and assigned captains outside admin-only chrome; discrete add/remove edits preserving concurrent edits and inactive invitations; **This Event Only** via Add Member; default `0` self-service guests on new restricted series while preserving live occurrence guest limits; clone access mode and active invitations (requiring fresh captains).
- **Tests first:** remove invite with/without future bookings, remove invite while pass active, concurrent invitation edits, event-only player attempting another date or pass purchase, event-only player cancelling final booking (redirect to Events + History preserved), clone with active+inactive invitees, switching live series with existing guests to Invite-Only.

---

## E16: Court-side entry & independent guests (Release C)

Full spec: [`docs/plans/BOLT-booking-implementation-plan-v3.md`](./plans/BOLT-booking-implementation-plan-v3.md) §4 (Release C). Depends on **Gate A** (`S14.0`–`S14.4`).

### S16.1 Independent guest storage and migration · L · high tier
- **Depends on:** S14.4 (Gate A) · **Acceptance:** `C01, C05`
- **Owns:** `db/schema/club.ts`, `db/migrations/`, `src/domain/allocation/`, `src/worker/rsvp/`, `src/worker/events/roster-link*`, `src/worker/attendance/`, `src/worker/passes/model.ts`, `src/worker/privacy/`, `src/worker/terms/recurrence*`, `src/worker/ledger/routes.db.test.ts`, `src/worker/core/db/migration.test.ts`, `tests/qa/`, `docs/plans/BOLT-delivery-checks-v3.md`
- Staged expand-only migration giving `guest` direct `event_id` and `host_member_id` (optional `rsvp_id` with composite consistency FK); update every guest consumer (allocation, capacity, roster, draw link, attendance, ledger/refill, History, privacy); keep independent guests out of pre-close allocation, automatic bumping, and guest claims.
- **Tests first:** populated fixtures (cancelled/waiting/confirmed guests, completed events, issued receipts, erased accounts, existing attendance) comparing pre- and post-migration counts and financial totals; absent payer without dummy RSVP; host cancellation leaves independent guest intact; old-client removal cannot delete independent guests; compatible rollback drill.

### S16.2 Court-side Add Player and attendance · M
- **Depends on:** S16.1 · **Acceptance:** `C02, C03`
- **Owns:** `src/worker/rsvp/organizer*`, `src/worker/rsvp/routes*`, `src/worker/attendance/`, `src/app/components/organizer/`, `src/app/components/rsvp/`, `src/app/routes/events/`, `docs/plans/BOLT-delivery-checks-v3.md`
- Single shared Add Player sheet from roster and Attendance (member entry before close; independent guest entry after close with named active payer, immediate fee, and explicit `Raise to 9 & Add` when full); captain add window through `endsAt + 7 days`, captain remove through `endsAt`, admin non-cancelled dates with closed-term warning; preserve unsaved attendance marks by seat ID across sheet transitions.
- **Tests first:** two captains racing capacity bump (never silently reach 10), lost-response retry creating one guest/charge/notice/bump, retry after correction cannot recreate, two intentional same-name guests, recording formerly waiting player after start, 7-day boundary enforcement, unsaved attendance marks surviving Back/errors/adds, stale attendance request after roster change.

### S16.3 Guest financial lifecycle, notifications and privacy · M · high tier
- **Depends on:** S16.2 · **Acceptance:** `C04`
- **Owns:** `src/worker/rsvp/organizer*`, `src/worker/rsvp/eventchange*`, `src/worker/rsvp/cancel*`, `src/worker/attendance/me*`, `src/worker/attendance/routes*`, `src/worker/notifications/`, `src/worker/privacy/`, `src/app/routes/me/attendance/`, `docs/STATUS.md`, `docs/plans/BOLT-delivery-checks-v3.md`
- Immediate payer notification (actor, guest, amount, live correction contact); payer-owned guest visibility in History even without an RSVP (no unrelated event/series access); qualifying event-change cancellation rights and late-processed timely requests; wrong-payer correction and safe attributable capacity restoration; whole-event cancellation, receipt review, deactivation, erasure, export, and PII-free audit/idempotency records.
- **Tests first:** guest payer losing or lacking series access, venue change with absent payer, timely cancellation request processed late, wrong payer with existing receipt, whole-event cancellation, deactivation between open and submit, erasure followed by notification replay, cached attendance replay after guest correction.

---

## Execution protocol
1. **Contracts first.** W0 and W1 merge before W2 starts. After that, the schema, interfaces, registries and dependencies change only through a "contract change" PR reviewed by the integrator/root agent.
2. **Branching:** merge to main behind flags. Stack PRs only on a single parent.
3. **Migrations:** one initial migration. Any later change goes through the integrator queue, and CI enforces a single migration chain.
4. **After each wave:** the integrator runs the full suite plus Playwright and grows S11.1.
5. **Model tiering:** cheaper models for mechanical stories (S0.7, S2.4, S6.6, S6.5b). High effort for S0.2, all of E4 and all of E5.
6. **Human gates:**
   - S0.6 needs real devices and the domain.
   - S5.6 needs the treasurer.
   - S11.3 is done on real devices.
   - R1 is a PR to the roster repo.
7. **Cross-repo:** R1 owns the canonical `roster-import/v1` fixtures. S8.3 copies them. Any schema change bumps `v` and lands in both repos.

## Traceability
| Requirement / decision | Stories |
|---|---|
| PWA Android + iOS | S0.3, S0.4, S0.6, S6.2, S10.2, S11.3 |
| 1. Roles (+ captains) | S0.2, S1.1, S1.3, S2.1, S3.1 |
| 2. Member sessions, RSVP, guests | S3.3, S4.2, S4.4a |
| 3. Series, prepay, ad-hoc fee | S3.1, S3.2, S5.3, S4.3 |
| 4. Owed, bank transfer, paid/pending | S5.1, S5.2, S5.4, S5.5 |
| 5. Attendance and why | S8.1, S8.2, S5.2 |
| 6. Roster: separate app, deep link | S8.3, R1 |
| 7. One WhatsApp link | S3.0, S7.1, S0.6 |
| 8. Reminders, mute, frequency | S6.3, S6.4, S6.5a/b, S6.6 |
| 9. Polls + images | S9.1, S9.2 |
| Bookkeeping (manager.io) | S5.6 |
| Privacy / 7-year retention | S2.5, S12.0 |
| Receipts (Kvitto) for paid fees | S12.0–S12.9 |
| Free-tier ops | S0.5, S0.7, S6.4 |
| Paid booking rules, offers & late history (Release A) | S14.0–S14.4 (Gate A) |
| Invite-only series & single-event access (Release B) | S15.1–S15.2 (Gate B) |
| Court-side entry & independent guests (Release C) | S16.1–S16.3 (Gate C) |

**Total: 16 epics, 68 stories (67 in bolt-club-hq + R1 in roster-generator). Critical path 9.** E12 (receipts, 10 stories) was added 2026-12-17. E14–E16 (booking, invite-only series & court-side entry, 10 stories) were registered 2026-12-28.
