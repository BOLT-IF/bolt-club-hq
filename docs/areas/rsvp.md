# RSVP area

Flag: none of its own. It is reached only through the event page, which sits behind `FLAG_EVENTS`. Owners: S4.2 pre-close, S4.3 close (`src/worker/rsvp/close*`), S4.4a/b late changes and claims.

## Backend (`src/worker/rsvp/`)

| Route (under `/api/v1`) | Guard | Notes |
|---|---|---|
| `GET /events/:id/rsvp` | member | `{ rsvp: RsvpView \| null }`, the caller's own RSVP. Returns `403 not_eligible` if restricted event audience excludes caller (`#83`). |
| `GET /events/:id/attendees` | member | Runs in one `REPEATABLE READ` `READ ONLY` snapshot so counts and active/declined lists stay consistent under concurrent changes. Each active member includes active `guestCount` plus per-guest `guests` (`status` and `requestedAt`, in RSVP form order; guest names stay private, and `id` is included only for event organizers via `canManageEvent`). Count confirmed seats by each member and guest's own status. |
| `PUT /events/:id/rsvp` | member + `Idempotency-Key` | Body `{ guests?: string[] }`: names in order, and the count is the length. Creates or updates the one RSVP (can reopen from `cancelled` or `declined`). Returns `403 not_eligible` if excluded by audience. |
| `DELETE /events/:id/rsvp` | member + `Idempotency-Key` | Pre-close cancel: `cancelled`, guests cancelled, no ledger. |
| `POST /events/:id/rsvp/decline` | member + `Idempotency-Key` | Actively marks the member `declined` ("Not going", `0005_rsvp_declined.sql`, `#87`), cancelling any active guests and suppressing un-RSVPed event reminders. |

`RsvpView` = `{ id, status, tier, guests: [{ id, name, status }] }`. Statuses: `requested | confirmed | waitlisted | offered | cancelled | late_cancelled | declined`. A cancelled or declined RSVP shows no guests.

Errors: 400 `invalid_body` / `guest_limit` (`max`), 403 `not_eligible` (audience restriction), 404 `not_found` (unknown event, or DELETE with no RSVP), 409 `rsvp_closed` (status not `scheduled`, `rsvp_close_at` passed, or ended). Pending, inactive and erased members get 403 from the guard.

- **Tiered** (`allocation_mode=tiered`): tier 1 (`isPrepaid`, series events only; one-offs use `rsvpTier` and have no tier 1) is `confirmed`, otherwise tier 2 and `requested`. Guests are tier 3 and `requested`. No seat counting before close: S4.3 allocates.
- **Instant**: after every change, `fillFromWaitlist("instant", …)` from `src/domain/allocation` places waitlisted members and guests first-come. A new or reopened RSVP starts `waitlisted` and is confirmed if a seat is free. Confirmed people are never moved. A cancel frees seats and promotes the earliest (`rsvp_changed` with `reason: "promoted"`).
- **Concurrency**: every write locks the event row (`SELECT … FOR UPDATE`), so "one RSVP per member" and capacity hold without a unique index.
- **`rsvp_changed`** outbox event, in the same transaction: `{ eventId, memberId, rsvpId, status, previousStatus, tier, guests, reason: rsvp|cancel|promoted|member_exit }`. Written only when something visible changed.
- **Ports**: `deps.ts` `configureRsvpDeps({ prepaid })`. Production default is wired to `createPrepaidPort` (`src/worker/passes/prepaid.ts`, S5.3).
- **Member exit**: `cancel.ts` `cancelMemberRsvps(db, clock, { memberId, at, idempotencyKey })` and `realRsvpCancel` (wired into `members/rsvp-cancel.ts`) cancel both open future RSVPs and closed-event RSVPs (applying late-cancel rules, `#76`).
- **Close processing (`close.ts`, `close-tick.ts`)**:
  - Triggered by close-on-read (capped at 5 due events; wired into `GET /events`, `GET /events/:id`, `GET /events/by-slug/:slug`, `GET /series/by-slug/:slug/next` in `events/routes.ts` and `GET /events/:id/rsvp` in `rsvp/routes.ts`) and by the `"rsvp-close"` tick hook registered at module load from `rsvp/routes.ts`.
  - Runs in one transaction per event: locks the event row (`SELECT … FOR UPDATE SKIP LOCKED`), re-checks `closed_processed_at` / `status === "scheduled"` / `rsvp_close_at <= now`, runs `allocate`, persists `confirmed` (`confirmedAt` from `Clock`, preserving existing pre-close `confirmedAt`) and `waitlisted`, updates the event to `closed`, writes charges via `createLedgerService({ db: tx, clock })` (`close:<eventId>:<memberId>` `adhoc`, `close:<eventId>:guest:<guestId>` `guest` on the host; 0 for `member_oneoff` or zero-fee events; 0 for tier-1 prepaid series members' own seats, still charging them for confirmed guests; everyone confirmed charged on `admin_oneoff`), notifies participants whose status or guest status resolved via `createNotifyPort({ db: tx, clock })` (`rsvp_status`, key `close-notify:<eventId>:<memberId>`, link `/events/<slug>`), and writes an `event_closed` outbox row.
  - `oneoff-routes.ts` calls `markDue(kv, row.rsvpCloseAt)` on one-off creation; `"rsvp-close"` calls `markDue(ctx.kv, next)` for the earliest remaining unclosed scheduled event.
- **Post-close (`postclose.ts`, S4.4a)**:
  - `GET /events/:id/rsvp/postclose`, `PUT /events/:id/rsvp/late`, `POST /events/:id/rsvp/late-cancel`.
  - Late RSVPs confirm immediately when space is free and waitlist is empty; otherwise join waitlist in tier order (prepaid tier 1 at top without bumping confirmed; guests added after close are tier 3). Guest name edits are free.
  - Late cancel of a confirmed member cascades to their guests (`late_cancelled`), leaves charges standing unless refilled, and runs `promote()` (auto-promotes before `autoPromoteCutoffMin`, or marks `offered` and notifies from cutoff onward).
  - Refills reverse the earliest unrefilled late-cancel's charge (`refill:<chargeId>`) and notify the member.
- **Claim & capacity (`claim.ts`, `capacity.ts`, S4.4b)**:
  - `POST /events/:id/claim` (`Idempotency-Key`, optional `{ guestId }`) serializes on `event FOR UPDATE` so concurrent claims have one winner, charges non-prepaid/guests, runs refills, and clears remaining `offered` rows when full.
  - `PATCH /events/:id/capacity` (`Idempotency-Key`, `canManageEvent`, `{ capacity, override? }`) blocks lowering below confirmed without admin `override: true`, waitlists excess confirmed (latest first in reverse tier order) and notifies them on override, and promotes/offers from the waitlist when raising capacity.
- **Event cancellation & material changes (`eventchange.ts`, S4.4c)**:
  - `POST /events/:id/cancel` cancels the event, cancels all active RSVPs/guests, reverses all unreversed charges (`event-cancel:<chargeId>`), and notifies active/charged participants.
  - `PATCH /events/:id/details` updates `title`, `location`, `startsAt`, `endsAt`, `rsvpCloseAt`, or `adhocFee` (returning `409 event_closed` if `adhocFee` is edited after close). Material changes (`startsAt`, `endsAt`, `location`) after close set `materialChangeAt` and notify active participants; `lateCancelRsvp` reverses charges for free (`free-cancel:<chargeId>`) while `now < materialChangeAt + 24h`.
- **Organizer roster management (`organizer.ts`)**:
  - `POST /events/:id/roster/add` (`Idempotency-Key`, `canManageEvent`, `{ memberId }`) adds/confirms a member into an open spot (charging `adhocFee` / settled share on closed paid events).
  - `POST /events/:id/roster/remove` (`Idempotency-Key`, `canManageEvent`, `{ memberId, guestId? }`) cancels the member's RSVP (and guests), or—when `guestId` is given—cancels only that active guest (`404 guest_not_found` if missing/inactive), reverses only that guest's charge on closed events, promotes/refills if a confirmed spot was freed, audits `event.roster_remove_guest`, and notifies the host.
- **Booking v2 policy & contracts foundation (`policy.ts`, `contracts.ts`, `0016_booking_v2_contracts.sql`, S14.0 / A01)**:
  - `FLAG_BOOKING_V2` is set to `"on"` in production and `"off"` in preview. New paid club events use V2 in production. Existing events keep their stored policy until an admin explicitly promotes eligible events.
  - Additive columns: `event.booking_policy` (`'legacy' | 'v2'`, default `'legacy'`), `rsvp` / `guest` `first_late_cancelled_at`, `offer_id`, `active_charge_entry_id` (FK to `ledger_entry.id`), `rsvp.active_charge_reused` (default `false`), plus `booking_action` table (unique `(idempotency_key, actor_id, event_id)`, index `booking_action_event_created_idx`; stores IDs/statuses/amounts only, never PII; erased on member deletion in `src/worker/privacy/erasure.ts`).
  - `resolveEventBookingPolicy` reads only the stored `event.booking_policy` column for paid club events (`kind !== "member_oneoff" && adhocFee > 0`), never dates or RSVP counts. `inventoryPaidEvents` and `activateBookingPolicyV2` filter to `booking_policy = 'legacy'`, lock non-cancelled/non-completed rows `ORDER BY id ASC FOR UPDATE`, and classify protected (`status = 'closed' && starts_at <= now`, any `rsvp`, or any `ledger_entry`) vs `eligibleForV2` (empty `closed` future paid club one-offs are safe to promote). `activateBookingPolicyV2` audits `booking_policy.activate_v2` only when at least one row is promoted.
  - `contracts.ts` defines `X-Booking-Contract: "2"`, `requireBookingContractVersion` (exact trimmed match; `409 refresh_required` on `'v2'` events for missing/mismatched headers; allows `'legacy'`), `hashBookingPayload` (canonical SHA-256 via `sha256` from `src/worker/core/idempotency.ts`, handling `Date`), `findBookingAction`, and `recordBookingAction` (verifies `action` + `requestHash` on conflict). **Hard gate:** `S14.1`–`S14.3` must wire `requireBookingContractVersion` into mutation routes before flipping `FLAG_BOOKING_V2` or running `activateBookingPolicyV2`.
  - `src/app/api/client.ts` sends `X-Booking-Contract: 2` and triggers `markClientOutdated()` on `409 refresh_required`. `GET /events*` exposes `bookingPolicy: resolveEventBookingPolicy(row)`.

### Booking mutation ownership (S14.0 DoD #1)

| Path / internal operation | Owner | Responsibility |
| --- | --- | --- |
| `PUT /api/v1/events/:id/rsvp` | `S14.2` | Pre-close RSVP and guest edits |
| `DELETE /api/v1/events/:id/rsvp` | `S14.1` | Pre-close free cancellation |
| `POST /api/v1/events/:id/rsvp/decline` | `S14.2` | Pre-close decline |
| `PUT /api/v1/events/:id/rsvp/late` | `S14.2` | Post-close direct join, waitlist join, and guest edits |
| `POST /api/v1/events/:id/rsvp/late-cancel` | `S14.1` | Late cancellation, retained fee, and first-late history |
| `POST /api/v1/events/:id/claim` | `S14.2` | Member and linked guest offer claims |
| `PATCH /api/v1/events/:id/capacity` | `S14.3` | Capacity changes and offer reconciliation |
| `POST /api/v1/events/:id/roster/add` | `S14.3` | Organizer roster addition and override |
| `POST /api/v1/events/:id/roster/remove` | `S14.3` | Player cancelled, reduce headcount, and admin correction |
| `POST /api/v1/events/:id/cancel` | `S14.1` | Whole-event cancellation and reversals |
| `PATCH /api/v1/events/:id` | `S14.1` | Event title/location update & material change |
| `PATCH /api/v1/events/:id/details` | `S14.1` | Event edit commitment protections and material change |
| `PATCH /api/v1/series/:id/occurrences/:eventId` | `S14.1` | Recurrence edit commitment protections |
| `POST /api/v1/passes` | `S14.1` | Pass purchase and live coverage boundary |
| `POST /api/v1/admin/passes` | `S14.1` | Admin pass grant |
| `POST /api/v1/admin/passes/:id/revoke` | `S14.1` | Pass revocation, overdue close sequencing, and disclosure |
| `internal:closeDueEvents` | `S14.1` | Single close allocation, split-share freeze, and initial charging |
| `internal:refill` | `S14.1` | Disable replacement reversal on v2 paid confirmations |
| `internal:cancelMemberRsvps` / `realRsvpCancel` (`src/worker/rsvp/cancel.ts`) | `S14.1` | Member exit cancellation and applicable reversals |
| `internal:reconcileOffers` | `S14.2` | Post-close vacancy offer reconciliation |

## Frontend (`src/app/components/rsvp/`)

- **`RsvpPanel` is the single authoritative component registered in `RsvpSlot`** (`register.tsx`, imported by `src/app/routes/events/routes.tsx`). `postclose.tsx` and `claim.tsx` no longer self-register into `RsvpSlot`. `CapacityPanel` (`claim-capacity.tsx`) is rendered inside Organizer Tools (`hub.tsx`).
- Owns all 10 booking states (Available, Requested, Confirmed, Waiting, Offered, Claim lost, Late cancellation, Returned, Expired, Uncertain network result) with `X-Booking-Contract: 2`, explicit `action` / `offerId` / `expectedFeeSek` / `expectedStatus`, single preserved `Idempotency-Key` retry recovery across uncertain/offline responses (including 17:59 → 18:00 post-start recovery), foreground (`visibilitychange` / `focus` / `online`) and deadline-crossing (`rsvpCloseAt`, `startsAt`) refresh, `RSVP_UPDATED_EVENT` sync, individual guest claims/leaves/cancellations, qualifying 24h free-cancellation window copy, and exact Release A copy strings.
- **Paid shortcuts never mutate (`A02`):** Home, Inbox, push `?quickRsvp=`, share links, and join-approval continuation open paid club events directly so members review price & deadline first; free events keep existing quick-action behavior without overwriting existing guests.
- **Attendee visibility (`A12`):** `GET /events/:id/attendees` exposes `late_cancelled` only to event organizers (`canManageEvent`) and the player themselves (`viewerMemberId`); ordinary attendees receive `declined` and see `Not Going`.
- **History (`src/worker/attendance/me.ts`, `AttendanceHistoryPage.tsx`):** exposes `bookingPolicy`, `isUpcoming`, and `firstLateCancelledAt`; excludes upcoming confirmations from `effectiveAttendance` and attendance summary counts; counts `Late Cancelled` at most once per event (coexisting with subsequent `Attended` / `No Show`); never shows `"Spot Refilled"` copy on `v2` events.
