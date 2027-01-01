# Decision log

Decisions made after `PLAN.md` (v3) was written. Newest first. Every entry gives the decision, the reason, and what it changes.

Older entries (through 2026-12-16) live in [`docs/history/decisions-archive-2026-12.md`](./history/decisions-archive-2026-12.md).

## 2027-01-01: Resolve duplicate legacy Kvitto options

- Show dates for colliding historical term labels in the pickers. Keep the frozen Swedish labels. Release failed clone keys so corrected dates can be submitted without reopening the sheet.

## 2027-01-01: Publish only one term per season

- Multiple drafts are allowed. Once sales open, the season remains occupied even after closure. Preserve existing published history.

## 2027-01-01: Generate term names from dates

- Create and clone take only dates in the PWA. Generate the same season and year in the preview and worker. Retain the seasonless legacy name repair path for Kvitto. Leave series names and issued receipts alone.

## 2027-01-01: Review historical Spring fees before correction

- Flag candidates for manual review. Only correct confirmed calendar-year errors with an audited operator action. Keep the ledger and issued Kvitton intact. Payment dates may represent advance payments.

## 2027-01-01: Protect billing and Kvitto during the PWA update

- [Membership fee contract](./membership-year.md) supersedes strict rejection of redundant create and clone fields for cached clients. Recompute on opening, align supported years with Club Fees and exclude drafts from receipt attribution. Preserve issued records.

## 2027-01-01: Make the term fee period read-only

- The PWA is the only client. It sends the start date, so the term API now rejects manual `season` and `clubYear` values on create, edit and clone. This supersedes draft override support below. Billing and receipts continue to read existing records. The Club Fees API still accepts the period for a manual charge.

## 2027-01-01: Derive the fee period from term dates

- Keep the Fall–Spring year for fee coverage. New Term and Clone Term send only the name and dates so admins cannot accidentally select a different fee year. Changing a draft start date recalculates the fee period. Existing overrides and the draft API remain supported. Opening sales locks the fee period.
- Club Fees shows both dated seasons together. Charge actions and new ledger notes use the season’s calendar year, matching receipt lines. Existing ledger entries and receipts stay unchanged.

## 2026-12-31: Spring term membership year

- A Spring term starting in January–June of year Y with `clubYear = Y` resolves to club year Y−1. For example, Spring 2027 is part of 2026/2027. Pass billing and assignment previews use that membership year to find Fall coverage, including external Fall payments.

## 2026-12-31: Skip generated draft occurrences

- Admins can confirm removal of the generated occurrences they mark as skipped while the parent term is a draft. Removing the confirmed event IDs and saving the skip dates happen together. Linked bookings and financial history block removal. Clearing a skip makes a future occurrence available to generate again. Once the term opens, use event cancellation for generated occurrences.

## 2026-12-31: Bulk pass assignment

- **Decision (Ashok, 2026-12-31):** Assign one series pass to a group of selected members in a single transaction. Admins review each member’s regular or returning rate, any new club fee, and the total. If any selection, price, club fee, session count, or available capacity changes enough to invalidate the review, stop the entire batch and require a refreshed review before confirmation.

## 2026-12-31: Closed terms in member pass history

- The pass overview returns each owned pass's `termStatus`. Show unrevoked passes from closed terms under **Past Passes** with a **Term Closed** badge and omit them from Home's active-pass list. Revoked passes keep their **Revoked** badge. Term closure preserves the purchase, ledger, and booking rules.

## 2026-12-30: Delete draft terms and series

- **Decision:** Admins can delete empty draft terms and series that belong to a draft term. Series deletion removes its generated sessions in the same transaction. Linked records such as bookings, passes, and ledger entries block deletion. Deletion closes when the term opens for passes.

## 2026-12-30: Booking V2 production flag

- Enable Booking V2 for new paid club events in production and retain the existing preview flag settings. Existing events keep their stored policy. Promoting eligible events requires the separate admin cutover in [the operations runbook](./ops/backups.md#paid-booking-policy-cutover).

## 2026-12-30: Pass pricing, roster changes and pending join requests

- Include ungenerated recurrence dates in the pass total, including elapsed dates. When an event moves, its creation audit identifies the original recurrence date so pricing counts the event once and regeneration does not recreate its old date.
- Event cancellation reads applicable waivers after any concurrent balance waiver commits. Organizer removals and capacity reductions return a refreshed quote when a concurrent waiver changes the accepted amounts.
- Signing out cancels pending join RSVP requests. A late response from a cleared or replaced request cannot submit an RSVP or clear the current request.

## 2026-12-30: Audit review follow-up

- The expected roster size is up to 40 players. Export the complete roster in a generator link when it fits the import contract. If it exceeds either limit, offer the complete copy list and explain why the link is unavailable.
- A refilled legacy seat reverses the part of its fee that a balance waiver did not already forgive. Deactivation checks the matching inactive period under lock when each event is updated so old cleanup cannot cancel a reactivated member's bookings.

## 2026-12-30: Late cancellation correction and bulk receipt retries

- Admin correction can amend a late-cancelled seat without changing capacity or reissuing offers. Reverse an eligible charge only when the cancellation recorded its original entry. For older or unverified entries, correct the history and flag the charge for manual ledger review, as confirmed by Ashok. Clear the first late cancellation timestamp only when it belongs to the corrected cancellation.
- A fresh bulk receipt run uses fresh per-member keys. A retry of an uncertain attempt keeps its key and payload. A definitive stale-preview refusal permits a refreshed preview and a fresh key. The server continues to check for already receipted entries.

## 2026-12-30: Audit remediation for payment-claim retries, privacy and restore drills

- Serialize payment-claim submissions on the member row. A fresh key for a matching pending claim still returns `duplicate_claim`. Existing claims stay available for review, and retries can find claims stored under the earlier ID format.
- Privacy export includes audit snapshots for the member as subject, including roster beneficiary records. Erasure preserves snapshots about other members. Import replay stores row results without email and uses the matching request to reconstruct the response.
- Give the disposable restore database a name distinct from production even when it lives on a separate Neon branch. Check the names returned by both connections and commit the reset and restore together.

## 2026-12-29: S16.3 guest financial lifecycle, event-change notices, privacy & History

- **`/history?eventId=...` fallback link for restricted guest payers:** `organizerAddGuest`, `organizerRemoveMember` guest notices, `updateEventDetails`, and `cancelEvent` check `canAccessEvent` / `canMemberAccessEvent` before setting notification links: payers who hold access route to `/events/<shareSlug>`, while absent or uninvited payers on restricted series route to `/history?eventId=<eventId>` without exposing roster endpoints (`GET /events/:id` and `/attendees` remain `403 not_eligible`).
- **History `canOpenEvent` privacy guard & guest-only summary:** `GET /me/attendance` resolves live `canAccessEvent` per item as `canOpenEvent`. When `canOpenEvent === false`, `AttendanceHistoryPage` renders a static non-clickable card title without chevron, adds `"Guest billing record · Event roster is restricted"`, labels independent guests with `Independent` and `Guest Only` badges, and summarizes guest-only rows separately (`Guest Event` / `Guest Events`) without inflating member attendance counts.
- **Attributable capacity restoration on `admin_correction`:** `isCapacityRestoreAttributableAndSafe` allows `admin_correction` with `restoreCapacity: true` to restore `e.capacity - 1` (logged as `restoredCapacity: true` in `event.roster_correction`) only when the target is an active confirmed independent guest whose `event.roster_add_guest` audit recorded `bumpCapacity: true` and `capacityAfter === e.capacity`, no subsequent capacity-mutating audit row (`event.capacity`, roster capacity change, or `event.occurrence_update` capacity change) occurred after that add, and remaining confirmed spots fit inside `e.capacity - 1 >= 1`. Otherwise capacity stays unchanged and pre-start vacancies are offered via `reconcilePaidOffers`.
- **Material-change guest notices & erasure scrubbing:** `updateEventDetails` notifies active independent-guest payers absent from `rsvp` with guest name(s), `${feeSek} kr`, Stockholm free-cancel deadline (`min(now + 24h, startsAt)`), and live organizer contacts (`seriesCaptain` → active creator → active admin → `"a club admin"`). `eraseMember` scrubs erased actors' display names from `org-add-guest-notify:%` notifications in other members' inboxes and adds `event.roster_add_guest` to `rosterNoteActions`; `createNotifyPort` drops notifications targeting `"erased"` or missing recipients before insert or push queueing.

## 2026-12-29: S16.2 court-side Add Player, authority windows, and lifted attendance draft

- **Unified `Add Player` sheet (`Member` | `Guest`):** Pre-close events render the Member picker only; post-close events add the `Guest` tab (`POST /events/:id/roster/add-guest/preview` + `/add-guest` under `X-Booking-Contract: 2`). Full post-close events confirm explicit capacity bumps (`Raise to N & Add`, `bumpCapacity: true` + `expected`), and post-start events unlock waitlisted/offered members so captains can record who actually played.
- **Authority windows & closed-term warnings:** `CAPTAIN_ADD_WINDOW_MS` (`endsAt + 7d`) governs captain `Add Player` (`assertCanAdd` / `organizerCapabilities.canAdd` / `AttendanceView.canAddPlayer`); captain removals stop at `endsAt` (`canRemove`), while admins can manage non-cancelled dates with `admin_correction` after end (`canAdminCorrect`). Closed-term writes stay allowed with explicit amber `Closed Term` notices.
- **Lifted attendance draft & `rosterVersion` concurrency guard:** `OrganizerToolsHub` holds unsaved `attendanceDraft` keyed by seat ID across sheet swaps (`Attendance` ↔ `Add Player`), `Back`, errors, and reloads. `PUT /events/:id/attendance` checks `expectedRosterVersion` and returns `409 { error: "roster_changed", attendance }` so unsaved `no_show` marks survive concurrent adds.
- **PII-free durable replay & audit:** `booking_action` stores `{ guest: { id, hostMemberId, status }, chargedSek, capacityBefore, capacityAfter }` (no `guestName`, recovered via `hydrateGuestAddActionResponse`); `event.roster_add_guest` audit records omit `guestName`, and `idempotency_record` is skipped via `X-Skip-Idempotency-Store: 1`.

## 2026-12-29: S16.1 independent guest storage, compatibility trigger, and contract guards

- **`0018_independent_guests` compatibility trigger & composite FK:** `guest` gains `NOT NULL` `event_id` and `host_member_id` while `rsvp_id` becomes nullable with composite FK `guest_rsvp_event_host_fk (rsvp_id, event_id, host_member_id) -> rsvp(id, event_id, member_id)` and indexes `guest_event_status_idx` / `guest_host_member_idx`. A `BEFORE INSERT` trigger (`guest_fill_event_and_host_from_rsvp`) populates `event_id` and `host_member_id` from `rsvp` **only** when `rsvp_id IS NOT NULL AND event_id IS NULL AND host_member_id IS NULL`, keeping pre-S16.1 linked-guest writers compatible while letting buggy partial writes fail `NOT NULL` fast.
- **`409 independent_guest_blocks_reduction`:** Independent confirmed guests (`rsvp_id IS NULL`) cannot be bumped into an unclaimable waitlist; `CapacityPreview` exposes `blockedByIndependentGuests` and `independentGuestCount`, and `PATCH /events/:id/capacity` rejects reductions below `independentGuestCount` (even with `override: true`) with `409 { error: "independent_guest_blocks_reduction", independentGuestCount }`.
- **`EventAttendeesView.independentGuests` & old-client removal guard:** `GET /events/:id/attendees` returns active independent guests in a top-level `independentGuests` array (`{ id?, hostMemberId, hostDisplayName, status, requestedAt }`, exposing `id` only to organizers and never leaking guest `name`). `POST /events/:id/roster/remove` (and `/preview`) rejects old clients removing an independent guest on `legacy` events without `X-Booking-Contract: 2` with `409 refresh_required`, and persists PII-free `{ rsvp: null, guest: { id, status, offerId } }` snapshots in `booking_action` when no host RSVP exists.

## 2026-12-28: Unpaid pass revocation also retro-charges late-cancelled tier-1 sessions

- **Decision (Ashok, 2026-12-28):** When an admin revokes an unpaid season pass, `listRetroChargeableSessions` (`src/worker/passes/model.ts`) retro-charges both `confirmed` tier-1 sessions **and** `late_cancelled` tier-1 sessions covered by that pass (`purchasedAt < rsvpCloseAt`) — on `v2` events always, and on `legacy` events when `refilled = false` — provided the session has no existing unreversed charge. Refilled `legacy` late-cancels stay `0 kr`.
- **Why:** A member who held a guaranteed tier-1 seat at close via an unpaid pass and then late-cancelled consumed that commitment without ever paying for the pass; skipping it would allow free late cancellation of guaranteed spots.

## 2026-12-28: Booking, waitlist & roster redesign (E14–E16) — confirmed contract & setup

- **Decision (Ashok, 2026-12-28):** Confirmed the 3-release plan in [`docs/plans/BOLT-booking-implementation-plan-v3.md`](./plans/BOLT-booking-implementation-plan-v3.md) and [`docs/plans/BOLT-booking-design-v3.md`](./plans/BOLT-booking-design-v3.md) (superseding v1's 5-PR sequence and B7 refill distinction): **Release A** (`S14.0`–`S14.4` → Gate A, `A01`–`A12`), **Release B** (`S15.1`–`S15.2` → Gate B, `B01`–`B04`), and **Release C** (`S16.1`–`S16.3` → Gate C, `C01`–`C05`).
- **Settled rules:** RSVP close is the commitment deadline; post-close vacancies use first-valid-claim offers (no automatic post-close paid promotion); late cancellations retain their original fee even when replaced (no replacement-triggered reversals) and record durable **Late Cancelled** history; explicit priced late joins are allowed until start when no eligible queue exists; captain override ahead of outstanding offers requires an explicit displacement warning and never converts a waiting player via `Add Member` before start; a pass covers its holder's own seat only; captains may reduce headcount for themselves or their own guests (audited); pass revocation preserves existing downgrade behaviour with improved disclosure and safeguards.
- **Rollout context:** Production is currently between terms (2026-12-28); `S14.0` still establishes an explicit stored per-event protection marker so both clean cutover and grandfathered dates are deterministically supported and tested. Run `S14.0 → S14.4` + Gate A independent review first, then evaluate before Release B/C.

## 2026-12-27: Pending payment claims on Admin Member Ledger

- **Decision:** Return `pendingClaims` (pending-only, oldest `paidOn` then `id` asc, with `isOwn`) directly on `GET /api/v1/admin/balances/:memberId` so `AdminMemberLedger` can surface inline Confirm/Reject and a non-blocking `Record Payment` guardrail without a new endpoint or DB migration. Keep pending claims visually and financially separate from `ledger_entry` (never altering `balanceSek` until confirmed), hide the section completely when empty, and keep decided claim history on `/admin/money/claims` (with member links to `/admin/money/members/:id`).

## 2026-12-26: Receipts — single `Terminsavgift` line per term

- **Decision (Ashok, 2026-12-26):** Collapse all non-membership charges (`pass`, `adhoc`, `guest`, and `manual`) within a term into **one** line (`Terminsavgift för badmintonspel, {termLabel}`, `sum × 1`), rather than splitting by distinct unit price or printing raw `manual` charge notes as separate lines. Charges with no term collapse into one `Badmintonspel` line (`sum × 1`). `Medlemsavgift` (`club_fee`) stays on its own separate line first. Already-issued receipts remain frozen as issued.

## 2026-12-21: Hide `draft`-term events until term opens

- **Decision:** Hide series events in `draft` terms from member reads, RSVPs/attendees, `/e/:slug` & `/s/:slug` share links, OG KV publishing, and auto-close until the term leaves `draft` (`open_for_passes`+); `PATCH /terms/:id` schedules `markDue` on opening while admins manage draft schedules via `/series/:id/occurrences`.

## 2026-12-21: Mixed-type series via per-occurrence title & drop-in fee editing

- **Decision (Ashok, 2026-12-21):** Support alternating night types within a single series (e.g. 2 weeks Nylon / 2 weeks Feather with different drop-in fees) without adding recurrence-pattern columns or schema migrations. Extend existing `PATCH /series/:id/occurrences/:eventId` with admin-only `title` (1–120 chars) and `adhocFee` (`0..100 000` kr) — audited with before/after and triggering OG refresh — and add `canEditAdminFields` to `GET /series/:id/occurrences`. On `SchedulePage`, display non-default titles and inline drop-in fees (highlighting overrides), expose `Title` and `Drop-In Fee (kr)` in `Edit Occurrence`, and add an admin-only `Select` → sticky bar → `Edit N Nights` batch sheet that calls the existing single-occurrence `PATCH` sequentially.

## 2026-12-20: Receipts — drop Club Year, default to Term, lock member payer name & line descriptions

- **Decision (Ashok, 2026-12-20):**
  1. **Periods:** Offer **Term** and **Calendar Year** only — drop **Club Year** (`club_year`) from period options (`listPeriodOptions`), period parsing (`parsePeriodRef` rejects `club_year` with `400 invalid_period`), `PeriodKindTabs`, and bulk receipts. Keep `club_year` in the Postgres `receipt_period_kind` enum, `uiPeriodLabel`, and admin register filter for backward compatibility. Default the period picker tab to **Term** (falling back to **Calendar Year** only when terms have 0 ready items and calendar year has ready items).
  2. **Member read-only line descriptions & locked payer name:** On member routes (`POST /me/receipts`, `POST /me/receipts/:id/reissue`), the server always enforces `payer.name = member.displayName` and canonical server-owned line descriptions (`statement.lines` on issue, frozen `old.lines` on reissue), preventing accidental or intentional friskvårdsbidrag mislabeling (e.g. renaming `Medlemsavgift` or putting another person's name on a receipt). Members edit only optional `address` and `personnummer` in the UI (`IssueReceiptSheet readOnlyDetails`). If a member's profile name or canonical line contains unprintable characters, the server returns `409 unprintable_text` with guidance to update Profile or ask an admin.
  3. **Admin routes unchanged:** Admins (`POST /admin/members/:memberId/receipts`, `POST /admin/receipts/:id/reissue`) keep editable `payer.name` and `lineDescriptions` for legitimate exceptions (e.g. parent paying for a junior, or cleaning up a manual-charge description).

## 2026-12-20: Receipt PDF layout v2 (H3 visual sign-off)

- **Decision:** Keep `layouts/v1.ts`, `public/receipts/v1/`, and `golden/v1/` frozen (D22 / §7.5), add `layouts/v2.ts` + `public/receipts/v2/` + `golden/v2/`, and bump `CURRENT_LAYOUT_VERSION` to `2` before turning `FLAG_RECEIPTS` on.
- **Font:** **Plus Jakarta Sans** Regular + Bold (static TTF, SIL OFL 1.1, `OFL.txt` alongside) — chosen by Ashok from 4 rendered previews (`receipt-v2-font-options.md`). Matches KvittoMaker's Matteo geometric warmth while shrinking raw font assets from ~859 KB (`Source Sans 3`) to **~126 KB (−85%)**.
- **Date & totals:** ISO 8601 accounting date (`Datum: YYYY-MM-DD`), keeping `Avser:` period line; right-aligned Totals labels & VAT note with compact `Betald` green chevron tucked beside `Summa` (matching KvittoMaker originals); single space in `Moms 0%`.
- **Pagination & edge cases:** Tuned geometry (`MARGIN_X = 68`, `MARGIN_TOP = 64`, `MARGIN_BOTTOM = 58`, `BODY = 9.5`, `ROW_PAD = 5.5`) fits 40-line receipts cleanly on **2 balanced pages** (`19 + 21` rows, `Sida 1 av 2` / `Sida 2 av 2`); `wrap()` splits on `/[ \t]+/` so `U+00A0` stays glued; optional fields trimmed before prefixing; empty-lines totals page-break check; numeric column auto-fit (floor 7 pt).
- **Charset contract:** Excludes soft hyphen `U+00AD` (which printed visible `-`) and the two obsolete code points absent from Plus Jakarta Sans (`U+0149` `ŉ`, `U+017F` `ſ`). Both `v1` and `v2` fonts pass full coverage tests.

## 2026-12-19: S12.9 receipts E2E test harness ruling

- **Deterministic in-memory `page.route()` mocks in `tests/e2e/receipts.spec.ts`:** CI's `e2e-tests` job runs `playwright.config.ts` → `wrangler dev --local` with `ENV=prod` and `FLAG_RECEIPTS=off` (where `X-Test-Now` and `X-Test-Identity` throw by design, and Postgres is not migrated by that job). Following every other spec in `tests/e2e/` (`s5.2-member-money.spec.ts`, `s5.5-claims.spec.ts`, `club-week.spec.ts`, `split-cost.spec.ts`), `tests/e2e/receipts.spec.ts` uses `serviceWorkers: "block"` and an in-memory state machine (no click-through ledger setup), while still loading the real `/receipts/v1/` fonts and logo to verify `%PDF` generation end-to-end. Real Postgres API/authz/replay/concurrency/retention coverage lives in `src/worker/receipts/*.db.test.ts`.

## 2026-12-19: S12.8 bulk receipts + ZIP rulings

Small choices resolved while implementing `S12.8` (`src/app/routes/admin/money/receipts/bulk/`):

- **Period list derivation:** Terms come from `GET /terms` sorted newest first (English UI labels via `termLabelEnglish`, Swedish slug source via `termLabel`). Club years are derived from those terms via `resolveTermMembershipPeriod` plus the current and previous Stockholm club year (`inferClubYearFromDate`). Calendar years are the last 3 Stockholm years from `receiptIssueDate`.
- **CSV headers & validation:** Strictly `email` (required), `address` (optional), and `personnummer` (optional), matched with `normalizeHeader` from `src/app/routes/admin/bulk/csv.ts`; unknown or duplicate headers and files over 500 rows are rejected before review. Address validation checks both `validateAddress` and `isReceiptPrintable`. `Skip` clears any entered CSV text and proceeds to review with names only.
- **Replays and 410s in bulk run:** Active 201 responses with `Idempotent-Replayed: true` are labeled `Already Issued` and included in the ZIP; 410 `receipt_not_active` responses are recorded as `Failed` (`"Previously issued receipt is no longer valid."`) and excluded from the ZIP.
- **Retry Failed:** Re-previews only failed rows (to obtain a fresh `previewHash` after `preview_stale`) and re-issues with the same deterministic `bulk-receipt:{kind}:{key}:{memberId}` key.
- **ZIP filename slug:** Swedish period labels (`Vårtermin 2027`, `Verksamhetsår 2026/27`) are mapped to lowercase ASCII (`å/ä→a`, `ö→o`, spaces/slashes/underscores→`-`, strip non-`[a-z0-9-]`) as `kvitton-{slug}.zip`, defaulting to `period` if empty.

## 2026-12-19: S12.7 admin receipts UI rulings

Pre-resolved design choices recorded while implementing `S12.7` (`src/app/routes/admin/money/receipts/`):

- **Admin voided receipt banner copy:** `AdminReceiptView` (frozen in S12.0/S12.5) exposes `voidReason` without `voidedByName`/`voidedOn`. Render `Voided: {voidReason}` in the muted read-only banner (matching `ReceiptRow`), avoiding a contract/worker change PR.
- **Admin member ledger 5th action button layout:** `AdminMemberLedger.tsx` has a 2-column `.bcq-ledger-actions-grid` (currently 4 buttons). When `FLAG_RECEIPTS` is on, add the elevated `Receipt` button spanning both columns (`grid-column: 1 / -1`) so there is no orphan half-width button.
- **Admin receipt sheet `Fix Details` placement:** Keep `Save PDF`/`Download PDF` as the single primary footer button; place `Fix Details` and (below a divider) `Void Receipt` in the `⋯` overflow `ActionSheet` so `Fix Details` is not duplicated.
- **Back button target:** Call `useBackTarget({ label: "Money", fallback: "/admin/money" })` from `../../../shell/AppShell` (no edits to `AppShell.tsx`).

## 2026-12-19: S12.6 member receipts screens rulings

Design rulings resolved while building story `S12.6` (`docs/plans/RECEIPTS-PLAN-v6.md` §8.1 A–D):

- **`/money` Receipts `{n} ready` badge count:** Compute `n` as the sum of `availableCount` across `calendar_year` periods (every paid receiptable charge has a `paidYear` and belongs to one calendar year, avoiding 3× double-counting across `term`/`club_year`/`calendar_year`), with fallback `Math.max(calSum, maxKindSum)` if `calendar_year` is empty while another kind has items. Only fetch `/me/receipts/periods` when `FLAG_RECEIPTS` is on, and swallow errors silently so `/money` never breaks.
- **Exact route:** `/money/receipts` via `src/app/routes/money/receipts/routes.tsx` exporting a lazy `AppRoute` (`AppShell.tsx` already maps `/money/*` to `< Money`).

## 2026-12-18: E13 split-total-cost implementation rulings

Implementation rulings resolved while building epic E13 (`S13.0`–`S13.4`, `docs/plans/SPLIT-COST-PLAN-v1.md`):

- **Persist `settled_share_sek` for both club and member `total`-mode events:** `closeEvent` (`src/worker/rsvp/close.ts`) sets `settled_share_sek = splitTotalCost(adhocFee, confirmedSeats).shareSek` whenever `adhocFeeMode === "total"` and `confirmedSeats > 0`, for both `admin_oneoff` and `member_oneoff`, so display-only member events show the frozen `"Each attendee pays N kr"` after close without touching the ledger.
- **Instant `< 24h` club `total`-mode close notification:** pre-confirmed instant attendees on `< 24h` club `total`-mode events still receive the close share-charge notification (`"You were charged N kr for your share of ..."`) at close even though their RSVP status did not transition from `requested` to `confirmed` at close.
- **Post-close surfaces & refill notifications read settled share / reversed ledger amount:** `ClaimSpotPanel`, `PostCloseRsvpPanel`, `EventEditPanel`, and `attendance/me.ts` read `settledShareSek` (never `adhocFee`) when `adhocFeeMode === "total"`, and `afterSeatsFilled` (`src/worker/rsvp/refill.ts`) uses the actual reversed ledger `amountSek` in the refill notification.

## 2026-12-18: E13 split-total-cost one-offs — product decisions

Interview with Ashok (organizer pays a fixed total, e.g. 200 kr for a court, and wants it divided among whoever attends). Full spec: `docs/plans/SPLIT-COST-PLAN-v1.md`; epic E13 in STORIES. Nothing implemented yet.

- **Billing follows event scope:** club (admin) one-offs in `total` fee mode bill each attendee's share through the BOLT HQ ledger at RSVP close; member one-offs are display-only — the app shows the share, the money settles outside the app (same principle as member-event fees today).
- **Split basis:** the confirmed RSVP roster at close (members + guest seats), not marked attendance. Attendance marking never affects billing.
- **Rounding:** every attendee pays `ceil(total / attendees)`; the surplus is retained by the organizer/club. No credits or refunds of surplus. (The ledger is whole kronor, so 200/15 → 14 kr each, 10 kr surplus.)
- **Finality:** the share is computed once at close and persisted (`event.settled_share_sek`); post-close adds and refills use it, late cancels keep their charge unless refilled, and the collected sum may exceed the total. Accepted.
- **Instant club events:** paid `total`-mode club one-offs never start `closed`; charging happens at close processing, when the roster is known.
- What it changes: `event` gains `adhoc_fee_mode` (default `per_person`, so existing behaviour is untouched) and `settled_share_sek`; `POST /events` gains `adhocFeeMode`; the close/refill/post-close billing paths in `src/worker/rsvp/` read the mode.

## 2026-12-18: S12.5 review fixes (#234): over-cash at issue, locator replays, no raw DB errors

Two independent reviews of #234 found three majors (all reproduced against Postgres) plus a lock-order deadlock. Ashok approved these fixes on 2026-12-18. The first reviewer's 12 probes are ported into the receipts suites, inverted to assert the fix; reviewer B's parallel issue-vs-reissue probe is a test too.

- **Over-cash is refused at issue (Ashok: "Refuse + un-silenceable flag").**
  - `POST /me/receipts` and `POST /admin/members/:memberId/receipts` answer 409 `over_cash` when the member's active receipt entries **plus the new statement's entries** exceed the cash they paid (`memberReceiptedWithinCash`). Keep As Is and reissue already refused. Example: A and B receipted, A reversed, the freed cash pays C — C's issue is now refused.
  - **Needs review is also true whenever the member is over cash, and an ack can't silence it.** An ack still silences ordinary per-entry state changes, never over-cash. `needsReviewCount`, `?status=needs_review`, the member's list and `reviewDetail` include it. The detail row is `{ entryId: "over_cash", label: "Receipts exceed cash paid", was: "300 kr receipted", now: "200 kr paid" }`. Example: keep, then a refund (reverse the 200 kr payment, record the 100 kr really kept) flags the receipt again, and both Keep and reissue answer 409 `over_cash` until an admin voids it.
- **Replays never hand out a non-active receipt (⚑4).** The `idempotent` middleware gained backwards-compatible options (`src/worker/core/idempotency.ts`, granted by #236; every other route is unchanged):
  - `cacheClientErrors: false` releases the claim on a 4xx instead of storing it, so the same key can retry once the problem is fixed. This covers a cached `receipt_details_missing` or `preview_stale` blocking S12.8's deterministic `bulk-receipt:{kind}:{key}:{memberId}` re-runs.
  - `storeResponse` stores a **PII-free locator** `{ receiptId }` for a 201 snapshot: no payer, address, personnummer or lines in `idempotency_record`.
  - `replayResponse` rebuilds a replay from the database: 201 snapshot with `Idempotent-Replayed` while the receipt is active, 410 `receipt_not_active` with the status-only body once it is replaced or voided.
- **Lost HTTP record (corrects the 2026-12-17 "Receipt id" entry, which was wrong):** issue and reissue first look up a receipt already stored under the request's receipt idempotency key and answer from it (201 if active, else 410). A unique violation on `receipt.idempotency_key` during the write (two copies of one request racing) does the same. Before this fix the retry answered 409 `preview_stale` while the receipt was active and 500 once it was not.
- **No raw database error leaves a receipts write.** Drizzle's error text lists every insert parameter (payer, address, personnummer). Issue, reissue, void and keep convert any other database error into `ReceiptWriteError`, whose message keeps only the Postgres code and constraint. The global `request.failed` logger (`src/worker/index.ts`, `String(error)` for every route) is an integrator follow-up, out of scope here.
- **Unprintable text the issuer can't fix is a 409 with guidance**, so an undrawable receipt is never numbered. Typed text the issuer can fix stays 400 `unprintable_text` with `field`. The 409s are:
  - the period label (a term named `Sommar 🏸 2027`): `field: "periodLabel"`, "Ask an admin to rename the term", at preview and issue;
  - the recipient block: `field: "recipient.<field>"`, "An admin can fix them in Settings under Receipt Details", at preview, issue and reissue;
  - a line sent back **unchanged** from the default (or from the old receipt on reissue): `field: "lineDescriptions[i]"`, "Edit it on the issue sheet";
  - a receipt frozen with an unprintable label can't be reissued ("Void it and issue a new receipt").
- **Lock order (reviewer B, F3).** Every receipts write locks in one order: the old receipt (reissue only), then the `receipt_number_seq` row, then `receipt_entry`. Reissue used to deactivate the old entries before taking the number, while issue held the number lock and then inserted entries; in parallel the two deadlocked (6 of 8 rounds, 500s, no double-receipting). Reissue now takes the number right after locking the old receipt. A deadlock (40P01) or serialization failure (40001) that still occurs answers 409 `retry` (nothing was written) instead of 500.
- **The lost-record lookup runs first (reviewer B, F2).** `issue()` and `reissue()` look up a receipt stored under the request's derived key **before** the ledger read, so a retry after the HTTP record was lost reaches it through the real routes; it no longer stops at `preview_stale` or `not_active`.
- **Test 14 sweeps every table.** After issuing with a personnummer (as the member and as an admin for the member), every public table is searched for the digits; only `receipt` may hold them. `idempotency_record` is clean with the locator design.
- **Admin register `?kind=`** outside `term`, `club_year`, `calendar_year` → 400 `invalid_kind`, like `?status=`.
- **Nit:** the idempotency route label is `POST /api/v1/me/receipts`; the doubled `/api/v1` is gone (records written before this used the old label, so a replay across the deploy re-runs and then answers from the stored receipt).

## 2026-12-17: S12.5 receipts worker API details

Choices made while building `src/worker/receipts/` (plan §6). The integrator's rulings below are applied as given:
- receipts count cash only;
- `previewHash` takes `{ ref, periodLabel, entries, lines }`;
- `normalizePersonnummer(raw, issuedOn)`;
- needs-review flags any change;
- Keep As Is also refuses with 409 `over_cash`;
- text the PDF can't draw is refused with 400 `unprintable_text` and the field name;
- both flags gate every route;
- one ledger read per request.

Q1–Q7 below are the integrator's confirmed answers (2026-12-18).

- **Flag gate order (forced by an existing test):** the guard runs first, then the flag gate. Signed-out and pending callers get 401/403 as on every `/api/v1` route, because the `members/join.db.test.ts` pending sweep requires 403. Every caller the guard admits gets 404 while `FLAG_RECEIPTS` or `FLAG_MONEY` is off.
- **One read, then one write (Q4, confirmed):** each request reads in one `REPEATABLE READ, READ ONLY` transaction, then writes in one short transaction. A ledger change committed between the two isn't seen by that request; needs-review flags it on the next read. This is the plan's order.
- **Issue check order (Q7, confirmed):** the literal §6.1 order, so `preview_stale` comes before `nothing_to_receipt`. A race loser always gets `preview_stale`, and its re-preview then answers `nothing_to_receipt`.
- **Reissue (Q1–Q3, confirmed):**
  - It copies `review_ack_hash`, `review_ack_at` and `review_ack_by` unchanged. This is safe because an acknowledgement only silences that exact state, so a later ledger change still flags the new receipt.
  - When an admin reissues another member's receipt, the member gets the same `push: false` inbox item with the new number (key `receipt-ready:{newId}`). A self-reissue sends nothing.
  - It is refused with 409 `over_cash` when `memberReceiptedWithinCash` is false for the member, the same guard as Keep As Is, so an over-stated receipt can't be refreshed into a clean new number.
  - A receipt that is merely flagged (an amount changed, but still within cash) can be reissued. Its stale amounts stay flagged, and the admin can void it.
  - It stamps the **current** recipient block and layout version.
- **Admin issue-for-member (Q5, confirmed):** 404 `member_not_found` only for an unknown id. A pending or exited member with no receiptable entries gets `nothing_to_receipt`; with paid charges they get a receipt.
- **Audit (Q6, confirmed):** audit rows hold no personnummer digits at all, not even masked. `after` holds `payerName`, `hasAddress` and `hasPersonnummer` (booleans). The keep audit id includes the time, because a state hash can recur.
- **Error codes the plan doesn't name (Q7, confirmed):**
  - 400 `invalid_body`: the request body has the wrong shape;
  - 400 `invalid_status`: an unknown `?status=`;
  - 400 `invalid_reason`: a void reason that is blank or longer than 500 characters;
  - 409 `receipt_sequence_exhausted`;
  - 404 `receipt_not_found` / `member_not_found`.
- **Receipt id:** `rcp_` plus the first 32 hex characters of sha256(actor + route + HTTP key); `idempotency_key` holds the same string. (Corrected 2026-12-18: the lost-record retry did not return the stored receipt until the review fixes; see that entry.)
- **`needsReviewCount`** counts the whole club, whatever filter the register uses.
- **`reviewDetail`:** each label is `{Pass|Drop-in|Guest|Club fee} {English term}` (a manual charge shows its note instead). `was` is `N kr paid`, and `now` is `N kr paid`, `reversed`, `unpaid` or `partly paid`.
- **Printable set:** the worker imports `isReceiptPrintable` from `src/app/lib/receipt-pdf/charset.ts` (S12.3). That module has no browser or pdf-lib imports and was written to be shared with the Worker; no repo rule forbids the import. It is the only app import in `src/worker/`.

## 2026-12-17: S12.4 UI kit copy and API details

Answers from the integrator while building `src/app/components/receipts/` (plan §8.1, §9 S12.4). Presentational only: no fetching, no API imports.

- **Excluded-items note:** count = `unpaidCount + partlyPaidCount`, with **no kr figure** (adding `unpaidSek` to a count that includes partly paid items would mislead). Copy: `2 items aren't fully paid yet, so they can't go on a receipt.` / `1 item isn't fully paid yet, so it can't go on a receipt.` The `Open Money ›` link stays.
- **Plurals:** every count is pluralised (`1 item`, `14 items`, `1 item is already on receipt …`).
- **`periodLabelForUi()`** is exported from the kit: `Vårtermin 2027` → `Spring 2027`, `Hösttermin 2026` → `Fall 2026`, `Verksamhetsår 2026/27` → `Club Year 2026/27`, `Kalenderår 2027` → `2027`. Anything else (a term with a custom name) passes through unchanged.
- **Sheet title is plain text.** `BottomSheet.title` is a string, so `Receipt 20270004` is not set in mono in the title. No contract-change PR.
- **Reissue mode:** title `Fix Receipt {number}`; the issue-mode helper (`Once issued, these items can't go on another receipt…`) is dropped and only `You'll get a new receipt number. The old one is marked as replaced.` shows. Payer fields are prefilled from the snapshot, not from this device.
- **PDF error state:** inline banner `Couldn't prepare the PDF` with a tonal `Try Again` (`pdf.onRetry`); Save stays disabled. `onSave` is called synchronously in the click handler (§7.4).
- **`adminSlot`** is an object of optional nodes `{ banner, headerAction, summaryExtra, review }`, not a function.
- **`IssueReceiptSheet.onSubmit`** returns a promise: resolve = issued (the sheet then writes or clears `bcq.receipt-payer.v1` according to the toggle); reject = failed (storage untouched, the sheet stays open with every typed value, and the error message is shown with `Try Again`). An `error` prop shows an error from the caller. `rememberPayer={false}` (admin issue-for-member) hides the toggle and never reads or writes storage, so there is no prefill either.
- **Personnummer validation** is injected (`validatePersonnummer` prop); S12.6 wires in the S12.1 validator.

## 2026-12-17 · S12.2 receipt block merge semantics
`PUT /admin/settings` treats `receipt` as a partial: omitted block or omitted fields keep the saved values (other settings fields remain full-replace). Empty or invalid receipt fields are rejected (400, `receipt.<field>`), never nulled, because the columns are NOT NULL. The Org. Number input is plain text (no numeric keypad) since it contains a hyphen. Endpoints are `/admin/settings` (the story text says `/settings`).
## 2026-12-17: S12.3 receipt PDF layout v1 — measurements the plan left open
## 2026-12-17: S12.3 receipt PDF layout v1 — measurements, pagination and bundle budget

- **Decision (S12.3 agent; items 1-2 ruled by the integrator, 2026-12-17):** plan §7.3 is followed as written, with these measurements where it left numbers open.
  1. **Row padding is 6 pt above and 6 pt below the text** (a 25.5 pt row), header row included. That is KvittoMaker's 8 px top and bottom. Fidelity to `ex1.pdf` / `ex2.pdf` matters more than page count.
  2. **Pagination:** totals space is reserved only for the *last* row. Other rows use the page down to the 72 pt margin. If the last row and the totals do not both fit, the last row moves to a new page together with the totals, so the totals are never orphaned and no page holds only the repeated header row. Every page after the first repeats the header row; footer `Sida n av N` (N = actual page count) on every page of a multi-page receipt. Realistic receipts have 1-6 grouped lines, so pagination is a safety net. **S12.3 test #3** is therefore: the 40-line fixture paginates (3 pages), later pages repeat the header, totals and `Summa` sit only on the last page, each footer reads `Sida n av 3`. The golden keeps the name `forty-lines.pdf`.
  3. **Optional lines are skipped when empty** (recipient address line 2, e-mail, reference; payer address, personnummer), so no blank gaps are printed.
  4. **Payer address may hold newlines;** each is one printed line (the server allows at most 3). Long text wraps by words; a single over-long word is broken by characters.
  5. **Numeric columns** (À pris, Antal) have an 8 pt right gutter. Summa and the totals block are flush to the right margin.
  6. **Totals block (right 80%):** `Summa  {total}` sits on the right, vertically centred on the 32 pt Betald chevron. The chevron reads `Betald` (no "med Swish").
  7. **Header block is vertically centred against the logo,** as in KvittoMaker (flex `align-items: center`). Title 24 pt Bold, meta lines 10 pt.
  8. **Source Sans 3 Bold stands in for the Matteo SemiBold labels** (one extra weight is not worth another 430 KB asset).
  9. **Logo:** the `logo.png` from KvittoMaker is a 1024 px square with about 30% transparent padding on each side. v1 uses it trimmed to the visible mark (558 × 510 px at source), resized to 576 px wide, 8-bit palette PNG, 60 KB, drawn **78 pt wide** (the mark is the same size as in the padded 144 pt original) so it lines up with the left text margin like `ex1.pdf`. Plan §7.1's "144 pt wide" refers to the padded original.
- **Determinism:** pdf-lib draws random suffixes for font, image and graphics-state names (`Math.random`). Layout v1 replaces `doc.context.addRandomSuffix` with a counter, so the same snapshot gives byte-identical bytes. `PDFDocument.create({ updateMetadata: false })` stops pdf-lib stamping its own producer and dates.
- **Asset seam:** `drawReceiptPdf(snapshot, { loadAssets })`. A layout asks for `v1/fonts/...` and `v1/logo.png` relative to `public/receipts/`; the browser default is a cached `fetch('/receipts/...')`, Node tests pass `loadAssetsFromDisk` (`test-support.ts`). Paths carry the layout version (§7.5).
- **Fonts:** Source Sans 3 `3.052R` Regular and Bold TTF from the official `adobe-fonts/source-sans` release, plus its licence text as `OFL.txt`. Glyph coverage of `å ä ö Å Ä Ö é À °` is tested.
- **Zip determinism:** `zipPdfs` stamps a fixed mtime on every entry and renames duplicate file names (`name (2).pdf`) rather than silently overwriting.
- **Golden files** are generated once with `GENERATE_GOLDEN=1 npx vitest run --project ui src/app/lib/receipt-pdf/generate-golden.test.ts`, which refuses to overwrite an existing file.
- **Service worker: done in #232** (`receipts/**` in `injectManifest.globIgnores`), so the logo is not precached (§7.1). S12.3 does not touch `vite.config.ts`.
- **Accepted bundle budget (integrator, 2026-12-17):** pdf-lib needs fontkit for custom fonts, so there is no smaller route, and `@pdf-lib/fontkit` `fontkit.es` is already the only (full) ES build it ships; embedding TTFs without fontkit is not possible. Both libraries load **once, together, and only when a PDF is first drawn** (`engine.ts`: one memoised `Promise.all` of two `import()`s, started from `drawReceiptPdf`, i.e. when a receipt sheet opens). Merely importing `receipt-pdf`, or loading `/money/receipts`, fetches none of it. Accepted: about 510 KB gzip one-time on the first receipt, cached by the browser afterwards, on a rare screen. Measured (gzip -9 of the build; brotli, which Cloudflare serves, in brackets):
  - `pdf-lib` chunk (`es-*.js`): 163.6 KB (150.6 KB br)
  - `@pdf-lib/fontkit` chunk: 329.2 KB (255.5 KB br)
  - `pako` chunk: 14.2 KB (12.9 KB br)
  - layout + engine chunk (`draw-*.js`): 3.4 KB (3.1 KB br)
  - **JS total: 510.3 KB gzip (422.2 KB br).** Entry chunk unchanged (about 135.9 KB gzip).
  - Runtime assets fetched on the same first PDF (`/receipts/v1/`): Regular font 201.5 KB gz (153.8 KB br), Bold font 201.7 KB gz (155.0 KB br), logo 60.1 KB (a PNG does not compress further). **Assets total: 463.3 KB gzip (368.9 KB br).**
  - **Total transfer on the first PDF: about 973 KB gzip (about 791 KB brotli), one time. Accepted by the integrator as the v1 budget.** The assets sit outside the plan's "≤ 350 KB per lazy chunk" budget, which only measured JS; they are fetched in parallel with the JS and kept in memory for the session.
- **Fonts stay the full, unmodified Source Sans 3 release files (integrator, 2026-12-17).** A hand-written TrueType subsetter was considered and rejected: the fonts are frozen with v1 for seven years, and a silent glyph error on a legal document is worse than a slower first download. pdf-lib still embeds only the used glyphs (`subset: true`), so the PDFs stay small (about 100 KB each). Subsetting the font files with proper tooling (`pyftsubset`, run by the integrator, output committed) is a candidate for a future v2 layout; see the area doc, "Future".
- **Printable-character contract (integrator, 2026-12-17):** `src/app/lib/receipt-pdf/charset.ts` exports `RECEIPT_CHARSET_RANGES` and `isReceiptPrintable(text)`, with no browser or pdf-lib imports so the Worker can use them (S12.5 validates payer name, address and line descriptions with it, so the user gets an inline error). The set is exactly U+0020-007E, U+00A0-017F (Latin-1 Supplement and Latin Extended-A), and – — ‘ ’ “ ” • … € (U+2013, 2014, 2018, 2019, 201C, 201D, 2022, 2026, 20AC). A line break is allowed (address lines); other control characters are not. Source Sans 3 has a glyph for every code point in the set (tested for both weights). `drawReceiptPdf` throws `ReceiptPdfError` with code `unprintable_text` if any printed string (payer, address, personnummer, period, recipient, line descriptions) has a character outside the set, rather than drawing a blank box. The set is part of the layout contract: widening it is a new layout version.
- **Caching of `/receipts/v1/*`: done in #232.** `public/_headers` serves `/receipts/*` with `Cache-Control: public, max-age=31536000, immutable`; the files under `/receipts/vN/` never change once a layout version ships, so browsers keep them for a year. S12.3 did not touch `_headers`.

## 2026-12-17: S12.1 receipts count cash payments only

- **Decision (integrator, confirmed by Ashok, 2026-12-17; recorded in RECEIPTS-PLAN v6, PR #230):** a receipt is proof of money paid, so only `kind = "payment"` credit can back it.
- **Receiptable amount** = `amountSek − nonCashCoverSek` (new in `src/domain/ledger/itemize.ts`, using the same FIFO cursor and `sortedLiveRows` as `waiverCoverSek`, which is unchanged). Non-cash credit is waivers, partial reversals (`revocation` or any other reason), negative manual adjustments (goodwill) and **negative opening balances** (consistent with ⚑5). Plan §4.1 subtracted waivers only.
  - Example: a 1200 kr pass gets a 200 kr waiver (partial reversal), then `revokePass` reverses the un-waived 1000 kr with reason `revocation`. That is also a partial reversal, so it doesn't cancel the charge. `itemize` now calls the charge `paid`, but no cash covered it, so its receiptable amount is 0 and it is excluded as waived. The literal §4.1 rule would have receipted 1000 kr that nobody paid.
- **`paidAt`** = `max(charge.createdAt, createdAt of the payment that supplied the charge's last cash kronor)`, and the charge must be fully settled (status `paid`). This is what D14's "the date the charge became fully paid" means; §4.2's wording was imprecise. Effects:
  - paid 1000 kr in December 2026, then waived 200 kr in January 2027 → calendar year 2026 (waivers don't move the date);
  - prepaid 2000 kr on 2026-12-28, with the charges created in January 2027 → 2027 (credit held on account counts once the charge exists);
  - charge created 2026-12-20 and paid 2027-01-05 → 2027.
- **`reviewState` (§4.7)** uses the same formula, so a later revocation or goodwill credit that replaces cash cover flags the receipt.
- **Needs review flags in both directions (integrator ruling, after review of #231):** a linked entry needs review when it is no longer `paid`, or when its current receiptable amount is **different from** the stored `receipt_entry.amount_sek`, higher as well as lower. Example: a waiver is reversed and the remainder paid in cash, so the charge is now worth more on a receipt. The admin can void and issue a new statement that captures the full amount. A period move alone (paidAt crossing into another year after issue) is **not** flagged: the receipt stays valid as issued.
- **Over-receipt guard (integrator ruling):** `memberReceiptedWithinCash(rows, activeEntries)` compares the sum of the member's active `receipt_entry` amounts with the live cash they have paid. That is live `kind = "payment"` rows, minus live positive partial reversals of payments. S12.5 refuses **Keep As Is** with 409 `over_cash` when `ok` is false. Example: A and B are receipted, A is reversed, and the freed cash pays C, which is then receipted. Each receipt looks fine on its own, but together they state 120 kr more than was paid.
- **The preview hash covers the layout:** `previewHash` hashes the period, the Swedish `periodLabel`, the sorted `[entryId, receiptableSek]` pairs, and every default line's `[description, unitPriceSek, quantity]` in order. A term edit between preview and issue (dates that regroup lines, or a renamed season-less term) therefore gives 409 `preview_stale` instead of putting edited descriptions on the wrong lines.
- **Personnummer century rule:** the short form takes the issue **date** (`receiptIssueDate(clock.now()).issuedOn`), not just the year. `-` picks the most recent century whose birth date is not after the issue date (`271224-0007` issued on 2027-06-15 → 1927), and `+` goes one more century back. A birth date after the issue date is rejected in every form.
- **Smaller S12.1 choices (no amount changes):**
  - an entry whose receiptable amount was reduced gets its own line and is never merged with full-price entries of the same unit price;
  - `excluded.unpaidSek` is the kronor still owed across unpaid and partly paid charges;
  - on calendar-year statements, an unpaid charge counts in the Stockholm year it was created (info line only);
  - overlapping terms resolve to the earliest `startsOn`;
  - a club fee with no `club_fee` row falls back to the club year and season of the charge date;
  - a missing series, event or pass row falls back to the date rule (the term containing the event's or charge's Stockholm date) instead of throwing, so one dangling reference can't hide a member's receipts page;
  - `listPeriodOptions` lists every term, club year and calendar year holding at least one paid charge with a receiptable amount above 0, whether it is available or already on an active receipt. Waived-only and unpaid-only periods aren't listed. The optional `minYear` filter keeps periods whose last calendar year is ≥ `minYear` (term: year of `endsOn`; club year Y: Y+1). The order is terms, then club years, then calendar years, newest first within each kind;
  - every default line description is cleaned and clamped to 120 code points, so it always passes `validateLineDescription` unchanged (bulk issue sends the defaults back). Control characters and newlines become spaces, lone surrogates become U+FFFD, and the text is never cut inside a surrogate pair;
  - text bounds count code points, not UTF-16 units. The payer name and line descriptions reject control characters and malformed Unicode; the address allows `\n` only, up to 3 lines;
  - `classifyCharges`, `reviewState` and `memberReceiptedWithinCash` throw `duplicate_row_id` when two ledger rows share an id (a caller bug);
  - `formatDateSwedish("YYYY-MM-DD")` formats that calendar day directly, so a receipt date never shifts with the device's time zone.

## 2026-12-17: Receipts (Kvitto) in BOLT HQ, epic E12 (S12.0 contract)

- **Decision (Ashok, 2026-12-17):** KvittoMaker's receipt generator moves into BOLT HQ as **period statements**. Spec: `docs/plans/RECEIPTS-PLAN-v5.md` (v1–v4 and the discarded content sit beside it).
- **What a receipt is:** one member's **fully paid** charges for one term, club year or calendar year. Members issue their own; admins issue for anyone, keep a register, void and bulk-issue. Receipts only, no invoices.
- **Numbers and freezing:** numbers are `YYYYNNNN`, gap-free per Stockholm year. A receipt is frozen at issue: payer, club details, lines, total and layout version are snapshotted. Fixing a typo means a **reissue**, which gets a new number and marks the old receipt `replaced`.
- **No double-receipting:** a ledger entry is on at most one active receipt, enforced by the partial unique index `receipt_entry_one_active`.
- **Period attribution:** term and club-year statements group by what a charge was for (its term). Calendar-year statements group by the date the charge became fully paid.
- **Lines:** pass, drop-in and guest charges in a term share one description, `Terminsavgift för badmintonspel, {term}`, split by unit price. Opening balances and waived kronor never appear. Descriptions can be edited at issue; amounts can't.
- **PDF:** drawn in the browser with `pdf-lib` from the stored snapshot, because Puppeteer can't run on Workers. Fonts are open-licence because the repo is public. The PDF prints `Datum:` (not KvittoMaker's `Date:`) and `Avser: {period}`.
- **Only data is stored, never the PDF file.** Each download redraws identical bytes. A released layout version is frozen forever; changes ship as a new version (D22, plan §7.5).
- **Voided and replaced receipts can't be downloaded by anyone.** Members see a status row; admins see a read-only view.
- **Account deletion doesn't cover issued receipts (⚑1).** They keep payer name, address and personnummer. Legal basis: Bokföringslagen's 7-year retention of accounting records, the GDPR Art. 17(3)(b) legal-obligation exception. Privacy requests stay manual (`FLAG_PRIVACY` stays off, DECISIONS 2026-11-28). The backend export (`GET /me/export`) includes receipts, without admin actor columns or the idempotency key.
- **Contract changes in S12.0:**
  - migration `0013_receipts`: `receipt`, `receipt_entry`, `receipt_number_seq`, and six `receipt_*` recipient columns on `club_settings` seeded with KvittoMaker's values;
  - `src/domain/receipts/types.ts` and `CURRENT_LAYOUT_VERSION = 1`;
  - `notify({ push: false })`: inbox row only, with no policy chain and no `outbound_push`;
  - `FLAG_RECEIPTS = "off"` in production and preview until the treasurer check (H2) and real-device QA (H4) pass.
- **Deferred:** installing `pdf-lib`, `@pdf-lib/fontkit` and `fflate` moves to `chore/pdf-deps`, because the PayPal npm registry started returning 403 mid-build. Only S12.3 and S12.8 wait on it.

