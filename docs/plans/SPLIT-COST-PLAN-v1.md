# Split-total-cost one-offs in BOLT HQ — Plan v1

Requirement doc for epic **E13**. Written from the interview with Ashok on 2026-12-18. Nothing here is implemented yet; `docs/STORIES.md` E13 carries the story contract.

Scenario that drove this: an organizer spends a fixed amount (e.g. 200 kr for a court) on a one-off event with a capacity (e.g. 15 spots) and wants the cost divided among whoever ends up attending — instead of today's fixed per-person fee.

## 0. How to use this plan (agents read this first)

- One story per PR, tests first, definition of done per `docs/STORIES.md` — the house rules in `AGENTS.md` apply unchanged.
- Money rules (`PLAN.md` §9, `docs/areas/ledger.md`): whole kronor, integers, append-only ledger, idempotency keys on every write. This plan adds no new money primitives.
- UI work must follow `docs/PWA_UI_Rules.md`.
- E2E specs must use deterministic seeding (never click-through-the-pairing-list setups).

## 1. Product decisions (from the interview, 2026-12-18)

- **D1 — Fee modes.** An event's cost is either `per_person` (today's behaviour: `adhocFee` is what each attendee pays) or `total` (`adhocFee` is the whole cost, split among attendees). `per_person` stays the default, so nothing changes for existing events.
- **D2 — Who bills.** The existing scope split carries over:
  - **Admin (club) one-offs in `total` mode bill through BOLT HQ:** each attendee's share is charged to their ledger at RSVP close.
  - **Member one-offs in `total` mode are display-only:** the app calculates and shows each attendee's share, but the money is settled outside the app, exactly like member-event fees today. The ledger is never touched.
- **D3 — Split basis.** The denominator is the **confirmed RSVP roster at RSVP close** (members + guests; each guest seat counts as one attendee, charged to its host). Attendance marking does **not** affect billing.
- **D4 — Rounding.** Each attendee pays `ceil(total / attendees)`. The surplus (`share × N − total`) is retained by the organizer (member events) or the club (admin events). No credits, no refunds of surplus. Example: 200 kr over 15 attendees → 14 kr each, 210 kr collected, 10 kr surplus. 200 kr over 8 → 25 kr each, no surplus.
- **D5 — Split finality.** The share is computed **once at close** and persisted on the event (`settled_share_sek`). Post-close changes never re-split:
  - a post-close added attendee (claim spot / organizer add) is charged the same settled share;
  - a late-cancelling attendee's charge is reversed **only** under the existing refill rule (reversed when the spot is refilled, kept when it is not);
  - the collected sum may therefore exceed the total cost (ceiling + unreversed late cancels + refills). Accepted.
- **D6 — Instant club events.** A paid club one-off in `total` mode never starts in the `closed` state (the `immediatePaidClub` trick is `per_person` only): RSVPs can confirm instantly, but charging happens at close processing, when the roster is known.
- **D7 — Capacity.** Unchanged; a 200 kr / 15-spot event is just `adhocFee: 200, adhocFeeMode: "total", capacity: 15`.

## 2. Data model — migration `0014_event_fee_mode.sql` (S13.0, integrator only)

- `event.adhoc_fee_mode text NOT NULL DEFAULT 'per_person'` with a check constraint in `('per_person', 'total')`.
- `event.settled_share_sek integer` (nullable). Set once at close for club one-offs in `total` mode; null everywhere else. Read-only afterwards.
- Drizzle: both columns on the `event` table in `db/schema/club.ts`; export the `AdhocFeeMode` type.
- No backfill. The default preserves every existing row's behaviour. `scripts/check-migrations.sh` must pass with `0014` in the chain.

## 3. Domain rules (pure, `src/worker/events/cost-split.ts`, S13.1)

```ts
export interface CostSplit {
  readonly attendees: number;     // confirmed member seats + confirmed guest seats
  readonly shareSek: number;      // ceil(total / attendees), 0 when attendees is 0
  readonly collectedSek: number;  // shareSek * attendees
  readonly surplusSek: number;    // collectedSek - total
}
export function splitTotalCost(totalSek: number, attendees: number): CostSplit;
```

- `attendees <= 0` → `{ shareSek: 0, collectedSek: 0, surplusSek: 0 }` (nobody confirmed → nobody charged).
- No floats anywhere: `Math.ceil` on integers only. Inputs are validated non-negative integers; invalid input throws (pure module, callers validate first).
- Property tests (reuse the existing fuzz seed helper): `collectedSek >= total` for every split with `attendees > 0`; `surplusSek < attendees`; `attendees === 1` → `shareSek === total`. Fixed cases: 200/15 → 14 (surplus 10), 200/8 → 25 (surplus 0), 200/1 → 200, 0 attendees → 0.

## 4. Create and edit rules (`src/worker/events/oneoff-rules.ts`, S13.2)

- `POST /events` accepts `adhocFeeMode` (`"per_person" | "total"`, optional, default `per_person`); add to `ALLOWED_KEYS`. In `total` mode `adhocFee` must be ≥ 1 (a total of 0 makes no sense — use a free event).
- Member one-offs may use `total` mode (display-only per D2). `planOneoff` otherwise unchanged.
- `GET /events/oneoff/options` returns the fee modes with the scope-dependent billing hint for the create form.
- `PATCH /events/:id/details`: `adhocFee` stays editable while the event is `scheduled` (existing rule). `adhocFeeMode` is editable only while `scheduled` **and** `settled_share_sek IS NULL`. After close, `event_read_only` (existing).
- Event serialization (`routes.ts`, `GET /events/by-slug/:slug` etc.) exposes `adhocFeeMode` and `settledShareSek` so the UI can render both states.

## 5. Billing at close and after (S13.2, `src/worker/rsvp/`)

In `close.ts` `chargeConfirmed`, when `e.kind === "admin_oneoff"` and `e.adhocFeeMode === "total"`:

1. Denominator = confirmed member seats + confirmed guest seats (`splitTotalCost(e.adhocFee, …)`).
2. Per confirmed member: charge `shareSek` (reason `adhoc`, key `close:{eventId}:{memberId}` — unchanged key shape).
3. Per confirmed guest: charge `shareSek` to the host (reason `guest`, key `close:{eventId}:guest:{guestId}` — unchanged shape).
4. Persist `settled_share_sek = shareSek` on the event row in the same transaction, before the charges, so replays of a failed close converge (same key + same amount → idempotent no-op).
5. Zero confirmed seats → no charges, `settled_share_sek` stays null (nothing to split).

- `refill.ts` and `organizer.ts` post-close paths: in `total` mode the charge and reversal amount is `e.settledShareSek` (never `adhocFee`). Late-cancel-not-refilled keeps the charge (D5).
- `member_oneoff` short-circuits before any of this, as today; `total` mode on a member event never reaches the ledger.
- Notification copy in `notifyParticipants` adapts when the charge is a share: "You were charged 14 kr for your share of {title}." Amounts come from `chargedByMember` as today.
- Idempotency note: a close replay must produce byte-identical charges, so the denominator is the roster **at first successful close**, not a recomputation — the persisted `settled_share_sek` makes every later amount stable.

DB tests (workers-pool against Postgres): split charge with 10 members + 2 guests (each guest's host pays 2 shares; total collected = 12 × share); close replay is a no-op; post-close claim spot charges the settled share; refill reverses the cancelled share and charges the refill the same share; late cancel without refill keeps the charge; a member `total` event bills nobody; a `total`-mode club event created < 24 h out starts `scheduled` (not `closed`) and charges at close; a `per_person` event is byte-for-byte unchanged (regression).

## 6. UI (S13.3)

- **Create form (`/events/new`):** fee input gains a mode toggle — *Each attendee pays* (`per_person`) vs *Split total cost* (`total`). Scope-dependent helper text: member scope "The split is shown for information. You collect the money outside the app."; admin scope "Each attendee's share is billed through BOLT HQ when RSVPs close." In `total` mode the fee label reads "Total cost (kr)".
- **Event detail (`EventDetailPage` + slots):** `total` mode before close shows "Cost: 200 kr total, split among attendees" — **no per-head estimate** (any estimate before close can only mislead, since the share grows as headcount drops). After close (or on a settled event) it shows "Each attendee pays 14 kr". Member events keep the "settled outside the app" framing.
- **RSVP panel (`RsvpPanel`):** club `total` events show "Your share is set when RSVPs close." No price is shown before close.
- All copy follows `docs/PWA_UI_Rules.md` (touch targets, tonal buttons, empty states). Testing Library tests assert every copy string above exactly.

## 7. Stories (epic E13 — split-total-cost one-offs)

Pasted into `docs/STORIES.md` (the copy there is the contract; this section is the source). Dependency chain:

```
S13.0 contract (integrator)
  → S13.1 cost-split domain (pure)
  → S13.2 worker billing + API
       → S13.3 UI
            → S13.4 E2E + docs
```

## 8. Out of scope (v1)

- Re-splitting when headcount changes after close (D5 forbids it; revisit only if it bites).
- Refunding or distributing the surplus.
- Splitting by attendance instead of RSVP roster (D3; reconsider only if late cancels become a fairness complaint).
- `total` mode on series events — one-offs only. Series billing (passes, term fees) is untouched.
- Live per-head estimates before close.
