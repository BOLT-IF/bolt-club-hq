# BOLT Booking Redesign — Release A Handoff

**Date:** 2026-12-28 (Stockholm)  
**Repository:** `BOLT-IF/bolt-club-hq`  
**Current `origin/main`:** `69d1162`  
**Canonical spec:** [`BOLT-booking-implementation-plan-v3.md`](./BOLT-booking-implementation-plan-v3.md) · [`BOLT-booking-design-v3.md`](./BOLT-booking-design-v3.md) · [`BOLT-delivery-checks-v3.md`](./BOLT-delivery-checks-v3.md) · [`BOLT-council-v3.md`](./BOLT-council-v3.md)

---

## 1. PR & Branch Ledger

| Item | Branch | PR | Merge / HEAD SHA | Status |
| --- | --- | --- | --- | --- |
| Plan, E14–E16 registration & decisions | `docs/booking-redesign-setup` | #265 | `525745b` | **MERGED** |
| **S14.0** — Contracts, migration `0016`, rollout (`A01`) | `story/s14.0-booking-contracts` | #266 | `58d4010` | **MERGED** |
| S14.1 Owns contract (`capacity.ts`, `deps.ts`) | `chore/s14.1-owns-contract` | #267 | `4aba565` | **MERGED** |
| **S14.1** — Allocation, money, cancellations & passes (`A03, A07–A10`) | `story/s14.1-booking-money` | #268 | `8dd5b57` | **MERGED** |
| S14.2 Owns contract (`capacity.ts`, `organizer.ts`, 4 v2 test files) | `chore/s14.2-owns-contract` | #269 | `69d1162` | **MERGED** |
| **S14.2** — Waitlist, offer claims & action safety (`A04–A06`) | `story/s14.2-waitlist-offers` | *(not opened yet)* | `22f7258` + 7 dirty files | **IN PROGRESS (Round 1 fixes edited locally, uncommitted)** |
| **S14.3** — Captain roster, removals & capacity (`A11`) | *(not started)* | — | — | **NOT STARTED** |
| **S14.4** — Member RSVP card, History & comms (`A02, A12`) | *(not started)* | — | — | **NOT STARTED** |
| **Gate A** — Independent adversarial review (§5.3–§5.4) | *(not started)* | — | — | **NOT STARTED** |

> **Important:** Stop at **Gate A** after `S14.0`–`S14.4` are complete and reviewed. Do **not** start Release B (`S15`) or Release C (`S16`) without Ashok's explicit evaluation.

---

## 2. Exact State of In-Progress `S14.2`

**Worktree:** `/home/ashok/devd/bolt-club-hq.story-s14.2-waitlist-offers`  
**Branch:** `story/s14.2-waitlist-offers` (currently based on `087874f`, NOT yet re-anchored onto merged `origin/main` `69d1162`)

### Existing commits on `story/s14.2-waitlist-offers`
- `f290d35` — `test(s14.2): add failing waitlist, offer reconciliation and concurrency race tests` (confirmed failing red before implementation)
- `22f7258` — `feat(s14.2): implement shared paid offer reconciliation, explicit booking actions and durable retry safety` (15/15 new race & offer tests green; `typecheck`, `lint`, `build`, `check-migrations`, `check-owns` green; `toRsvpView` omits null keys to keep `routes.db.test.ts` green)

### Uncommitted working-tree edits (Round 1 `ponytail-review` fixes)
An engineer subagent (`cf052867-c6c6-4d27-a46b-e5ebd04b8ef6`) was applying all 8 Round 1 review findings and running tests when handoff was requested. **Modified files (check `git diff` and verify tests before committing):**
- `src/worker/rsvp/claim.ts`
- `src/worker/rsvp/close-v2.db.test.ts`
- `src/worker/rsvp/offers.db.test.ts`
- `src/worker/rsvp/offers.ts`
- `src/worker/rsvp/organizer.ts`
- `src/worker/rsvp/postclose.ts`
- `src/worker/rsvp/refill-v2.db.test.ts`

### The 8 Round 1 `ponytail-review` findings that must be confirmed fixed
1. **Must fix:** Require `offerId` and `expectedFeeSek` on `v2` `claimSpot` (`400 invalid_body` when omitted; `409 stale_action` when mismatched), and require explicit `action` (`"join" | "waitlist_join" | "guest_edit"`) on `v2` `putLateRsvp` plus `expectedFeeSek` on `action: "join"`. Keep `legacy` optional. Verify all `v2` calls across `refill-v2`, `close-v2`, `eventchange-v2`, `passes-v2`, and `offers.db.test.ts`.
2. **Must fix:** Include pre-clear `offerId` in `v2` `claimSpot` ledger key suffixes (`guest:${target.id}:${target.offerId}` and `${row.id}:${row.offerId}`) instead of `now.getTime()` so a same-millisecond re-claim after a free cancel cannot collide with an already-reversed entry. Confirm `FixedClock` regression test exists and passes.
3. **Should fix:** Reject `action: "waitlist_join"` when `!reopening` (`existing` is already active) with `409 stale_action` (`reason: "status_changed"`, `actualStatus: existing.status`) so a stale `guests: []` payload cannot silently cancel a guest.
4. **Should fix:** Fill test blind spots in `offers.db.test.ts`:
   - Durable `booking_action` replay after `idempotency_record` deletion on `putLateRsvp` and `lateCancelRsvp` (including renaming a guest before replay to verify live name hydration, and mismatched-action retry returning `409 idempotency_key_payload_mismatch`).
   - `claimSpot` + `GET /rsvp/postclose` with a **real `pass` row** bought at exact `rsvpCloseAt` (85 kr, no coverage) and a covered host whose guest still pays 85 kr.
5. **Should fix:** Replace duplicate local `toView` in `src/worker/rsvp/organizer.ts` with `const toView = toRsvpView;`.
6. **Should fix:** Extract `replayBookingAction(tx, key)` into `src/worker/rsvp/offers.ts` and share one small reply helper for `replayed` / `stale_action` / `idempotency_key_payload_mismatch` across `claim.ts` and `postclose.ts`.
7. **Nice to have:** Move `newConfirmedCount` calculation in `claim.ts` inside the `legacy` branch.
8. **Nice to have:** Omit null `offerId` / `firstLateCancelledAt` keys in `hydrateBookingActionResponse` (`offers.ts`) so replayed JSON matches `toRsvpView`.

### Immediate steps to finish `S14.2`
1. In `/home/ashok/devd/bolt-club-hq.story-s14.2-waitlist-offers`, inspect `git status` and `git diff` against the 8 items above (finish any incomplete edit if the previous subagent stopped mid-way).
2. Run verification against `bolt-club-pg18`:
   - `npm run typecheck && npm run lint && npm run build`
   - `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/club_test npx vitest run --project db src/worker/rsvp/offers.db.test.ts src/worker/rsvp/refill-v2.db.test.ts src/worker/rsvp/close-v2.db.test.ts src/worker/rsvp/eventchange-v2.db.test.ts src/worker/passes/passes-v2.db.test.ts src/worker/rsvp/routes.db.test.ts src/worker/rsvp/postclose.db.test.ts src/worker/rsvp/claim.db.test.ts src/worker/rsvp/capacity.db.test.ts src/worker/rsvp/organizer.db.test.ts`
   - Also run full `--project domain --testTimeout=15000`, `--project worker`, `--project ui --testTimeout=15000` (if `draw.test.ts` or `media.test.ts` times out under parallel CPU load, rerun solo with higher `--testTimeout`).
   - `bash scripts/ci/check-migrations.sh db/migrations`
3. Commit the review fixes: `git -c commit.gpgsign=false commit -m "fix(s14.2): address ponytail review findings"`.
4. Run a fresh **Round 2 `ponytail-review`** (`Verdict: Ship.`) reading the diff + connected callers.
5. Re-anchor `story/s14.2-waitlist-offers` cleanly onto `origin/main` (`69d1162` — since #268 & #269 are already merged):
   - `git fetch origin main`
   - `git reset --hard origin/main`
   - `git -c commit.gpgsign=false cherry-pick <red-sha> <green-sha> <fix-sha>`
   - Verify `git diff --name-only origin/main..HEAD > /tmp/s14.2-main-changed.txt && bash scripts/ci/check-owns.sh docs/STORIES.md S14.2 /tmp/s14.2-main-changed.txt` exits 0.
6. Push (`git push -u origin story/s14.2-waitlist-offers`) and open PR targeting **`main`** (`gh pr create`) with summary, all 10 concurrency races checked off, verification numbers, and 2-round `ponytail-review` summary.

---

## 3. Environment & Hard Constraints

- **Never touch `/home/ashok/devd/bolt-club-hq`:** It sits on `main` (`62fb1be`) with Ashok's pre-existing uncommitted files. Do all work in clean isolated git worktrees.
- **Worktrees currently on disk (Release A):**
  - `/home/ashok/devd/bolt-club-hq.booking-redesign-setup` (`docs/booking-redesign-setup`, merged)
  - `/home/ashok/devd/bolt-club-hq.story-s14.0-booking-contracts` (`story/s14.0-booking-contracts`, merged)
  - `/home/ashok/devd/bolt-club-hq.chore-s14.1-owns-contract` (`chore/s14.1-owns-contract`, merged)
  - `/home/ashok/devd/bolt-club-hq.story-s14.1-booking-money` (`story/s14.1-booking-money`, merged)
  - `/home/ashok/devd/bolt-club-hq.chore-s14.2-owns-contract` (`chore/s14.2-owns-contract`, merged)
  - `/home/ashok/devd/bolt-club-hq.story-s14.2-waitlist-offers` (`story/s14.2-waitlist-offers`, **in progress**)
  - `/home/ashok/devd/bolt-club-hq.docs-handoff` (`docs/booking-redesign-handoff`, this handoff doc)
- **Fast `node_modules` for new worktrees:** `cp -al /home/ashok/devd/bolt-club-hq.story-s14.1-booking-money/node_modules <new-worktree>/node_modules` (instant hardlink copy on same filesystem).
- **Local PostgreSQL 18 via Podman (no Docker installed):**
  - Container name: `bolt-club-pg18` (`127.0.0.1:5432`, user `postgres`, password `postgres`, db `club_test`, `--tmpfs /var/lib/postgresql:rw,size=2g`, `fsync=off synchronous_commit=off full_page_writes=off`).
  - Check readiness before DB tests: `podman exec bolt-club-pg18 pg_isready -U postgres -d club_test`.
  - Pass `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/club_test`.
- **GPG signing fails in agent shells (1Password):** Always commit with `git -c commit.gpgsign=false commit ...`. For re-anchoring branches, use `git reset --hard <base>` + `git -c commit.gpgsign=false cherry-pick ...` instead of `git rebase`.
- **Feature flag & cutover:** `FLAG_BOOKING_V2` stays `"off"` in `wrangler.jsonc` until Gate A passes. Production is between terms (2026-12-28). Never infer grandfathering from event dates or RSVP counts — always use `resolveEventBookingPolicy(e)` (`event.booking_policy`).
- **Core invariants:** Whole kronor integers only; append-only ledger; `Idempotency-Key` on every write; injected `Clock` (never `Date.now()` in domain/worker code); Stockholm display times; lock order **`series` → `pass` → `event` → `ledger_entry`**; zero PII (no guest names/emails) in `booking_action.response_json`.
- **CI enforcement:** `.github/workflows/ci.yml` runs `scripts/ci/check-owns.sh docs/STORIES.md <story>` on `story/s<id>-<slug>` PRs and `scripts/ci/check-migrations.sh db/migrations`. If a story needs a file outside its `Owns`, open a tiny `chore/s<id>-owns-contract` PR first.
- **Operating rules per story:** One story at a time, one PR per story, tests-first failing commit → green commit, always push to GitHub and open PRs. Run `ponytail-review` on every story until `Verdict: Ship.`. For UI stories (`S14.3`, `S14.4`), also follow `docs/PWA_UI_Rules.md` and `design-taste-frontend` with live browser inspection & screenshots (`320px`, `375×667`, desktop) attached to the PR description.

---

## 4. Architecture Map — What Is Already Built (`S14.0`–`S14.2`)

- **Schema & Policy (`S14.0` — PR #266):**
  - `db/migrations/0016_booking_v2_contracts.sql`: `event.booking_policy` (`'legacy'|'v2'`, default `'legacy'`), `rsvp.{first_late_cancelled_at, offer_id, active_charge_entry_id, active_charge_reused}`, `guest.{first_late_cancelled_at, offer_id, active_charge_entry_id}`, `booking_action` table with `UNIQUE (idempotency_key, actor_id, event_id)`.
  - `src/worker/rsvp/policy.ts`: `isPaidClubEvent`, `resolveEventBookingPolicy`, `defaultBookingPolicyForNewEvent`, `inventoryPaidEvents`, `activateBookingPolicyV2`.
  - `src/worker/rsvp/contracts.ts`: `BOOKING_CONTRACT_VERSION = "2"`, `BOOKING_CONTRACT_HEADER = "X-Booking-Contract"`, `requireBookingContractVersion` (`409 refresh_required`), `hashBookingPayload`, `findBookingAction`, `recordBookingAction`.
  - `src/app/api/client.ts`: sends `X-Booking-Contract: 2`, calls `markClientOutdated()` on `409 refresh_required`.
  - `src/worker/privacy/erasure.ts` & `export.ts`: erases `booking_action`, exports new columns.
- **Money, Cancellations, Edits & Passes (`S14.1` — PR #268):**
  - `src/worker/rsvp/close.ts`: `closeEventLocked(tx, clock, e)` (series→event lock order, live pass re-verification, stamps `activeChargeEntryId`/`activeChargeReused = false`).
  - `src/worker/rsvp/refill.ts`: `isUnsettledTotalEvent(e)`; `afterSeatsFilled` is a no-op on `v2` (legacy preserved); `chargeConfirmedCandidate` accepts optional `prepaid?: PrepaidPort`, blocks unsettled `total`-mode `v2` events, reuses unreversed seat charges (`activeChargeReused = true`).
  - `src/worker/rsvp/eventchange.ts`: `reverseMemberEventCharges` honors `seatScope`/`guestId` on **both** `v2` (never reversing `activeChargeReused = true`) and `legacy`; partial waivers (`waiverCoverSek > 0`) hold back auto-reversal and audit `ledger.reversal_review_needed`; `cancelEvent` tracks per-member `reversedMembers`/`reviewMembers` sets (4-case notification) + `reviewNeededCount` audit; shared `validateCommitmentSafeEdit` protects booked non-`member_oneoff` events (`409 commitment_protected` / `409 event_closed`); inline overdue close skips `draft` terms.
  - `src/worker/rsvp/capacity.ts`: uses `reverseMemberEventCharges` on capacity-override reductions and clears seat attribution.
  - `src/worker/rsvp/deps.ts` & `src/worker/passes/prepaid.ts`: widened `Db` to `Db | Tx` (removed `eslint-disable` comments); enforced `pass.purchasedAt < event.rsvpCloseAt`.
  - `src/worker/passes/model.ts` & `routes.ts`: `lockRevocablePass`, `listRetroChargeableSessions`, `previewPassRevocation`, `GET /admin/passes/:id/revoke-preview` (`admin`, `Cache-Control: no-store`, lazy overdue-close side effect); `revokePass` closes overdue events first, never downgrades overdue events, retro-charges confirmed covered sessions once; revocation downgrade disclosed in `termsNotice`.
  - `src/worker/terms/recurrence-routes.ts`: inline overdue close (skipping `draft` terms) + `validateCommitmentSafeEdit`.
- **Waitlist, Offers & Action Safety (`S14.2` — branch `story/s14.2-waitlist-offers`, finishing):**
  - `src/worker/rsvp/offers.ts`: `reconcilePaidOffers`, `countEligibleQueue`, `computeSeatFeeSek`, `checkBookingContract`, PII-free `booking_action` snapshot/hydration (+ `replayBookingAction` in Round 1 fixes).
  - `src/worker/rsvp/postclose.ts`, `claim.ts`, `routes.ts`, `capacity.ts`, `organizer.ts`, `model.ts`: zero post-close auto-promotion on `v2`; fresh UUID `offerId`s; linked self-service guest eligibility; `offerExpired` hiding at start; explicit actions + `stale_action` + `refresh_required` + durable replay recovery.

---

## 5. Remaining Release A Roadmap

### Next: Finish `S14.2` (Section 2 above)

### Then: **`S14.3` — Captain roster, removals and capacity (`A11`)**
- **Owns (from `docs/STORIES.md`):** `src/worker/rsvp/organizer*`, `src/worker/rsvp/capacity*`, `src/worker/members/routes.ts`, `src/worker/members/routes.db.test.ts`, `src/app/components/organizer/`, `src/app/components/rsvp/claim-capacity*`, `src/app/components/rsvp/AttendeesPanel*`, `src/app/components/rsvp/api.ts`, `docs/plans/BOLT-delivery-checks-v3.md`.
- **Implement (Plan §3 `S14.3` & Delivery Checks `A11`):**
  - Fix `/members` directory response vs `AddMemberSheet` status filter mismatch.
  - Two ordinary confirmed post-close removal choices: **Player Cancelled** (normal cancel consequences, offers vacancy before start) vs **Reduce Headcount** (reverses applicable current charges, reduces capacity to remaining confirmed seats — e.g. `10/12 → 9/9`, blocks reducing last remaining seat to zero).
  - Simple removal with accurate consequences for pre-close, waiting, and requested seats.
  - Separate admin correction action on a verifiable mistaken entry within the existing edit window.
  - Pre-action confirmation preview showing affected players/guests, payer, charge changes, final capacity, and offers withdrawn.
  - Captain override to add a different consenting player ahead of outstanding offers with exact displacement warning; never allow ordinary Add Member to confirm an existing waiting player before start.
  - Stale capacity, financial, or displacement approval rejected (`409 stale_action`).
  - Audit records explaining actor, beneficiary, reason, capacity, and financial effects.
- **Review gate:** `ponytail-review` (`Verdict: Ship.`) **AND** `design-taste-frontend` + live browser visual inspection (social-science customer-satisfaction lens) with screenshots at `320px`, `375×667`, and desktop attached to the PR.

### Then: **`S14.4` — Member RSVP experience, History and communication (`A02, A12`)**
- **Owns (from `docs/STORIES.md`):** `src/app/components/rsvp/`, `src/app/routes/events/`, `src/app/routes/home/`, `src/app/routes/inbox/`, `src/app/routes/share/`, `src/app/routes/me/attendance/`, `src/app/routes/settings/`, `src/app/routes/money/passes/`, `src/worker/attendance/me*`, `src/worker/share/`, `docs/PUSH_NOTIFICATIONS.md`, `docs/PLAN.md`, `docs/STATUS.md`, `docs/plans/BOLT-delivery-checks-v3.md`.
- **Implement (Plan §3 `S14.4` & Delivery Checks `A02, A12`):**
  - Consolidate booking and claim UI into one authoritative RSVP card with required copy states from Plan §3 `S14.4`.
  - Send `X-Booking-Contract: 2`, explicit `action`, `offerId`, `expectedFeeSek`, `expectedStatus`; keep one `Idempotency-Key` across uncertain retries; handle `409 refresh_required` and `409 stale_action`.
  - Route paid shortcuts (Home, Inbox, push, share, auth continuation) into the event without mutating bookings.
  - Update History (`Late Cancelled` distinct from `No Show`; ordinary attendees see `Not Going`), settings, help, push copy, area docs, and `docs/PLAN.md` charging rules.
- **Review gate:** Full Playwright mobile/desktop + axe accessibility + `ponytail-review` (`Verdict: Ship.`) **AND** `design-taste-frontend` + live browser visual inspection with screenshots (`320px`, `375×667`, desktop) attached to the PR.

### Finally: **Gate A — Independent Adversarial Review (Plan §5.3–§5.4)**
- Run full integrated regression suite (`npm run typecheck && npm run lint && npm test && npm run build && npm run test:e2e`, `check-migrations.sh`, `check-owns.sh`).
- Launch a fresh-context adversarial reviewer probing all 10 attack vectors in Plan §5.3.
- Update `docs/plans/BOLT-delivery-checks-v3.md` with PR and test evidence for `A01`–`A12`.
- Report Gate A results to Ashok and **STOP before Release B (`S15`) / Release C (`S16`)**.

---

## 6. Ready-to-Paste Starter Prompt for Next Model

```text
Resume Release A of the BOLT Booking Redesign in `BOLT-IF/bolt-club-hq` using `docs/plans/BOOKING-REDESIGN-HANDOFF.md` as the current state.

Hard rules:
- Never touch `/home/ashok/devd/bolt-club-hq` (pre-existing uncommitted files); work only in clean isolated worktrees.
- Local Postgres 18 runs in Podman container `bolt-club-pg18` (`127.0.0.1:5432`, `postgres:postgres/club_test`, tmpfs + `fsync=off`).
- Always commit with `git -c commit.gpgsign=false`; use cherry-pick instead of `git rebase`.
- One story at a time, tests first, strict `check-owns.sh` compliance, push & open PRs targeting `main`.
- Run independent `ponytail-review` until `Verdict: Ship.` on every story; for UI stories (`S14.3`, `S14.4`), also run `design-taste-frontend` + live browser visual checks with `320px`/`375×667`/desktop screenshots attached to the PR.

Start by inspecting `/home/ashok/devd/bolt-club-hq.story-s14.2-waitlist-offers` (where `S14.2` Round 1 review fixes are currently uncommitted across 7 files), verify all 8 Round 1 findings are fixed and tests pass, commit, get Round 2 `ponytail-review` (`Verdict: Ship.`), re-anchor onto `origin/main` (`69d1162` — PRs #268 and #269 are already merged), push, and open the `S14.2` PR against `main`. Then execute `S14.3` → `S14.4` → Gate A adversarial review, and stop before Release B/C for evaluation.
```
