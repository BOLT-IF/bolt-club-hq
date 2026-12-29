# Events area

Flag: `FLAG_EVENTS` (`"on"` in production `wrangler.jsonc`, `"off"` in previews). Owners: S3.0 core, S3.1 series, S3.3 one-offs, S8.3 roster deep link, `#83` one-off events redesign (`0003_event_audience.sql`), plus E13 split-total-cost one-offs (`0014_event_fee_mode.sql`, `docs/plans/SPLIT-COST-PLAN-v1.md`).

## Backend (`src/worker/events/`)

| Route (under `/api/v1`) | Guard | Notes |
|---|---|---|
| `GET /events?scope=upcoming\|past` | member | Upcoming: not ended, soonest first (filtered in SQL by audience/series access before limits). Past: ended or completed, newest first. Max 120 upcoming / 50 past. Returns `{ events, myPassSeriesIds, now }` with per-event `myRsvpStatus` scoped to the viewer. Triggers close-on-read (up to 5 due events). |
| `GET /events/by-slug/:slug` | member | `{ event, viewer: { canManage, canSeeAttendees, eventOnlyAccess? } }`. Exposes `seriesAccessMode` (`"open" \| "restricted" \| null`), `adhocFeeMode` (`per_person` \| `total`), and `settledShareSek` (`null` until closed with confirmed seats > 0). Returns `403 not_eligible` if restricted audience/series excludes the viewer before triggering close-on-read. |
| `GET /events/:id` | member | Same shape and eligibility check (before close-on-read). |
| `GET /series/by-slug/:slug/next` | member | Earliest event that is `scheduled`, RSVP window open, not ended. 404 when none (or draft). On restricted series, returns `403 not_eligible` for uninvited members unless they hold an active booking on that next event, and never triggers close-on-read when ineligible. |
| `PATCH /events/:id` | member + owner/captain/admin check | Only `title` and `location`. 409 `event_read_only` for past events. Full detail edits live in `PATCH /events/:id/details` (`rsvp/eventchange.ts`): `adhocFee` and `adhocFeeMode` are editable only while `status === "scheduled"`, `closedProcessedAt === null`, and `settledShareSek === null` (`total` mode is rejected on `series` events and requires `adhocFee >= 1`); closed edits return `event_closed`. |
| `POST /events` (S3.3, `#83`, E13) | member + `Idempotency-Key` | Creates a one-off. Body: `title, startsAt, endsAt, capacity` and optional `location, format, maxGuestsPerMember, rsvpCloseAt, adhocFee, adhocFeeMode ("per_person"\|"total", default "per_person"), allocationMode, eventScope ("club"\|"member"), audienceKind ("all"\|"series"\|"members"), audienceSeriesId, eligibleMemberIds`. In `total` mode, `adhocFee >= 1` is required. Club one-offs starting within 24h default to `instant` confirm: paid `per_person` club instant events start `closed` to reuse post-close charging/refills, whereas paid `total`-mode club events always start `scheduled` and charge at close once the roster denominator is known (D6). Member one-offs always confirm immediately and accept `adhocFee` / `adhocFeeMode` as display-only (settled outside BOLT HQ, never billed to the ledger). Fires `new_events` notifications to eligible active members (excluding organizer). 201 `{ event: { id, slug } }`. |
| `GET /events/oneoff/options` (S3.3, `#83`, E13) | member | `{ canSetFee, series, members, feeModes }` for the create form (audience picker, billing options, and `per_person` / `total` fee-mode labels with `club` / `member` hints). |
| `GET /events/:id/roster-link` (S8.3) | member + `canManageEvent` | `{ rosterAppUrl, url, textList, players }` for non-cancelled events; `url` is `null` when `rosterAppUrl` is unset. |

- `model.ts` `createEvent(ctx, input)` is the one way to insert an event (random slug, audit row, `publishOg`). S3.1/S3.2/S3.3 call it. Series events whose parent term is in `draft` are hidden from member reads (`GET /events`, `GET /events/:id`, `GET /events/by-slug/:slug`, `GET /series/by-slug/:slug/next`), RSVPs/attendees, `/e/:slug` and `/s/:slug` share links, OG KV publishing, and auto-close until the term moves out of `draft` (`open_for_passes` / `active` / `closed`). Admins still manage draft occurrences via `/series/:id/occurrences`.
- `cost-split.ts` (S13.1): pure `splitTotalCost(totalSek, attendees)` computes `ceil(totalSek / attendees)` (`0` when `attendees === 0`) with integer-only maths. At close (`rsvp/close.ts`), `settled_share_sek` is persisted for both club and member `total`-mode one-offs when confirmed seats > 0; post-close refills/claims/adds use `settledShareSek`.
- `rules.ts` is pure: `isReadOnly`, `isOpenForNext`, `canManageEvent`, `canSeeAttendees`, `ogSnapshot`.
- `audience.ts` (`#83`, S15.1): single shared access policy across feeds (`accessibleEventCondition` in SQL before `LIMIT`), detail, attendees, RSVP/post-close/claim, passes, reminders, and one-off targeting (`canAccessSeries`, `filterAccessibleSeries`, `canAccessEvent`, `resolveEventAudience`). Restricted series (`access_mode = 'restricted'`) allow active admins, live `series_captain`, `series_invited_member`, active `pass` holders, and (for that specific occurrence only) active `rsvp` holders; one-offs preserve `audience_kind` (`all` | `series` pass holders | `event_eligible_member`) plus organizer/admin access.
- `oneoff-routes.ts` is mounted inside `routes.ts`. `oneoff-rules.ts` holds `planOneoff` and `rsvpTier(event, isPrepaid)` (one-offs have no tier 1; wired into `src/worker/rsvp/`).
- `deps.ts`: `eventsDeps().publishOg` is wired to `createKvPublishOg` (`src/worker/share/og.ts`, S7.1). Writes `og:event:<slug>` JSON of public fields only (never creator or attendees) after commit. A failed publish is logged and never fails the write.

## Frontend (`src/app/routes/events/`)

- `/events` list (with `New Event` tonal button) and `/events/:slug` detail.
- `/events/new` (S3.3, `#83`, E13): carded create-a-one-off form with audience selector, member vs club billing, `< 24h` instant-confirm behaviour, and a fee-mode toggle (`Each attendee pays` vs `Split total cost`). In `total` mode the label switches to `Total cost (kr)` with scope-dependent helper text: `"Each attendee's share is billed through BOLT HQ when RSVPs close."` (club) or `"The split is shown for information. You collect the money outside the app."` (member).
- **Slots** (`slots.tsx`): `RsvpSlot`, `ShareSlot`, `OrganizerToolsSlot`, `AttendeesSlot`. Registrations live in `src/app/routes/events/routes.tsx`.
- `EventDetailPage`: renders `OrganizerToolsSlot` whenever `viewer.canManage` (including after `endsAt` so organizers can mark attendance, `#75`) and `AttendeesSlot` whenever `viewer.canSeeAttendees` (active members, A3). Restricted series events show an `Invite-Only` chip; `403 not_eligible` renders invite-only guidance with `Back to Events`. For `total`-mode events: before close shows `"Cost: {n} kr total, split among attendees"` (with no per-head estimate) and `"Billed via BOLT HQ when RSVPs close"` / `"Settled outside the app"`; after close (`settledShareSek !== null`) shows `"Each attendee pays {n} kr"` with `"{total} kr total · Billed via BOLT HQ"` / `"{total} kr total · Settled outside the app"`.

## Slot fillers

| Slot | Components |
|---|---|
| `RsvpSlot` | `RsvpPanel` (S4.2, `#87`, `#88`; shows `"Your share is set when RSVPs close."` while open for club `total`-mode events), `PostCloseRsvpPanel` (S4.4a), `ClaimSpotPanel` (S4.4b) |
| `ShareSlot` | `SharePanel` (S7.1) |
| `OrganizerToolsSlot` | `EventEditPanel` (S4.4c), `CapacityPanel` (S4.4b), `AttendancePanel` (S8.1), `RosterLinkPanel` (S8.3, closed events) |
