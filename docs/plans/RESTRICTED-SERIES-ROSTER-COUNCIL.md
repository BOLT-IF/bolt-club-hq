# Council Review Log — Invite-Only Series & Captain Roster Management

Date: 2026-12-27. **2-round, 4-persona adversarial review** of the Draft Design Spec for restricted competitive series and captain-managed post-close walk-in guests / roster controls. Finalized spec lives in [`RESTRICTED-SERIES-ROSTER-PLAN-v1.md`](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md).

## Council Composition

All four reviewers inspected the live codebase independently (fresh context per round):

- **Rip-to-the-Studs Minimalist (`studs-demolitionist`):** Anti-bloat skeptic arguing for deleting speculative requirements or rebuilding broken subsystems cleanly from studs.
- **UX & Club Social-Dynamics Critic (`ux-club-designer`):** Audits mobile ergonomics at `375px`, 18:02 court-side tap count, copy clarity, terminology collisions, and small-club social psychology against `docs/PWA_UI_Rules.md`.
- **Data Model, Ledger & Invariants Architect (`data-money-architect`):** Audits Postgres constraints, joins, ledger conservation, refill invariants, Kvitto receipts, authz leaks, lock ordering, concurrency races, and GDPR erasure/export.
- **Pragmatic YAGNI Staff Engineer (`ponytail-pragmatist`):** Measures true file-level blast radius, isolates complexity cliffs, and shapes small vertical PR slices.

Disposition key: **A** = accepted into final doc · **K** = killed / cut from scope · **R** = rebuilt / reshaped · **D** = deferred.

---

## Round 1 Findings & Dispositions (Draft v1 → Draft v2)

### Data & Ledger Invariants Architect (11 Blockers, 16 Majors, 7 Minors)

| ID | Finding | Sev. | Disp. | Resolution in Final Doc |
|---|---|---|---|---|
| **B-1** | `guest.rsvp_id NOT NULL` breaks non-attending hosts across 17 worker files + allocation domain; fake/dummy `rsvp` rows corrupt `declined[]`, reminders, `toView`, and `reopening`. | Blocker | R | Decoupled `guest` (`event_id NOT NULL`, `host_member_id NOT NULL`, nullable `rsvp_id`, composite FK); updated `GuestCandidate.hostId: string \| null`. Full 17-file checklist in Plan §3. |
| **B-2** | Sharing `guest.rsvp_id` lets self-serve `PUT /rsvp` overwrite/cancel captain walk-in guests and counts them against `maxGuestsPerMember`. | Blocker | A | Every organizer walk-in inserts `rsvp_id = NULL` (even when host *is* attending); self-serve paths strictly filter `eq(guest.rsvpId, row.id)`. |
| **B-3** | `series.access_mode` unimplemented in `events/audience.ts`; `EventAudienceTarget` lacks `seriesId` and misses `series_captain`. | Blocker | A | Added `seriesId` + single-source-of-truth helpers in `audience.ts` (refined in R2-B1). |
| **B-4** | `reminders/service.ts` `loadOpenEvents` omits `seriesId` and `nonDraftTerm`, leaking restricted & draft-term series to all members. | Blocker | A | Add `nonDraftTerm` + `seriesId` and use updated `resolveEventAudience`. |
| **B-5** | `A9` collides with existing `event.audienceKind = "series"` (pass holders only). | Blocker | K | Killed `A9` entirely. |
| **B-6** | Self-serve `POST /passes` & `GET /passes/offers` lack restricted-series gating; trial RSVP must not unlock season passes. | Blocker | A | Strictly gate self-serve passes to `admin ∪ series_captain ∪ series_eligible_member ∪ active pass` (never `rsvp`); keep `includeRestricted: true` for admin. |
| **B-7** | `lockManageableEvent` blocks post-`endsAt` adds; B4 + B6 deadlock post-`endsAt` because `capacity.ts` locks at `endsAt`; draft terms unchecked. | Blocker | R | Split `add` / `remove` windows; reject draft terms; add explicit `bumpCapacity: true` (+1 atomic, no promote/refill). |
| **B-8** | `reverseMemberEventCharges` without `guestId` reverses **all** host charges on the event, refunding independent walk-in guests. | Blocker | A | Explicit `scope: "member_only" \| "guest" \| "all"`; `member_only` filters `isNull(ledgerEntry.guestId)`. |
| **B-9** | `cap_refund` can drive `event.capacity = 0` and `currentPassCap` / `passCapFor` include closed events (dragging down `series.pass_cap`). | Blocker | A | Return `409 capacity_cannot_be_zero` if `< 1`; scope `currentPassCap` / `passCapFor` to `status = "scheduled"`. |
| **B-10** | `organizerAddMember` never resets `refilled: false`, blocking future `late_cancel` refill refunds. | Blocker | A | Reset `refilled: false` on reactivation and on `late_cancel`. |
| **B-11** | `now.getTime()` idempotency keys allow a free seat on same-ms remove + re-add. | Blocker | A | Key `org-add` from HTTP `Idempotency-Key` and `org-add-guest` from `guest.id`. |
| **M-1..M-16** | `closeDueEvents` before authz + TOCTOU; trial remove deep link `403`; `listEvents` limit order; `oneoff/options` & `/series/by-slug/:slug/next` leaks; `add-guest` pre-close double-charge; `total` mode `settledShareSek === null`; B7 test update + double-collection note; `tier = 1` pass holders consuming refill slots; `cap_refund` clearing `offered` rows; post-game `pass.purchasedAt <= rsvpCloseAt`; `revokePass` vs `organizerAddMember` lock order; clone `FOR SHARE` & `DELETE /series` FK; GDPR erasure/export + audit PII; `upcomingActiveRsvpCount` warning. | Major | A | All folded into Plan §1–§4 (specific Round 2 refinements logged below). |
| **Minors** | Top-level `walkInGuests`, stale comment in `rsvp/model.ts:204`, host notification with kr amount, Kvitto compatibility confirmed, `alert-tick` re-evaluation, `bypassedEligibility: true` audit, `gst_walkin_` prefix, reactivation preserves eligibility. | Minor | A | All folded into Plan §1–§4. |

### Rip-to-the-Studs Minimalist (Verdicts & Landmines)

| Item | Verdict | Disp. | Resolution |
|---|---|---|---|
| **A9** (4th `audience_kind` on one-offs) | **KILL** | K | Cut from v1; use existing `"Specific Members"`. |
| **A3** dual-write into `series_eligible_member` | **KILL** | K | Cut; dynamic `pass.status = 'active'` check eliminates stale rows on revocation. |
| **A6** bespoke 2-step warning API | **KILL** | K | Cut; inline `upcomingActiveRsvpCount` / `hasActivePass` on `GET /series/:id`. |
| **A2** custom `403` copy variants | **SIMPLIFY** | A | Standard invite-only message shared by `EventDetailPage` and `SharePage` (no redundant branching). |
| **B1/B2** nullable `guest.rsvp_id` Franken-schema | **REBUILD** | R | `event_id` + `host_member_id` are sole canonical truth; composite FK eliminates drift without triggers. |
| **B4 + B6** post-`endsAt` deadlock | **SIMPLIFY** | A | Resolved via explicit `bumpCapacity: true` without unlocking `capacity.ts` post-event promotion. |
| **B10** `capacity = 0`, stale `offered`, guest cascade, `refund_open` | **REBUILD** | R | Fixed `capacity_cannot_be_zero`, `offered` cleanup, self-serve-only cascade; folded `open_spot` cleanly. |

### UX & Club Social-Dynamics Critic (P0s, P1s, P2s)

| Finding | Sev. | Disp. | Resolution |
|---|---|---|---|
| **A4** has no captain UI path (`/admin/terms` is admin-only chrome with `paymentRef`). | P0 | R | `Invited Players` BottomSheet in `OrganizerToolsHub` + conditional `"My Series"` in `MoreSheet`. |
| **B4 + B6** hides `+ Add` and `Event Capacity` once `event.readOnly` flips. | P0 | A | Explicit `viewer.canAddRoster` / `viewer.canRemoveRoster` + inline `Raise to N+1 & Add`. |
| **B5** stacked `BottomSheet`s break Escape/focus; `AttendancePanel` ignores `RSVP_UPDATED_EVENT`; ~20-tap flow. | P0 | R | Single-sheet swap in `OrganizerToolsHub`; tonal `+ Add Walk-In` button; merge new rows into `draft` as `"attended"`. Cuts walk-in flow from ~20 taps to ~6 taps. |
| **1-tap instant charge trap** in `AddMemberSheet` (zero fee preview). | P0 | A | Select-then-confirm with sticky footer summary + exact kr amount. |
| **B10** intent cards (0 kr, host-with-guests, split-cost shortfall, empty waitlist, bare card tap). | P0 | R | 2 plain-English intent cards with explicit action buttons and dynamic copy. |
| **Terminology collision** (`Discounted Rate Eligibility` vs `series_eligible_member`; `Attendees`/`Attendance`/`Roster`). | P1 | R / D | Renamed `Discounted Rate Eligibility` → **`Returning Rate`**. Global `Attendees`/`Attendance` rename deferred to a separate copy PR; subtitles clarified in `hub.tsx`. |
| **B9** 375px row squeeze + `passesApi`/`SharePage`/`TermsPage`/`SeriesForm` gaps. | P1/P2 | A | 2-line guest rows (`Ravi` / `Guest of Ashok · 18:02`); fixed `SharePage` & `passesApi` `not_eligible` copy; updated `TermsPage` clone text; `SeriesForm` auto-defaults `maxGuestsDefault = 0` on `Invite-Only` create. |

### Pragmatic YAGNI Staff Engineer (5 Complexity Cliffs)

- Identified the 4 leverage cuts that shrank blast radius from **~30–35 files** to a clean **5-PR vertical sequence** (PR 0 bugfixes → PR 1 mechanical `guest` decoupling → PR 2 Part A → PR 3 Part B backend → PR 4 Part B UI + E2E).
- Flagged `AssignPassSheet.tsx` breaking if `listOffersAndPasses` filtered restricted series unconditionally (fixed via `includeRestricted: true`).
- Flagged `BottomSheet` nesting and `AttendeesPanel` `readOnly` coupling.

---

## Round 2 Verification & Final Convergence (Draft v2 → Final Doc v1)

| Reviewer | Round 2 Verdict | Items Raised & How Final Doc Resolves Them |
|---|---|---|
| **UX & Social-Dynamics Critic** | **APPROVE** (+ 4 guardrails) | 1. Hide self-RSVP controls for non-eligible walk-in hosts → `viewer.canSelfRsvp === false` + `"You're hosting Ravi (85 kr)"`.<br>2. Disable Guest tab pre-close with exact Stockholm close time.<br>3. Single-line 375px-safe footer button (`Add Guest` / `Raise to 9 & Add`) with summary line above.<br>4. Name host as payer on guest removals, 0-kr copy on `member_oneoff`, require `First name` on captain Guest tab, add `"My Series"` in `MoreSheet` for pre-season curation, skip global `Attendees`/`Attendance` rename. **All accepted.** |
| **Pragmatic YAGNI Staff Engineer** | **REVISE** (4 surgical cuts) | 1. Drop `guest.added_by` → **dropped.**<br>2. Drop `guest.cancelled_at_capacity` → **dropped.**<br>3. Eliminate dead 3rd remove mode (`refund_open`) → collapsed to 2 pre-`endsAt` modes (`cap_refund \| open_spot`) matching the 2 UI cards 1:1 (plus post-`endsAt` admin-only `admin_undo` added in self-audit below).<br>4. Single source of truth for event eligibility + guard `bumpCapacity` when `confirmedSpots < capacity` → **accepted.**<br>5-PR decomposition approved. |
| **Rip-to-the-Studs Minimalist** | **REVISE** (5 blockers + nits) | 1. Invalid cross-table Postgres `CHECK` → replaced with `UNIQUE (id, event_id, member_id)` on `rsvp` + composite FK on `guest` (`MATCH SIMPLE`).<br>2. Missing `src/worker/attendance/me.ts` & `eventchange.ts:144` in checklist → **added.**<br>3. Asymmetric admin window (`add` anytime vs `remove` 7d) → admin `remove` also allowed anytime on non-cancelled events.<br>4. Explicit self-serve-only cascade & paid `open_spot` note → **explicitly documented.**<br>5. `bumpCapacity` uses `Math.max(e.capacity, confirmedSpots + 1)`; `event_not_settled` skips `member_oneoff`; omit `addedBy` (dropped) & `guestName` from `add-guest` response/audit; fix falsy-zero `data.capacity`. **All accepted.** |
| **Data & Ledger Invariants Architect** | **REVISE** (2 blockers, 6 majors, 2 minors) | **R2-B1:** Split `canViewEvent` vs `canRsvpToEvent` so walk-in hosts cannot self-RSVP onto restricted series → **accepted.**<br>**R2-B2:** Guard `runPromotionAndRefill` with `e.startsAt > now`, disallow `late_cancel` post-start, and isolate post-`endsAt` admin typo undo as `mode: "admin_undo"` (no capacity change, zero waitlist offers) → **accepted.**<br>**R2-M1:** Define `open_spot` cleanly & confirm `cap_refund` drops empty spots (`10/12 → 9/9`) → **accepted.**<br>**R2-M2:** Restrict `bumpCapacity` to `closed`/`completed`, no-op when space free, audit before/after → **accepted.**<br>**R2-M3:** Update `rsvp/cancel.ts` for future walk-ins using `input.at`, drop notifications to `erased` recipients in `notify.ts`, omit `guestName` from `add-guest` HTTP response & audit → **accepted.**<br>**R2-M4:** Composite FK on `guest` + verify `guest.eventId === e.id && guest.hostMemberId === input.memberId` on remove → **accepted.**<br>**R2-M5:** Check `seriesCaptain` in DB inside `issuePass`, HTTP-derived `org-add` key, `series FOR SHARE` lock in `putLateRsvp` too → **accepted.**<br>**R2-M6:** Per-member `{ hasActivePass, upcomingActiveRsvpCount }` on `GET /series/:id`, `accessMode` on `POST`/`PATCH /series`, DB `CHECK (series_id IS NULL OR audience_kind = 'all')`, confirmed `/history` route exists (`src/app/routes/me/attendance/routes.tsx:7`) → **accepted.**<br>**Minors:** Peek-and-reverify `e.seriesId` lock pattern; stale comment & reactivation note → **accepted.** |

Every blocker, major finding, and UX guardrail raised across both rounds is resolved in [`RESTRICTED-SERIES-ROSTER-PLAN-v1.md`](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md).

---

## Post-Council Final Polish (Self-Audit, 2026-12-27)

Three small edge cases caught during the final cold-read before handoff and folded into Plan v1:

1. **Phase-gated remove (`admin_undo` post-`endsAt`):** Separated `now < e.startsAt` (`cap_refund | open_spot` with promotion), `e.startsAt <= now < e.endsAt` (`cap_refund | open_spot`, zero promotion, no waitlist copy), and `now >= e.endsAt` (admin-only `admin_undo` — one plain confirm `Remove & Refund (Undo)`, reverses charge(s), leaves capacity unchanged, zero waitlist talk).
2. **Trial player self-cancel redirect (`event.oneOffAccess`):** When a trial member cancels or declines their own RSVP, redirect cleanly to `/events` with a toast instead of refetching `/events/:id` and flashing the `403` invite-only error screen.
3. **Verified FK constraint name:** Confirmed `guest_rsvp_id_rsvp_id_fk` in `db/migrations/0000_initial.sql:310`.

---

## Honest Tradeoffs & "Stop and Think" Checklist for Ashok

Before kicking off PR 0, pause on the only **3 genuine product tradeoffs** left in the design:

1. **Non-attending guest hosts (17-file mechanical PR 1):**
   Supporting a walk-in guest billed to a member who *isn't playing* (plus isolating organizer walk-ins from self-serve `PUT /rsvp`) costs one mechanical expand-only PR (`0016` + 17 query sites). Worth it for clean data ownership — and it removes a real existing corruption bug (`B-2`) and over-reversal bug (`B-8`).
2. **B7 double-collection on manual fills:**
   When Player A late-cancels (keeps 85 kr charge) and the captain *manually* recruits Player B (`roster/add` or `add-guest`), Player B is also charged 85 kr — the club collects both fees unless an admin manually reverses A's charge. We mitigated the social blowback with an inline warning in `AddPlayerSheet`, **but confirm this feels fair to your club.**
3. **B9 guest first names visible to eligible attendees:**
   Reverses the older private-names comment in `src/worker/rsvp/model.ts`. Safe for a small club (logged-in eligible members only, never public OG, erased on host deletion, `"First name"` prompt).
