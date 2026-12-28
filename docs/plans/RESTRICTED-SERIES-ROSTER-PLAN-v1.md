# Invite-Only Series & Captain Roster Management — Design Doc (v1)

Requirement and architecture doc for restricting competitive series and supporting captain-managed post-close walk-in guests and roster adjustments. Written from product interviews with Ashok (2026-12-27) and finalized through a 2-round, 4-persona adversarial council ([`RESTRICTED-SERIES-ROSTER-COUNCIL.md`](./RESTRICTED-SERIES-ROSTER-COUNCIL.md)). **Nothing here is implemented yet.**

Two club problems drive this design:

1. **Competitive / Invite-Only Series:** Recurring competitive badminton sessions currently allow any active member to buy a season pass, request a Tier 2 drop-in, or self-serve late-join open spots. The club wants those sessions limited to active pass holders plus a captain/admin-curated eligible list (**Invited Players**), while keeping casual members' event feeds uncluttered and still allowing captains to invite one-off trial players or trim an odd headcount cleanly.
2. **Post-Close Walk-In Guests & Roster Control:** Captains sometimes recruit fill-in guests after RSVPs close (or remember a walk-in while marking post-game attendance) to even out court numbers. Today `roster/add` accepts only members, locks at `endsAt`, always triggers late-cancel refill refunds, and `roster/remove` always reverses the charge and promotes from the waitlist.

---

## 0a. Cold-Start Handoff Guide (Implementing Agent Read First)

This document + [`RESTRICTED-SERIES-ROSTER-COUNCIL.md`](./RESTRICTED-SERIES-ROSTER-COUNCIL.md) form a complete, self-contained handoff packet. No code or migrations have been written yet.

### Required reading before starting PR 0
- House & UI rules: `docs/AGENTS.md`, `docs/PWA_UI_Rules.md`, `docs/DECISIONS.md`, `docs/STORIES.md`
- Area docs: `docs/areas/{events,rsvp,attendance,ledger,terms,receipts}.md`
- Full adversarial council log & cut rationale: `docs/plans/RESTRICTED-SERIES-ROSTER-COUNCIL.md`

### Standing repo invariants to preserve
- **Money:** append-only whole-krona `ledger_entry` (`member_id NOT NULL`), `Idempotency-Key` on every mutation, zero float arithmetic, Kvitto receipts untouched (`reason: "guest"` rolls into `Terminsavgift`).
- **Time & concurrency:** injected `Clock` (never `new Date()`), row locking order **`series` → `event`**, `scripts/ci/check-migrations.sh` green on migration `0016`.
- **Privacy:** GDPR erasure & export parity across `series_eligible_member`, `guest.host_member_id`, `notifications/notify.ts`, and `audit_log` / `idempotency_record`.
- **Execution hygiene:** implement strictly in the 5 vertical PRs in **§6 (`PR 0 → PR 4`)**, tests first. Check `git status` before starting — do **not** touch or revert unrelated pre-existing uncommitted files in the workspace.
- **Why decisions are what they are:** read **Appendix A** (full product interview rationale) before proposing any UX or policy tweak so intentional rules aren't accidentally "improved away", and use **Appendix B** for verified file/line anchors.

---

## 0b. Over-Engineering Reality Check ("Is Any of This a Stupid Idea?")

Before writing code, the council pushed hard to cut speculative scope and expose hidden complexity cliffs.

### What we KILLED during the council (~35% scope reduction)

| Cut | Why |
|---|---|
| **One-off `"series_eligible"` audience (`A9`)** | Pure scope creep. Adds a 4th `audience_kind` across 6+ files and collides with existing `"series"` (= pass holders only) when `"Specific Members"` checkboxes already work for a 30–80 member club. (A pure-UI `"Copy from series"` prefill can be added later with zero backend complexity if ever missed.) |
| **Dual-writing pass holders into `series_eligible_member` (`A3`)** | Creates stale-eligibility bugs when an unpaid pass is revoked via `revokePass`. Active pass holders qualify dynamically via `pass.status = 'active'`. |
| **Unused `guest.added_by` & `guest.cancelled_at_capacity` columns** | `guest.rsvp_id IS NULL` already distinguishes organizer walk-ins from self-serve guests, and `audit_log` already records `actorId` (avoiding extra GDPR export-strip fields). Keeping `#197` conservative for guests avoids unintended capacity-raise refunds. |
| **2-step removal-warning API (`A6`)** | Returning per-member `{ hasActivePass, upcomingActiveRsvpCount }` inline on `GET /series/:id` replaces a separate preview/confirm round-trip. |
| **Captain access to `/admin/terms/*` (`A4`)** | `/admin/terms` is strictly admin-only chrome with `paymentRef` and `/admin/money/*` links. Captains manage **Invited Players** in a BottomSheet from `OrganizerToolsHub` plus a conditional `"My Series"` entry in `MoreSheet` — zero admin-route leaks. |
| **Global rename of `Attendees` / `Attendance` / `Roster & Draw Link`** | Deferred to a separate copy PR to avoid unrelated test churn. Only `Discounted Rate Eligibility` → **`Returning Rate`** is renamed here because it sits directly beside **Invited Players**. |
| **3rd paid `"refund & open spot"` remove card** | Cut to keep `Remove` strictly 2 plain-English intent cards with zero checkboxes. Under `D11` (`B7 Option 1`), removing a sick player via **`Late Cancel · Open Spot`** still refunds them automatically if the waitlist organically fills their spot. |
| **Pre-close `add-guest` on `scheduled` events** | Avoids double-charge hazards between immediate post-close keys and `closeEvent` keys, and avoids tier-3 waitlist downgrades at close. Walk-in guests are strictly a post-close fill-in tool (`closed` / `completed`). |

### The one remaining complexity lever

Supporting **non-attending hosts** for walk-in guests (`hostMemberId` = any active member) **and** isolating organizer walk-in guests from self-serve `PUT /rsvp` overwrites (`B-2`) requires decoupling `guest` via `event_id NOT NULL` + `host_member_id NOT NULL` + nullable `rsvp_id` across ~17 worker query sites (isolated in mechanical PR 1).

- **Honest verdict: worth doing.** Even for *attending* hosts, sharing `guest.rsvp_id` allows a host's own `PUT /events/:id/rsvp` (which iterates active guests by index and cancels/renames extras) to silently overwrite or cancel a captain-added walk-in guest — and `reverseMemberEventCharges` without an explicit `guestId` scope would refund walk-in guest charges when removing the host. Replacing `INNER JOIN rsvp` chains with direct `guest.event_id` / `guest.host_member_id` actually makes the schema cleaner and closer to a studs-up model while preserving `ledger_entry.guest_id` FKs and Kvitto receipts.
- **Escape hatch (if you ever want zero `guest` migration):** Only if you drop non-attending hosts *and* handle walk-in guests as manual `ledger.charge` entries outside the RSVP table — losing draw-link, attendance, and host-notification integration.

---

## 1. Locked Product Decisions

- **D1 — Series access mode (`open` | `restricted`):** Admin-only toggle on `series`. UI labels: **`Invite-Only`** (mode) and **`Invited Players`** (list). Switching to `Invite-Only` during series creation defaults `maxGuestsDefault` to `0` (only if the admin has not manually edited the guests input).
- **D2 — Canonical eligibility split (View vs. RSVP vs. Pass):**
  - **`canViewEvent`** (reads: `/events`, `/events/:id`, `/events/by-slug/:slug`, `/events/:id/attendees`, `/events/:id/rsvp`, `/events/:id/rsvp/postclose`):
    `admin ∪ series_captain ∪ active pass ∪ series_eligible_member ∪ active rsvp on e.id ∪ active walk-in guest hosted by actor on e.id`.
  - **`canRsvpToEvent`** (mutations: `PUT /events/:id/rsvp`, `POST /events/:id/rsvp/decline`, `PUT /events/:id/rsvp/late`, `POST /events/:id/claim`):
    same union **minus walk-in-guest-only**. Prevents a non-eligible member who was billed for a walk-in guest from self-RSVPing into a restricted session.
  - **Self-serve passes** (`GET /passes/offers`, `POST /passes` when `!input.grant`):
    strictly `admin ∪ series_captain ∪ series_eligible_member ∪ existing active pass` (**never `rsvp`**). Prevents a one-off trial player from buying a full-season pass and consuming `pass_cap`.
  - **Admin pass offers & grants** (`GET /admin/passes/offers` with `includeRestricted: true`, `POST /admin/passes`): always allowed on restricted series.
- **D3 — Visibility & public share links:** Restricted series events are hidden from `/events` for non-eligible members and return `403 not_eligible` on direct access. Both `EventDetailPage` and `SharePage` distinguish `not_eligible` from non-member pending access and render a calm *"This event is invite-only — contact the captain"* message with a `Browse Open Events` button; `passesApi` shows an invite-only message instead of falling back to *"Only active members can buy passes."* Public `/e/:slug` and `/s/:slug` OpenGraph metadata remain public (they already exclude attendee and organizer names) so WhatsApp previews keep working.
- **D4 — Pool management & mid-term removal:** Admins and `series_captain`s manage `series_eligible_member` (no access-mode toggling for captains). Removing someone from the pool leaves existing upcoming RSVPs intact and warns inline (`upcomingActiveRsvpCount`, `hasActivePass`, plus *"No notification is sent — let them know directly if needed."*). Active pass holders remain eligible automatically until their pass ends or is revoked. `series_eligible_member` survives deactivate/reactivate via `PATCH /members/:id/status` (only active members qualify at read time).
- **D5 — One-off trial override:** Captains/admins can add any active club member to a single occurrence via `POST /events/:id/roster/add`, bypassing `not_eligible` (recorded in `audit_log.after` as `bypassedEligibility: true`). Having an active RSVP grants read and RSVP access to that specific occurrence only (badged **`One-Off Access`** in the UI). When `event.oneOffAccess === true` and the trial member cancels or declines their own RSVP, the UI redirects cleanly to `/events` with a toast (`"RSVP cancelled"` / `"Marked as not going"`) instead of refetching `/events/:id` and flashing the `403` invite-only error screen.
- **D6 — Term cloning:** `POST /terms/:id/clone` copies `series.access_mode` and **active** `series_eligible_member` rows under a `FOR SHARE` lock (using an explicit `oldSeriesId → newSeriesId` map). Note: captains are still not copied by clone, so a cloned restricted series is admin-managed until captains are reassigned. Update `TermsPage.tsx` clone helper text to reflect this.
- **D7 — Self-serve guests:** Unchanged, governed by `maxGuestsPerMember`.
- **D8 — Walk-in guests (post-close, host-billed):** Captains/admins can add a walk-in guest on `closed` / `completed` events via `POST /events/:id/roster/add-guest` (`{ hostMemberId, guestName, bumpCapacity? }`), bypassing `maxGuestsPerMember`.
  - `hostMemberId` may be **any active member** (attending or not).
  - Always inserted with `rsvp_id = NULL` (even when the host *is* attending), completely isolating it from self-serve `PUT /rsvp` edits, host cancellations, and `maxGuestsPerMember`.
  - Billing: charges `hostMemberId` `eventSeatFeeSek(e)` with `reason: "guest"` — `adhocFee` in `per_person` mode, or frozen `settled_share_sek` in `total` mode (never recalculates). Returns `409 event_not_settled` when `e.kind !== "member_oneoff" && e.adhocFeeMode === "total" && e.settledShareSek === null`. Zero ledger write for `member_oneoff` or free events.
  - Kvitto receipts: rolls into the host's `Terminsavgift för badmintonspel, {termLabel}` line as-is (per the 2026-12-26 decision).
  - Host notification: sent when `hostMemberId !== actor.id`, naming the guest and exact kr amount (`"Anders added your guest Ravi to Thursday Doubles (85 kr added to your balance). Not your guest? Contact Anders or an admin."`).
- **D9 — Edit windows:**
  - **Captains:** `roster/add` & `roster/add-guest` allowed until **`endsAt + 7 days`** (`ATTENDANCE_LOCK_MS`); `roster/remove` allowed until **`endsAt`**.
  - **Admins:** **both** `roster/add` / `add-guest` **and** `roster/remove` allowed anytime on non-cancelled events (symmetric so an admin can undo their own post-7-day mistake). Warn admins in the UI when `term.status === "closed"` because retroactive charges reopen receiptable items for that term.
  - Event detail DTO exposes explicit `viewer.canAddRoster`, `viewer.canRemoveRoster`, and `viewer.canSelfRsvp` — never inferred from `event.readOnly`.
- **D10 — Capacity & post-`endsAt` deadlock fix:** `add` and `add-guest` return `409 event_full` when `confirmedSpots >= capacity` unless explicit `bumpCapacity: true` is supplied on a `closed` / `completed` event (atomically sets `capacity = Math.max(e.capacity, confirmedSpots + 1)` **only when** `confirmedSpots >= e.capacity`, without calling `promote` or `afterSeatsFilled`, audited with `capacityBefore`, `capacityAfter`, and `bumpedCapacity: true`). Never blindly increments `e.capacity + 1` (prevents double-bumps on concurrent taps) and acts as a no-op when space is already free. `PATCH /events/:id/capacity` stays locked at `endsAt`.
- **D11 — Refill refunds (B7 Option 1):** Organizer adds (`roster/add` and `roster/add-guest`) do **not** call `afterSeatsFilled` — manually recruiting a fill-in never refunds a late-canceller. Organic waitlist promotions/claims and self-serve late RSVPs keep existing refill refunds. *(Accepted revenue tradeoff: if Member A late-cancels and the captain manually adds Member B into that spot, the club keeps both fees unless an admin manually waives/reverses.)* Also fix the pre-existing bug where `tier = 1` pass holders on series events sat in `refill.ts` `loadCandidates` and consumed paying drop-ins' refill slots.
- **D12 — Organizer remove modes on closed confirmed seats (phase-dependent: `cap_refund` | `open_spot` | `admin_undo`):**
  - On `scheduled` events or non-confirmed targets (`waitlisted`, `offered`, `requested`): single confirm, no `mode` required, cancels cleanly without touching capacity or charges.
  - On `closed` / `completed` confirmed targets, **`mode` is required** and gated by event phase (zero dead UI options, zero misleading copy):
    - **Before `startsAt` (`now < e.startsAt`) — 2 modes (`cap_refund` | `open_spot`):**
      - **`"cap_refund"`** (*Remove & cap headcount*): marks `cancelled`, reverses charge(s) using scoped `reverseMemberEventCharges` (`scope: "member_only"` plus each cascaded **self-serve** guest `g.rsvpId === row.id` with `scope: "guest"`; **never** touches independent walk-in guests `g.rsvpId IS NULL`), lowers `event.capacity = newConfirmedCount` (refuses with `409 capacity_cannot_be_zero` if `newConfirmedCount < 1`), clears pending `offered` RSVPs & walk-in guests back to `waitlisted` with withdrawal notifications, and skips promotion. Note: explicitly destroys any pre-existing empty spots (e.g. `10/12 → 9/9`).
      - **`"open_spot"`** (*Open spot to waitlist*): if the seat has a **live non-zero charge** and is **outside the 24h `materialChangeAt` free-cancel window**, marks `late_cancelled` (keeps charge, resets `refilled: false`, cascades `late_cancelled` **only** to self-serve guests `g.rsvpId === row.id`) and runs `runPromotionAndRefill`. Otherwise (0 kr pass/free/`member_oneoff`, or inside the 24h `materialChangeAt` free-cancel window), marks `cancelled` (reverses charge if inside free-cancel window; never pollutes the `late_cancelled` refill queue) and runs `runPromotionAndRefill`.
    - **During the event (`e.startsAt <= now < e.endsAt`) — same 2 modes (`cap_refund` | `open_spot`), zero promotion:**
      - `"cap_refund"` behaves identically to above.
      - `"open_spot"` **never** calls `runPromotionAndRefill` (no `"Tap to claim"` offers after play starts; keeps charge on paid seats outside free window, or cancels with no fee when 0 kr / free window).
    - **After `endsAt` (`now >= e.endsAt`, admin-only typo undo) — single mode `admin_undo`:**
      - Marks `cancelled`, reverses charge(s) via scoped `reverseMemberEventCharges` (`scope: "member_only"` plus cascaded self-serve guests `g.rsvpId === row.id` only; **never** touches independent walk-in guests `g.rsvpId IS NULL`), leaves `event.capacity` unchanged, zero waitlist promotion.
      - API rejects `"cap_refund"` and `"open_spot"` when `now >= e.endsAt`, and rejects `"admin_undo"` before `endsAt` or for non-admins.
- **D13 — Guest name visibility (B9):** Logged-in active members who pass `canViewEvent` see guest names (`Ravi` / `Guest of Ashok · 18:02`) on `GET /events/:id/attendees`. Independent walk-in guests are returned in a separate top-level `walkInGuests` array (never faked as member rows). Public `/e/:slug` OG previews remain anonymized; host GDPR erasure still scrubs guest names to `"Guest"`. Reverses the old private-names comment in `src/worker/rsvp/model.ts` (record in `docs/DECISIONS.md` when PR 3 merges).
- **D14 — Security, concurrency, `pass_cap` & GDPR invariants:**
  - Always check event existence, draft term (`isEventInDraftTerm`), and `canViewEvent` / `canManageEvent` **before** targeted `closeDueEvents`. Re-check `canRsvpToEvent` inside write transactions after `event FOR UPDATE`.
  - `reminders/service.ts` `loadOpenEvents` adds `nonDraftTerm` + `seriesId`, and `resolveEventAudience` resolves restricted series pools (`pass ∪ series_eligible_member ∪ series_captain ∪ active admin`) — zero leaks to non-eligible or draft-term members.
  - `issuePass` checks `seriesCaptain` in the DB inside the `series FOR UPDATE` transaction (not stale `actor.seriesIds`).
  - `organizerAddMember` and `putLateRsvp` peek `event.seriesId`, lock `series FOR SHARE` **before** `event FOR UPDATE` (verifying `e.seriesId === peekedSeriesId`), eliminating the `revokePass` race, and require `pass.purchasedAt <= e.rsvpCloseAt` for `tier = 1` on closed/completed events.
  - `org-add` ledger key derives from the HTTP `Idempotency-Key` (`postclose:${e.id}:org-add:${actor.id}:${httpKey}`), matching `src/worker/ledger/admin-routes.ts`; `org-add-guest` keys on `guest.id` (`postclose:${e.id}:org-add-guest:${guestId}`) — never `now.getTime()`.
  - `organizerAddMember` resets `refilled: false` on reactivation (matching `postclose.ts`).
  - `currentPassCap` (`src/worker/terms/routes.ts`) and `passCapFor` (`src/worker/terms/recurrence-routes.ts`) scope `MIN(event.capacity)` to `eq(event.status, "scheduled")` so a closed-night `cap_refund` never shrinks future pass caps.
  - `DELETE /series/:id` deletes `series_eligible_member` before deleting `series` (and blocks deletion when referenced by `event.audienceSeriesId`).
  - GDPR: `privacy/erasure.ts` deletes `series_eligible_member`, scrubs `guest` `WHERE host_member_id = targetId`, cancels future walk-in guests via `rsvp/cancel.ts`; `privacy/export.ts` includes `seriesEligibilities` and queries `guest` by `hostMemberId`; `notifications/notify.ts` drops notifications when `recipient.status === "erased"`; `POST /events/:id/roster/add-guest` HTTP response and `audit_log` entry omit `guestName` PII (so a captain's cached `idempotency_record` and `audit_log` never retain erased guest names).
  - Non-eligible removed trial-player notifications route to `/history?eventId=${e.id}` (confirmed SPA route in `src/app/routes/me/attendance/routes.tsx`) instead of `/events/${e.shareSlug}`.

---

## 2. Data Model — Migration `0016_restricted_series_and_walkin_guests.sql`

Expand-only migration (must pass `scripts/ci/check-migrations.sh`):

```sql
-- 1. Series access control
ALTER TABLE series
  ADD COLUMN access_mode text NOT NULL DEFAULT 'open'
  CHECK (access_mode IN ('open', 'restricted'));

CREATE TABLE series_eligible_member (
  series_id text NOT NULL REFERENCES series(id),
  member_id text NOT NULL REFERENCES member(id),
  PRIMARY KEY (series_id, member_id)
);

-- 2. Guard series events from drifting into one-off audience kinds
ALTER TABLE event
  ADD CONSTRAINT event_series_audience_check
  CHECK (series_id IS NULL OR audience_kind = 'all');

-- 3. Composite uniqueness on rsvp enables a trigger-free composite FK on guest
ALTER TABLE rsvp
  ADD CONSTRAINT rsvp_id_event_member_unique
  UNIQUE (id, event_id, member_id);

-- 4. Decouple guest from mandatory rsvp_id
ALTER TABLE guest
  ADD COLUMN event_id text,
  ADD COLUMN host_member_id text;

UPDATE guest g
SET event_id = r.event_id,
    host_member_id = r.member_id
FROM rsvp r
WHERE r.id = g.rsvp_id;

ALTER TABLE guest
  ALTER COLUMN event_id SET NOT NULL,
  ALTER COLUMN host_member_id SET NOT NULL,
  ALTER COLUMN rsvp_id DROP NOT NULL;

ALTER TABLE guest
  ADD CONSTRAINT guest_event_id_fk FOREIGN KEY (event_id) REFERENCES event(id),
  ADD CONSTRAINT guest_host_member_id_fk FOREIGN KEY (host_member_id) REFERENCES member(id),
  DROP CONSTRAINT guest_rsvp_id_rsvp_id_fk,
  ADD CONSTRAINT guest_rsvp_event_host_fk
    FOREIGN KEY (rsvp_id, event_id, host_member_id)
    REFERENCES rsvp(id, event_id, member_id);
    -- MATCH SIMPLE (Postgres default): skipped when rsvp_id IS NULL;
    -- enforces exact (event_id, host_member_id) match whenever rsvp_id IS NOT NULL.

CREATE INDEX guest_event_status_idx ON guest (event_id, status);
CREATE INDEX guest_host_member_idx ON guest (host_member_id);
```

- **Exact Drizzle constraint name:** Verified — `guest_rsvp_id_rsvp_id_fk` is the exact existing FK constraint name in `db/migrations/0000_initial.sql:310`.
- **Intentionally omitted columns:** No `guest.added_by` and no `guest.cancelled_at_capacity`.
- **Mirror in `db/schema/club.ts`:** Update `series`, add `seriesEligibleMember`, add `check` on `event`, add `unique` on `rsvp`, update `guest` (`eventId`, `hostMemberId`, nullable `rsvpId`, composite FK, indexes).

---

## 3. Complete `guest` Consumer Migration Checklist (PR 1)

Every verified call site assuming `guest.rsvp_id NOT NULL`:

| Area / File | Required Change |
|---|---|
| `src/domain/allocation/types.ts`, `allocate.ts`, `order.ts`, `waitlist.ts`, `promote.ts` | Change `GuestCandidate.hostId: string \| null`. When `hostId === null`, skip the `confirmedHostIds` check in `allocate`, `fillFromWaitlist`, `promote`, `claimOffer`, and `sortCandidates`. |
| `src/worker/rsvp/roster.ts` | `loadRoster`: load active guests by `eq(guest.eventId, e.id)` (not `inArray(guest.rsvpId, rsvpIds)`), set `hostId: g.rsvpId` (`null` for walk-ins). |
| `src/worker/rsvp/close.ts` | Load active guests by `eq(guest.eventId, e.id)`; look up host member via `g.hostMemberId` (not `rsvpById.get(g.rsvpId)`). Ensures walk-ins are never dropped from allocation, charging, `settledShareSek`, or notifications. |
| `src/worker/rsvp/model.ts` | `fillInstant`, `getEventAttendees` load event guests by `guest.eventId`. Keep `putRsvp`, `cancelLocked`, `declineRsvp` strictly scoped to `eq(guest.rsvpId, row.id)`. Update stale unique-index comment (~L204). |
| `src/worker/rsvp/organizer.ts` | `countConfirmedSpots` queries `eq(guest.eventId, e.id)` directly (no `innerJoin(rsvp)`). `organizerRemoveMember` verifies `guest.eventId === e.id && guest.hostMemberId === input.memberId` when `guestId` is given (`404 guest_not_found` otherwise), and cascades **only** `g.rsvpId === row.id` on member removal. |
| `src/worker/rsvp/refill.ts` | `loadCandidates` and `confirmedCount` query `eq(guest.eventId, e.id)` with `memberId: guest.hostMemberId`. Keep `c.kind === "guest" ? false : ...` conservative on `fromCapacityRaise`. Exclude `tier = 1` series member rows from `loadCandidates`. |
| `src/worker/rsvp/capacity.ts` | Count/offer/bump/promote guests by `eq(guest.eventId, e.id)` and notify `g.hostMemberId`. |
| `src/worker/rsvp/claim.ts` | `clearRemainingOffersIfFull` queries by `eq(guest.eventId, e.id)`. Self-serve `claimSpot` stays scoped to `g.rsvpId === row.id`. |
| `src/worker/rsvp/postclose.ts` | `GET /rsvp/postclose` counts `freeSpots` / `waitlistCount` using `eq(guest.eventId, e.id)`. `runPromotionAndRefill` notifies `g.hostMemberId` and handles `g.rsvpId === null`. `putLateRsvp` and `lateCancelRsvp` stay scoped to `g.rsvpId === row.id`. `freeWindow` host cancel uses scoped `reverseMemberEventCharges`. |
| `src/worker/rsvp/eventchange.ts` | `cancelEvent` (~L144) cancels guests by `eq(guest.eventId, e.id)` (not `inArray(guest.rsvpId, rsvpIds)`). Add explicit `scope: "member_only" \| "guest" \| "all"` to `reverseMemberEventCharges` (`"member_only"` enforces `isNull(ledgerEntry.guestId)`). |
| `src/worker/rsvp/cancel.ts` | Update `realRsvpCancel` / `cancelMemberRsvps` to also cancel future `rsvpId IS NULL` walk-in guests (`event.startsAt > input.at`), using `input.at` consistently instead of `clock.now()`. |
| `src/worker/passes/model.ts` | Keep `countActiveGuests` scoped to `eq(guest.rsvpId, rsvpId)` (counts host-tied guests for `rsvp_changed`). |
| `src/worker/events/roster-link.ts` | Query confirmed guests by `eq(guest.eventId, row.id)` (no `innerJoin(rsvp)`). |
| `src/worker/attendance/model.ts` | `loadAttendanceView` and `putAttendance` query guests by `eq(guest.eventId, e.id)` and join host name via `guest.hostMemberId`. |
| `src/worker/attendance/me.ts` | Query member's guests by `eq(guest.hostMemberId, memberId)` and group by `guest.eventId` so non-attending hosts see their walk-in guests in `/history`. |
| `src/worker/attendance/alert-tick.ts` | Replace `INNER JOIN rsvp` with direct `guest.eventId = event.id`. |
| `src/worker/privacy/erasure.ts` | Scrub `guest.name = "Guest"` `WHERE host_member_id = targetId`. Delete `series_eligible_member`. |
| `src/worker/privacy/export.ts` | Export guests `WHERE host_member_id = memberId` (no `innerJoin(rsvp)`). Include `seriesEligibilities`. |

---

## 4. Backend API & Domain Contracts

### Terms & Series (`src/worker/terms/`)
| Route | Guard | Changes |
|---|---|---|
| `POST /series` | admin | Accepts optional `accessMode` (`"open" \| "restricted"`, default `"open"`) and optional `eligibleMemberIds` (active members only). |
| `PATCH /series/:id` | admin / captain | Adds admin-only `accessMode` (never in `CAPTAIN_EDITABLE_FIELDS`). |
| `GET /series/:id` | admin / captain | Includes `accessMode` and `eligibleMembers: [{ id, displayName, hasActivePass, upcomingActiveRsvpCount }]`. Keeps `paymentRef` hidden from captains. |
| `PUT /series/:id/eligible-members` | admin or captain of series | `{ memberIds }` replaces `series_eligible_member`. Locks `series FOR UPDATE`, validates active members only, audits `series.eligible_members_update`, returns `{ eligibleMembers, warnings }` (`hasActivePass` / `upcomingActiveRsvpCount` for removed members). |
| `DELETE /series/:id` | admin | Deletes `series_eligible_member` before deleting `series`; blocks with `409` if referenced by `event.audience_series_id`. |
| `POST /terms/:id/clone` | admin + key | Copies `accessMode` + active `series_eligible_member` rows under `sourceSeries ORDER BY id ASC FOR SHARE` using explicit `oldId → newId` map. |
| `currentPassCap` / `passCapFor` | internal | Scoped to `eq(event.status, "scheduled")` only. |

### Events, Audience & Reminders (`src/worker/events/`, `src/worker/reminders/`, `src/worker/notifications/`)
- `EventAudienceTarget` gains `seriesId: string | null`.
- `src/worker/events/audience.ts` exposes single-source-of-truth helpers:
  - `canViewEvent(db, actor, e)` (includes active walk-in guest host)
  - `canRsvpToEvent(db, actor, e)` (excludes walk-in-guest-only)
  - `resolveEventAudience(db, e)` (handles `series.access_mode === 'restricted'`)
  - `filterAccessibleEvents(db, actor, events)` (uses `canViewEvent` rules).
  - *Note on `listEvents` limit:* If keeping `LIMIT 120 / 50`, ensure restricted-series filtering uses the same single-source-of-truth Drizzle predicate (or defer SQL pushdown until the club nears 120 upcoming events — verify parity with a test).
- `GET /events/by-slug/:slug`, `GET /events/:id`: check existence, draft term, and `canViewEvent` **before** targeted `closeDueEvents`. Response adds `viewer: { canManage, canSeeAttendees, canAddRoster, canRemoveRoster, canSelfRsvp }`, `event.accessMode` (`"open" | "restricted"`), and `event.oneOffAccess` (`boolean` when viewer is eligible only via active RSVP).
- `GET /series/by-slug/:slug/next`: return `404` for unknown or draft-term series *before* returning `403 not_eligible` for restricted series.
- `GET /events/oneoff/options`: filter `series` to open series ∪ restricted series the caller can view.
- `src/worker/reminders/service.ts`: `loadOpenEvents` adds `nonDraftTerm` + `event.seriesId`; `planEvents` calls updated `resolveEventAudience`.
- `src/worker/notifications/notify.ts`: drop notification (no insert, no push) when `recipient.status === "erased"`.

### Passes (`src/worker/passes/`)
- `listOffersAndPasses(db, memberId, clock, { includeRestricted?: boolean })`:
  - `GET /passes/offers` omits restricted series unless actor is `admin ∪ series_captain ∪ series_eligible_member ∪ active pass`.
  - `GET /admin/passes/offers` passes `{ includeRestricted: true }`.
- `POST /passes` (`!input.grant`): inside `series FOR UPDATE` tx, checks `series.accessMode === "restricted"` against DB `series_eligible_member ∪ series_captain ∪ admin` (never `rsvp`, never stale `actor.seriesIds`). Returns `403 not_eligible`. Mount with `cacheClientErrors: false` on `idempotent`.
- `POST /admin/passes`: always allowed on restricted series; does **not** dual-write `series_eligible_member`.

### Roster, Attendees & Remove (`src/worker/rsvp/`)
- `GET /events/:id/attendees`:
  - Runs `canViewEvent` **before** `closeDueEvents`.
  - Includes `name` on self-serve guests inside `attendees[].guests[]` (`id` still organizer-only).
  - Adds top-level `walkInGuests: [{ id?, name, hostMemberId, hostDisplayName, status, requestedAt }]` for `guest.rsvpId IS NULL` (`id` organizer-only).
- `POST /events/:id/roster/add` (`Idempotency-Key`, `canManageEvent`):
  - Body `{ memberId, bumpCapacity?: boolean }`.
  - Window: captains until `endsAt + 7 days`; admins anytime. Rejects `cancelled` & draft terms.
  - Lock order: peek `event.seriesId` → if non-null lock `series FOR SHARE` → lock `event FOR UPDATE` → verify `e.seriesId === peekedSeriesId`.
  - Bypasses `not_eligible` (logs `bypassedEligibility: true` in audit).
  - Capacity: if `confirmedSpots >= e.capacity`, requires `bumpCapacity: true` on `closed` / `completed` (`capacity = Math.max(e.capacity, confirmedSpots + 1)`, no promote/refill). Otherwise `409 event_full`.
  - Rejects `409 event_not_settled` if `e.kind !== "member_oneoff" && e.adhocFeeMode === "total" && e.settledShareSek === null`.
  - Closed/completed `isPrepaid` checks `pass.purchasedAt <= e.rsvpCloseAt`.
  - Resets `refilled: false` on reactivation. Charges via `postclose:${e.id}:org-add:${actor.id}:${httpKey}`. Does **not** call `afterSeatsFilled`.
- `POST /events/:id/roster/add-guest` (`Idempotency-Key`, `canManageEvent`):
  - Body `{ hostMemberId, guestName, bumpCapacity?: boolean }`.
  - Requires `status ∈ { "closed", "completed" }` (`409 rsvp_not_closed` while `scheduled`).
  - Window: captains until `endsAt + 7 days`; admins anytime. Rejects `cancelled` & draft terms.
  - Validates `hostMember.status === "active"` (`404` / `409 member_inactive`), `guestName` trimmed 1–60 chars (no control chars).
  - Same `bumpCapacity` and `event_not_settled` guards as `roster/add`.
  - Inserts `guest` with `id: gst_walkin_${crypto.randomUUID()}`, `rsvpId: null`, `eventId: e.id`, `hostMemberId`, `status: "confirmed"`, `tier: 3`, `requestedAt: now`.
  - Charges `hostMemberId` `eventSeatFeeSek(e)` with `reason: "guest"`, `guestId: g.id`, key `postclose:${e.id}:org-add-guest:${g.id}`. Does **not** call `afterSeatsFilled`.
  - Audit `event.roster_add_guest` stores `{ guestId, hostMemberId, bumpedCapacity, capacityBefore, capacityAfter }` (**no `guestName` PII**).
  - Response returns `{ guest: { id, hostMemberId, status, tier } }` (**no `guestName` PII** so captain's `idempotency_record` stays clean after host erasure).
  - Notifies `hostMemberId` (if `!== actor.id`) with guest name and exact kr amount.
- `POST /events/:id/roster/remove` (`Idempotency-Key`, `canManageEvent`):
  - Body `{ memberId?, guestId?, mode?: "cap_refund" | "open_spot" | "admin_undo" }` (at least one of `memberId`/`guestId`; for walk-in guest, `guestId` alone suffices or `hostMemberId` must match `guest.hostMemberId`).
  - Window: captains until `endsAt`; admins anytime on non-cancelled events. Rejects `cancelled` & draft terms.
  - `mode` required on `closed` / `completed` confirmed targets (`400 invalid_body` if missing); ignored on `scheduled` or non-confirmed targets. Reject `"cap_refund"` and `"open_spot"` when `now >= e.endsAt`; reject `"admin_undo"` before `endsAt` or for non-admins.
  - **`"cap_refund"`** (`now < e.endsAt`): enforces `newConfirmedCount >= 1` (`409 capacity_cannot_be_zero`); cancels target (and self-serve guests `rsvpId === row.id` only); reverses charges via `reverseMemberEventCharges` (`scope: "member_only"` + per-self-serve-guest `scope: "guest"`); sets `capacity = newConfirmedCount`; resets any `offered` RSVPs & walk-in guests back to `waitlisted` with withdrawal notifications; skips promotion.
  - **`"open_spot"`** (`now < e.endsAt`): if live non-zero charge **and** outside `materialChangeAt` free window → `late_cancelled` (self-serve guests only, resets `refilled: false`, keeps charge); otherwise (0 kr pass/free/`member_oneoff`, or inside free window) → `cancelled` (reverses charge if free window). Calls `runPromotionAndRefill` **only when `e.startsAt > now`**.
  - **`"admin_undo"`** (`now >= e.endsAt`, admin only): marks `cancelled`, reverses charges via `reverseMemberEventCharges` (`scope: "member_only"` + per-self-serve-guest `scope: "guest"`; never independent walk-ins), leaves `event.capacity` unchanged, zero waitlist promotion.
  - Notifications to removed non-eligible trial players link to `/history?eventId=${e.id}` instead of `/events/${e.shareSlug}`.
- `PUT /events/:id/rsvp` & `POST /passes`: pass `{ cacheClientErrors: false }` to `idempotent(...)` so retrying after being added to `series_eligible_member` succeeds cleanly.

---

## 5. UX & Mobile UI Specification (`docs/PWA_UI_Rules.md`)

1. **`SeriesForm.tsx` & `SeriesPage.tsx` (Admin):**
   - Place segmented **`Open | Invite-Only`** control near the top of `SeriesForm`; switching to `Invite-Only` on create defaults `maxGuestsDefault` to `0` (only if untouched).
   - Show `Access` row + pill on `SeriesPage`.
   - Rename `Discounted Rate Eligibility` → **`Returning Rate`**.
   - Add **`Invited Players`** `MemberPickerCard` showing inline `Pass Holder · Keeps Access`, `N upcoming RSVPs — kept`, and `"No notification is sent — let them know directly if needed."`
2. **Captain `Invited Players` UI (zero `/admin/*` leaks):**
   - Add **`Invited Players`** row in `OrganizerToolsHub` (when event belongs to a restricted series) opening a BottomSheet calling `GET /members`, `GET /series/:id`, and `PUT /series/:id/eligible-members`.
   - Add a conditional **`My Series`** row in `MoreSheet.tsx` (visible only when a non-admin member captains ≥ 1 series) reusing the same `InvitedPlayersSheet` so captains can curate squads pre-season during `open_for_passes` before events are generated.
3. **`TermsPage.tsx`:** Update clone confirmation copy to note that `Invite-Only` mode and active `Invited Players` are copied (captains are still reassigned manually).
4. **`EventDetailPage.tsx`, `SharePage.tsx`, `PassesPage.tsx`, `passesApi.ts`:**
   - Distinguish `403 not_eligible` with calm copy (*"This event is invite-only — contact the captain"*) and a tonal **`Browse Open Events`** button.
   - Add `not_eligible` message to `passesApi.ts`: *"This pass is invite-only. Contact the series captain for access."*
   - Show `Invite-Only` chip on `EventDetailPage` and `PassesPage`; show **`One-Off Access`** on `EventDetailPage` for trial players.
   - When `event.oneOffAccess === true` and the trial player cancels or declines their own RSVP, redirect cleanly to `/events` with a toast (`"RSVP cancelled"` / `"Marked as not going"`) instead of refetching `/events/:id` into a `403` screen.
   - When `viewer.canSelfRsvp === false` (non-eligible walk-in host), hide `RsvpPanel` / `PostCloseRsvpPanel` controls and show a calm summary (*"You're hosting Ravi (85 kr)."*).
5. **`AddPlayerSheet` (upgraded `AddMemberSheet.tsx`):**
   - Segmented `Member | Guest` tabs; Guest tab disabled while `scheduled` with exact Stockholm close time (*"Walk-in guests open at 17:00 (after RSVPs close)."*, mentioning self-serve guests if `maxGuestsPerMember > 0`).
   - **Select-then-confirm (zero 1-tap instant charges):** sticky `BottomSheet` footer displays a concise summary line above a single-line 375px-safe button:
     - Summary: `Marcus · 85 kr` or `Ravi · Guest of Ashok · 85 kr` *(+ `Event is full (8 / 8)` if bumping)*
     - Button: **`Add Member`** / **`Add Guest`** / **`Raise to 9 & Add`**
   - **Member tab:** groups non-eligible members under `Not On Invited List (One-Off Trial)` with subtle `Trial` tag → calm amber confirm dialog (**`Add as One-Off Trial?`** / **`Add for Trial`**).
   - **Guest tab:** sorts confirmed attendees first + **`Me (Name)`** quick chip; **`First name`** input required (min 1 trimmed char, helper *"Shown to players and on host's bill"*).
   - Single compact warning line when `late_cancelled` exists and/or `now >= endsAt`: e.g. *"Manual adds don't refund late cancels · Only admins can remove after end."*
6. **`OrganizerToolsHub` + `AttendancePanel` (no stacked `BottomSheet`s):**
   - `OrganizerToolsHub` swaps one `BottomSheet` between `"attendance"` and `"add_player"` via `onAddWalkIn` callback (returns to `"attendance"` on close/add).
   - `AttendancePanel` renders a tonal **`+ Add Walk-In`** button in both populated and empty states, and listens to `RSVP_UPDATED_EVENT` to merge newly added players into `draft` as `"attended"` without wiping unsaved `no_show` toggles.
   - Clarify `hub.tsx` subtitles: `Attendance` → `"Check-in & no-shows"`, `Roster & Draw Link` → `"Copy player list or open court draw"`.
7. **`AttendeesPanel` (`B9` + `B10`):**
   - Gate `+ Add` on `viewer.canAddRoster` and `×` remove buttons on `viewer.canRemoveRoster` (hide locked `×` buttons after `endsAt`).
   - Fix falsy-zero bug (`data.capacity || event.capacity` → `data.capacity >= 0 ? data.capacity : event.capacity`).
   - Merge `walkInGuests` into confirmed/waiting lists sorted by `requestedAt`, counted in `confirmedSpots`, `SpotsBar`, rank, and search.
   - Render guest rows on **2 lines** (clean on 375px): Line 1 = **`Ravi`** (no orphan middot), Line 2 = **`Guest of Ashok · 18:02`**.
   - Closed confirmed removal adapts by event phase (zero checkboxes, explicit buttons, naming **host as payer** for guests, adapting for 0 kr / pass / `member_oneoff` / host-with-guests / split-cost shortfall / empty waitlist / past cutoff):
     - **Before `startsAt` — 2 plain-English intent cards:**
       - Card 1 (`cap_refund`): **`Cancel Spot (No Charge)`** (or `Remove & Shrink Event` when 0 kr) — *"Refunds 85 kr to Anders and lowers capacity 8 → 7. Waitlist is not notified."* → Button **`Refund & Cap at 7`** (disabled with Cancel Event hint if `newConfirmedCount < 1`).
       - Card 2 (`open_spot`): **`Late Cancel · Open Spot`** (or `Remove & Open Spot` when 0 kr / pass / `member_oneoff` / free window) — *"Keeps Anders's 85 kr charge (refunded only if the waitlist fills it). Offers the spot to 2 waiting players."* → Button **`Mark Late Cancel`** (or **`Remove & Open Spot`**).
     - **During the event (`startsAt` → `endsAt`) — same 2 cards, no waitlist-opening copy:** Card 2 reads *"Keeps Anders's 85 kr charge."* (or *"No drop-in fee."*) with no mention of opening the spot to the waitlist.
     - **After `endsAt` (admin-only typo undo) — 1 plain confirm (`admin_undo`):** **`Remove & Refund (Undo)`** — reverses charge(s) (never independent walk-ins), leaves capacity unchanged, zero waitlist talk.

---

## 6. 5-PR Vertical Slice Decomposition & Verification

| PR | Scope | Key Verification |
|---|---|---|
| **PR 0** | Standalone correctness bugfixes (zero migration): exclude `tier = 1` series rows in `refill.ts`; reset `refilled: false` + HTTP-derived `org-add` key in `organizer.ts`; scope `currentPassCap` / `passCapFor` to `status = "scheduled"`; `notify.ts` skip erased recipients. | Existing suites + unit/DB regressions for refill slot fairness, same-ms remove+re-add, and `pass_cap` isolation. |
| **PR 1** | Expand-only migration `0016` + mechanical `guest` decoupling across the 17 checklist files + `src/domain/allocation/` (`hostId: string \| null`) + `reverseMemberEventCharges` explicit scope + `eventchange.ts` `cancelEvent` fix. | `scripts/ci/check-migrations.sh`; all existing DB/domain/privacy tests pass unchanged (including `privacy.db.test.ts` erasure/export of walk-in guests and `allocation.properties.test.ts`). |
| **PR 2** | **Part A (Invite-Only Series end-to-end):** `audience.ts` (`canViewEvent` / `canRsvpToEvent` / `resolveEventAudience`), `reminders/service.ts` (`nonDraftTerm` + `seriesId`), `passes/*` (`includeRestricted`, `seriesCaptain` DB check, `cacheClientErrors: false`), `terms/routes.ts` (eligible CRUD, clone, delete, `upcomingActiveRsvpCount`), `SharePage.tsx`, `passesApi.ts`, `SeriesForm.tsx`, `SeriesPage.tsx`, captain `Invited Players` sheet + `MoreSheet` `"My Series"`. | DB authz matrix (restricted series, draft term, reminders leak test, trial pass escalation blocked, clone copies active only, `DELETE /series` clean); UI tests for `SharePage`, `SeriesForm`, `InvitedPlayersSheet`. |
| **PR 3** | **Part B Backend:** `roster/add-guest`, `bumpCapacity` race guard, split `endsAt` / `endsAt + 7d` windows, drop `afterSeatsFilled` on organizer adds (update `organizer.db.test.ts`), drop `not_eligible` check in `roster/add` (A5), remove `mode: "cap_refund" \| "open_spot" \| "admin_undo"` (phase-gated), `capacity_cannot_be_zero`, `offered` cleanup, `series FOR SHARE` lock in `organizerAddMember` & `putLateRsvp`, `walkInGuests` + guest `name` on `GET /events/:id/attendees`. | DB tests: non-attending host guest add/charge/remove/cancel-event/`/history`/attendance/roster-link/erasure; concurrent `bumpCapacity` only bumps +1; `revokePass` vs `organizerAddMember`/`putLateRsvp` race; `total`-mode `settledShareSek` & `event_not_settled`; `cap_refund` leaves walk-in guests untouched; during-event `open_spot` sends zero `"Spot available"` offers; post-`endsAt` rejects `cap_refund`/`open_spot` and allows `admin_undo` for admins only (never captains); `add-guest` omits `guestName` from response & audit. |
| **PR 4** | **Part B Frontend + E2E + docs:** `AddPlayerSheet`, `OrganizerToolsHub` single-sheet swap with `AttendancePanel`, `AttendeesPanel` (`canAddRoster` / `canRemoveRoster`, 2-line guest rows, `walkInGuests`, phase-gated remove sheet, falsy-zero fix), `event.oneOffAccess` trial self-cancel redirect to `/events`, update `docs/areas/{events,rsvp,attendance,terms}.md` & `docs/DECISIONS.md` (B7 Option 1, B9 guest names). | Testing Library tests for every copy state, trial self-cancel redirect, & sheet swap; Playwright mobile `375px` E2E for 18:02 court walk-in flow, B10 remove cards / `admin_undo`, invite-only Share/Pass UX, and axe WCAG 2A/2AA check. |

---

## 7. Explicitly Out of Scope (v1)

- One-off audience kind referencing a series' `series_eligible_member` list (`A9`).
- Direct-pay non-member guest accounts (every guest is billed to an active host member).
- Free / comped walk-in guests on paid club events.
- 3rd paid `"refund & open spot"` intent card on captain remove.
- Global rename of `Attendees` / `Attendance` / `Roster & Draw Link`.
- `guest.added_by` and `guest.cancelled_at_capacity` columns (and capacity-raise refunds for guests).
- Re-splitting `settled_share_sek` after close on `total`-mode events (E13 finality stands).

---

## Appendix A — Full Product Interview & Decision Rationale (2026-12-27)

Recorded so a new implementing agent understands *why* each requirement exists and never accidentally "improves away" an intentional club rule.

| Topic | Question | Ashok's Decision | Rationale / Why |
|---|---|---|---|
| **A1** | Where should the eligible player list live? | Active pass holders are always eligible + a pre-selected member list attached to the series (`series_eligible_member`). Captains/admins can remove anyone to even out odd counts (no charge), add any club member to make up numbers, or add host-billed guests. | Competitive sessions must prevent open drop-ins from automatically taking empty spots from players who can contribute and improve the level. **Core money invariant:** *everyone playing must have paid the club* — pass, adhoc fee, or host-paid guest fee. Anything a captain can do, an admin can do. |
| **A2** | Visibility in `/events` & public share links (`/e/:slug`, `/s/:slug`) | **Hidden** from `/events` for non-eligible members; **keep** public OG metadata on `/e/:slug` and `/s/:slug`. | Showing a locked competitive card every week in casual members' feeds creates recurring passive exclusion and clutter. Public OG previews already exclude attendee/organizer names and keep WhatsApp link previews working when captains share `/e/:slug` in the competitive group chat. |
| **A3** | Season passes on restricted series | Gate self-serve `/passes/offers` & `POST /passes` by eligibility; keep admin pass grants open. | For the immediately upcoming event/term, admins are granting passes directly — gating self-serve now closes the loophole without blocking admin grants, and makes future self-serve passes work out of the box. |
| **A4** | Who manages `series_eligible_member`? | Admins + Series Captains (`series_captain`). | Captains know who belongs in their competitive squad without creating an admin bottleneck. |
| **A5** | One-off trial override via `roster/add`? | Yes — and adding them grants access to **that specific event**. | Lets captains test a borderline player in one session before adding them to the series pool. Self-cancelling that trial RSVP redirects to `/events` with a toast. |
| **A6** | Mid-term removal from eligible pool | Existing upcoming RSVPs stay as-is (warn if they exist); active pass holders remain eligible until pass ends/revoked. | Avoids surprise cancellations/refunds mid-week; respects paid passes. |
| **A7** | Term cloning (`POST /terms/:id/clone`) | Copy `access_mode` and active `series_eligible_member` rows. | Saves re-building the competitive squad every season. |
| **A8** | Self-serve guests | Unchanged (`maxGuestsPerMember`, typically `0` on competitive series). | Reuses existing knob; prevents random non-squad self-serve guests. |
| **B1** | How do post-close fill-in guests pay? | **Billed to Host** (no direct-pay non-member accounts, no free/comped fill-ins). | Matches the invariant that every seat is paid by a club member through the ledger. |
| **B2** | Who can be the host for a billed guest? | **Any active club member** (even non-attending). | Captains sometimes arrange a guest under a member who isn't playing that night. |
| **B3** | Friskvårdsbidrag / Kvitto receipts | Kept as-is (`reason: "guest"` rolls into host's `Terminsavgift` line). | Matches the 2026-12-26 receipts decision; no receipt changes needed. |
| **B4** | How late can captains add / remove? | **Add:** up to `endsAt + 7 days`. **Remove:** locked at `endsAt` for captains; admins keep `admin_undo` anytime for typo cleanup. | Post-game walk-ins need to be fixable during the 7-day attendance window, while post-game no-shows belong in Attendance (keeping their charge), not removed and refunded. |
| **B5** | Roster vs. Attendance UI placement | RSVP Attendees list is the single source of truth for seats & billing; Attendance gets a shortcut opening the exact same sheet (swapped inside `OrganizerToolsHub`). | Ashok rightly insisted there must be one source of truth for who played and what they owe. Swapping a single `BottomSheet` avoids nested modals while keeping Attendance strictly roll-call (`no_show` never mutates the ledger). |
| **B6** | Capacity when adding a guest to a full event | Block until capacity is raised (resolved post-`endsAt` via explicit inline `Raise to N+1 & Add` / `bumpCapacity: true`). | Keeps capacity honest and prevents silent overbooking while removing the post-`endsAt` deadlock. |
| **B7** | Refill refunds when captain manually fills a late-cancelled seat | **Option 1:** Captain-added members & guests do **NOT** refund late-cancellers; organic waitlist refills **still** refund. | Ashok's exact reasoning: refunding on a manual fill *"sends the signal that it's okay to late cancel as long as they can force the captain to fill that seat with a random person."* Pass holders pay no drop-in fee either way. |
| **B8** | Split-cost (`total` mode) post-close guest fee | Charge frozen `settled_share_sek`; **never** recalculate. | Preserves E13 split finality. |
| **B9** | Guest name visibility | Show guest names (`Ravi` / `Guest of Ashok · 18:02`) to logged-in eligible attendees; keep off public OG; scrub on host erasure. | Everyone playing doubles together sees names in the draw anyway; hiding them behind `"Guest of X"` adds friction in a small club. |
| **B10** | Captain `Remove` UX (refund vs late-cancel vs cap) | **2 plain-English intent cards** (zero checkboxes!) before `endsAt`; **1 plain `Remove & Refund (Undo)` confirm** for admins after `endsAt`. | Ashok explicitly wanted *"clarity without confusion"* — checkbox matrices forcing captains to reason about DB flags are bad UX. |

### The 3 standing tradeoffs explicitly acknowledged by Ashok / Council
1. **Non-attending guest hosts (`PR 1`):** Decoupling `guest` (`event_id`, `host_member_id`, nullable `rsvp_id`) touches 17 query sites mechanically, *but* it also fixes live bugs (`B-2` self-serve `PUT /rsvp` overwriting organizer guests, `B-8` over-reversing walk-in guest charges on host removal).
2. **`B7` double-collection on manual fills:** When Player A late-cancels (keeps fee) and the captain *manually* recruits Player B, both fees stand unless an admin manually reverses A. Mitigated in UI with an inline note inside `AddPlayerSheet`.
3. **`B9` guest first names visible to eligible attendees:** Reverses the older private-names comment in `src/worker/rsvp/model.ts`. Kept off public OG, scrubbed to `"Guest"` on host erasure, prompted as `"First name"`.

---

## Appendix B — Verified Codebase Reference Map

Exact file and line anchors verified during the 2-round council and final self-audit:

| Subsystem | Verified Files & Key Anchors |
|---|---|
| **Schema & Migrations** | `db/migrations/0000_initial.sql:107-116, 310` (`guest` DDL & `guest_rsvp_id_rsvp_id_fk`), `db/schema/club.ts:63-112, 125-167, 198-233`, `db/schema/money.ts:31-55` (`ledger_entry`) |
| **Allocation Domain** | `src/domain/allocation/{types,allocate,order,waitlist,promote}.ts` (`GuestCandidate.hostId`, `promote` cutoff) |
| **Events, Audience & Share** | `src/worker/events/audience.ts:7-133`, `src/worker/events/routes.ts:26-76, 101-159`, `src/worker/events/oneoff-routes.ts:31-77`, `src/worker/events/rules.ts:6-31`, `src/worker/events/roster-link.ts:44-53` |
| **Reminders & Notifications** | `src/worker/reminders/service.ts:105-162` (`loadOpenEvents`, `planEvents` leak), `src/worker/notifications/notify.ts:46-51` (missing `erased` check) |
| **Passes** | `src/worker/passes/model.ts:99-101, 151-162, 268-445, 635-698`, `src/worker/passes/prepaid.ts:12-33`, `src/worker/passes/routes.ts:127-154` |
| **Terms & Series** | `src/worker/terms/routes.ts:60-112, 298-360, 558-679`, `src/worker/terms/recurrence-routes.ts:72-86`, `src/worker/terms/validate.ts:156-171, 244-250` |
| **RSVP & Roster** | `src/worker/rsvp/organizer.ts:105-432`, `src/worker/rsvp/eventchange.ts:38-78, 144-147`, `src/worker/rsvp/refill.ts:44-255`, `src/worker/rsvp/postclose.ts:147-564`, `src/worker/rsvp/capacity.ts:199-241, 318-331`, `src/worker/rsvp/claim.ts:49-113`, `src/worker/rsvp/close.ts:100-157, 291-327`, `src/worker/rsvp/roster.ts:15-67`, `src/worker/rsvp/model.ts:17-20, 204, 279-303, 511-539`, `src/worker/rsvp/cancel.ts:16-27` |
| **Attendance** | `src/worker/attendance/model.ts:13-18, 85-98, 170-174`, `src/worker/attendance/me.ts:118-182, 222`, `src/worker/attendance/alert-tick.ts:11-27` |
| **Privacy & Core** | `src/worker/privacy/erasure.ts:151-165, 227-244, 293-301`, `src/worker/privacy/export.ts:37-39, 77-102, 137-152`, `src/worker/core/idempotency.ts:34, 136-139` (`cacheClientErrors: false`), `src/worker/members/routes.ts:257-314` |
| **Frontend** | `src/app/routes/admin/terms/SeriesForm.tsx:58, 225-327`, `SeriesPage.tsx:86-123, 302-355`, `TermsPage.tsx:392-394`; `src/app/routes/events/EventDetailPage.tsx:102-184`; `src/app/routes/share/SharePage.tsx:85`; `src/app/routes/money/passes/PassesPage.tsx:85-101`, `passesApi.ts:63-77`; `src/app/routes/me/attendance/routes.tsx:7` (`/history`); `src/app/shell/MoreSheet.tsx:28-39`; `src/app/components/organizer/AddMemberSheet.tsx:222-239`, `hub.tsx:137-240`, `attendance.tsx:49-208`; `src/app/components/rsvp/AttendeesPanel.tsx:112-135, 221-225, 367, 585-730`, `postclose.tsx:59-62`, `api.ts:4, 54`; `src/app/components/ui/BottomSheet.tsx:58-62` |
