# Members area (S2.1)

Code: `src/worker/members/` (API), `src/app/routes/admin/members/` and `src/app/routes/profile/` (UI), shared UI helpers in `src/app/routes/members/`.

## API (`/api/v1`)

| Route | Guard | Notes |
|---|---|---|
| `GET /admin/members` | admin | Every status, with `paymentRef`. Never returns the Clerk id. |
| `GET /members` | member | Active members only: `id`, `displayName`, `rosterName`. |
| `GET /me/profile` | member (`allowInactive: true`) | Own profile and `paymentRef` (exited members need `paymentRef` to settle balances). |
| `PATCH /members/:id` | owner-or-admin | `displayName`, `rosterName` (owner or admin); `paymentRef` (admin only). |
| `PATCH /members/:id/role` | admin | `{ role }`. Last active admin can't be demoted (409 `last_admin`). |
| `PATCH /members/:id/status` | admin | `{ status: "active" \| "inactive" }`. Deactivate cancels future RSVPs (pre-close and post-close late-cancel) via `realRsvpCancel`. |
| `POST /members/:id/approve` | admin | Approves a pending member who signed in directly without submitting a join request (`#78`). |

Every change writes an `audit_log` row in the same transaction (`member.update`, `member.role_change`, `member.status_change`, `member.approve`). A change that alters nothing writes nothing.

## Rules

- **Last admin:** role and status changes lock all active admins (`FOR UPDATE`, id order) and then the target, so two admins demoting each other at once leave exactly one.
- **`payment_ref`:** trimmed and upper-cased, `^[A-Z0-9][A-Z0-9-]{2,39}$`. The DB unique index is the arbiter under concurrency (409 `payment_ref_taken`).
- **Exit (PLAN §6.7):** deactivate sets `status=inactive`, `left_at`. Inactive members are refused by the plain member guard. Routes that must stay open to them (own ledger, own attendance, own profile, own payment claims, own export, `/settings/public`) opt in with `requireGuard("member", { allowInactive: true })`.
- **`rsvp.cancel` port:** `src/worker/members/rsvp-cancel.ts`. Production default is wired to `realRsvpCancel` (`src/worker/rsvp/cancel.ts`), cancelling both open future RSVPs and closed-event RSVPs (late-cancel rules apply). The recording fake `rsvp-cancel.fake.ts` is test only.
- **Admin Members UI (`/admin/members`, `#90`):** Compact cards with a `44×44px` `⋯` overflow button opening a Bottom Action Sheet (`Make Admin`/`Remove Admin`, `Edit Payment Reference`, `Deactivate Member` with confirmation step, or `Reactivate Member`). Pending direct sign-ins show an inline `Approve` CTA.

## Related areas

Audit viewer (`S2.4`, `docs/areas/audit.md`), notification preferences (`S6.3`, `docs/areas/notifications.md`). No feature flag: there is no `members` flag in `/config`, and the pages are admin-gated or own-data. Erasure, data export, and retention purges are implemented in `src/worker/privacy/` (`S2.5`, documented below).

## Privacy, export, erasure, retention (S2.5)

Code: `src/worker/privacy/` (API, Clerk user deletion, retention cron hook), `src/app/routes/privacy/` (UI at `/privacy`).

| Route | Guard | Notes |
|---|---|---|
| `GET /me/export` | member, `allowInactive` | Exports the caller's personal data as JSON across every PII table (`member`, `joinRequest`, `seriesCaptain`, `pass`, `rsvp`, `guest`, `ledgerEntry`, `paymentClaim`, `notification`, `pushSubscription`, `notificationPref`, `notificationSendLog`, `pollVote`, `auditLog`). |
| `POST /admin/members/:id/erase` | admin | Requires `balance === 0` (`409 nonzero_balance`) and not last active admin (`409 last_admin`). Strips PII, sets `status: "erased"` and `"Former member #<id>"`, pseudonymizes `guest` names and `audit_log` JSON, deletes Clerk user via `DELETE /v1/users/{clerkUserId}` (rolling back on failure), keeps `ledger_entry` rows untouched, and cancels future open RSVPs via `rsvp.cancel`. Idempotent on already erased members. |

Retention tick hook (`privacy-retention-purge` in `src/worker/privacy/retention.ts`, registered via `registerTickHook`):
- Deletes `notification_send_log` entries older than 365 days (`SEND_LOG_RETENTION_DAYS`).
- Deletes R2 `MEDIA` objects and clears `poll_option.image_key` for polls closed more than 180 days ago (`POLL_IMAGE_RETENTION_DAYS`).


## Invites and join requests (S1.3)

Code: `src/worker/members/invites.ts`, `join.ts` (mounted from `routes.ts`); UI `src/app/routes/join/`, `src/app/routes/admin/approvals/`.

| Route | Guard | Notes |
|---|---|---|
| `GET/POST /invites`, `DELETE /invites/:id` | admin | `{ expiresInDays?, maxUses? }`; state `active\|revoked\|expired\|used_up`. |
| `POST /join-requests` | signed in (pending) | `{ via: "invite", token }` or `{ via: "event_link"\|"series_link", slug }`. 201 new, 200 existing, 410 invite refused, 404 unknown, 409 already a member. Notifies admins (`admin_tasks`) once. |
| `GET /join-requests/mine` | signed in | `{ status, request }` for the waiting screen. |
| `GET /admin/join-requests` | admin | Pending queue with `source` (event title / series name). |
| `POST /join-requests/:id/approve\|reject` | admin | Approve activates; reject deletes the request. |

Frontend: `/join`, `/join/:token`, `/join/event/:slug`, `/join/series/:slug`. The stored RSVP intent is completed client-side after approval (`joinIntent.ts`, DECISIONS 2026-11-24 S1.3).

## Member import (S11.2)

Code: `src/worker/importer/` (`routes.ts`, `service.ts`, `validate.ts`).

- `POST /admin/members/import` (`admin` guard + `Idempotency-Key`): validates all `{ rows }` upfront (400 `invalid_import_rows` on any malformed row, no partial import), pre-provisions new members with `clerk_user_id = "preprovisioned:<memberId>"` and audits `member.import`, matches existing members by case-insensitive email, and records non-zero `openingBalanceSek` via `createLedgerService().adjust` with `reason: "opening_balance"` and key `import-opening:<memberId>`.

## Bulk Actions (`/admin/bulk`)

Code: `src/app/routes/admin/bulk/` — `csv.ts` (parser), `plan.ts` (column specs, validation, `buildPlan`), `run.ts` (writes), `BulkPage.tsx` + `Bulk*.tsx` (UI). No server code: it calls `GET /me`, `GET /admin/members`, `POST /admin/members/import` and `POST /admin/adjustments` with the admin's own session.

- **Flow:** pick a mode (**Import Members** or **Add Charges**) → upload or paste a CSV → review every row (Ready / Already a Member / Warning / Error; confirm is disabled while any row has an error) → confirm → results with **Retry Failed**.
- **Desktop only by design:** below 768px (`WIDE_SCREEN_QUERY` in `src/app/lib/useWideScreen.ts`) the page shows "Open on a Computer" with a Copy Link button, and the Admin hub row reads "Open on a computer" instead of navigating. The server's admin guard is the security boundary, not the screen size.
- **Import** always sends `openingBalanceSek: 0`; dues go in through Add Charges. Rows whose email already exists are skipped client-side. One request, all-or-nothing (server rule); key `bulk-import:<sha256(body)>`.
- **Charges** are one `POST /admin/adjustments` (`type: "charge"`, `reason: "manual"`) per row, sequential, key `bulk-charge:<sha256(memberId|amountSek|note)>`. Re-running a file never charges twice (replays show "Already Charged", detected via `Idempotent-Replayed` through `apiFetch`'s `onResponse`). A deliberate identical second charge needs a different note. The server scopes keys per admin, so one admin should run a given file.
- **Errors caught before writing:** unknown/erased email, the admin's own email (self-ledger guard), non-whole-kronor amounts, missing notes, duplicate rows, bad payment references, unknown/missing columns, > 500 rows. Inactive and pending members are warnings, not errors.

### CSV formats

Header row first; column order doesn't matter; header names ignore case, spaces, `_` and `-`; comma or semicolon separated; up to 500 rows; unknown columns are an error.

| Mode | Column | Required? | Rule |
|---|---|---|---|
| Import Members | `displayName` | Required | 1–80 characters |
| | `email` | Required | Sign-in address, unique in the file |
| | `rosterName` | Optional | ≤ 40 characters; blank = first word of the name |
| | `paymentRef` | Optional | 3–40 of A–Z, 0–9, `-`; blank = generated |
| Add Charges | `email` | Required | An existing member's email |
| | `amountSek` (or `amount`, `amountKr`, `kr`) | Required | Whole kronor above 0 |
| | `note` | Required | ≤ 500 characters; shown on the member's ledger |
