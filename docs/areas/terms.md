# Area: terms, series, captains, clone (S3.1, S3.2, `#82`, `#86`)

Flag: `FLAG_EVENTS` (`"on"` in production `wrangler.jsonc`, `"off"` in previews). Backend `src/worker/terms/`, frontend `src/app/routes/admin/terms/`.

## API (`/api/v1`)

| Route | Who | Notes |
|---|---|---|
| `GET /terms`, `POST /terms` | admin | list has `seriesCount`; create a draft with `{ startsOn, endsOn }` |
| `GET /terms/:id` | admin | term plus its series with captains and discount-eligible members |
| `PATCH /terms/:id` | admin | `name` only for published seasonless records; `startsOn`/`endsOn` while draft; `status` one step forward |
| `DELETE /terms/:id` | admin | empty draft only |
| `POST /terms/:id/clone` | admin | `Idempotency-Key` required; body `{ startsOn, endsOn }` |
| `GET /series` | member | admin: all; captain: own; others: empty; includes `termName` and `termStatus` |
| `GET /series/captain-candidates` | admin | active members |
| `POST /series` | admin | not into a closed term; accepts optional `discountedPassPrice` (`#82`) and `accessMode` (`"open" \| "restricted"`, default `"open"`; restricted series default `maxGuestsDefault` to `0`) |
| `GET /series/:id` | admin or captain of it | includes `termStatus`, `captains`, `discountEligible` (`#82`), `invitedCount`, `canEditAdminFields`, and `upcomingGuestLimits` |
| `GET /series/:id/invitations`, `PATCH /series/:id/invitations` | admin or captain of it | discrete `{ add?, remove? }` edits (validates new additions only; preserves inactive rows, active passes, upcoming bookings); returns `invited`, `automaticAccess` (`passHolders`, `captains`), and `candidates` (S15.2) |
| `PATCH /series/:id` | admin; captain of it (`location`, `maxGuestsDefault`, `rsvpCloseOffsetMin`, `autoPromoteCutoffMin` only) | cap-below-sold needs `overrideCapBelowSold` (admin); admin can edit `discountedPassPrice` and `accessMode` |
| `DELETE /series/:id` | admin | draft parent term only; deletes generated sessions; 409 if any dependent records block deletion |
| `PUT /series/:id/captains` | admin | `{ memberIds }` replaces the set; active members only |
| `PUT /series/:id/discount-eligible` | admin | `{ memberIds }` replaces returning-member discount eligibility (`0002_series_discount.sql`, `#82`) |
| `GET /series/:id/occurrences` | admin or captain of it | term dates for the weekday, `skipped` flag, `event` once generated, `canEditAdminFields` flag (S3.2) |
| `PUT /series/:id/skip-dates` | admin | `{ skipDates, overrideLock?, removeDraftEventIds? }`. Removing generated draft occurrences requires `Idempotency-Key` and rejects stale or linked occurrences (S3.2). |
| `POST /series/:id/generate-events` | admin | idempotent; creates missing future dates only; returns `{ created, events }` (S3.2) |
| `PATCH /series/:id/occurrences/:eventId` | admin; captain (`location`, `maxGuestsPerMember`, `rsvpCloseOffsetMin`) | before RSVP close only; `title`/`adhocFee`/`capacity`/`startTime`/`durationMin` admin; cap-below-sold needs `overrideCapBelowSold` (S3.2) |

Every mutation writes an `audit_log` row in the same transaction.

## Rules

- **Term dates and fees** — New Term and Clone Term ask for dates and preview the generated name. The worker infers Spring for January–June starts and Fall for July–December starts. Changing a draft start date recalculates both season and fee year. Opening sales recalculates and locks the name and period. Multiple drafts are allowed. A second publication for the season returns 409, including after closure. Only cached create and clone requests can include both derived fields, and only if they match. See the [fee contract](../membership-year.md).
- **Status machine:** `draft → open_for_passes → active → closed`, forward one step at a time (`rules.ts`). Anything else is 409 `invalid_transition`.
- **Skip-dates lock** (PLAN §6.5): moving a term to `open_for_passes` sets `skip_dates_locked` on all its series; a series created later in a non-draft term starts locked. Editing skip-dates themselves is S3.2.
- **`pass_cap`** (A8): minimum capacity of the series' non-cancelled events, else the series capacity. Recomputed on every series edit. Lowering capacity so the cap falls below active passes sold is 409 `cap_below_passes_sold` unless an admin sends `overrideCapBelowSold: true` (recorded in the audit row).
- **Clone:** new draft term with `cloned_from_term_id`; copies series fields (including `accessMode`) and active `series_invited_member` invitees (dropping inactive/pending invitees and requiring fresh captains). No events, passes, captains or skip-dates; new share slugs; `pass_cap = capacity`.
- **Series access mode (S15.1–S15.2):** `series.access_mode` (`open` | `restricted`, admin-only) and `series_invited_member` gate visibility, bookings, claims, reminders, one-off series targeting, and pass purchases/offers (granting a pass dynamically confers access while active; `series_discount_eligible` does not). Admins and assigned captains manage invitations outside `/admin/` via `/my-series` and `/series/:id/invited`.
- **Series slugs:** 10 characters from a 32-symbol alphabet, from `crypto.getRandomValues`.

## Recurrence (S3.2)

- Pure maths in `src/domain/recurrence.ts`: `weeklyOccurrences`, `occurrenceAt`, `zonedTimeToUtc`, `localParts` (Europe/Stockholm through `Intl`). `rsvp_close_at = starts_at − offset` in absolute minutes.
- Routes in `src/worker/terms/recurrence-routes.ts`, mounted by `routes.ts` with `.route("/", recurrenceRoutes)` after the `/series/*` context middleware.
- A scheduled occurrence flagged `canSkipDraftEvent` can be removed from a draft term by confirming **Save Skip-Dates**. The worker deletes only the confirmed event IDs, updates the skip list, and recalculates the pass cap in one transaction.
- An occurrence is identified by its local date; generation never touches a date that already has an event (edited or cancelled). New events call `markDue` for their close time.
- Admin screen: `/admin/terms/series/:id/schedule` (`src/app/routes/admin/terms/schedule/`).

## Not here

The series share page and `/series/by-slug/:slug/next`: S3.0.
