# BOLT Booking, Waitlist and Roster Redesign
## Implementation plan and agent handoff

**Status** · Ready for implementation planning handoff  
**Delivery structure** · 3 independent releases, 10 implementation stories, 21 acceptance checks  
**Priority** · Complete and stabilize Release A before expanding the product.

### Reference documents

- [Design v3 — Booking rules and captain tools](./BOLT-booking-design-v3.md)
- [Delivery and acceptance checklist v3](./BOLT-delivery-checks-v3.md)
- [Interactive walkthrough — nine UX scenarios](./BOLT-booking-walkthrough.html)
- [Design council findings](./BOLT-council-v3.md)

The decisions below supersede conflicting recommendations in earlier documents, including v1 and its appendices.

---

# 1. Product contract

Every agent must understand these rules before starting. Individual implementation stories cannot reinterpret them.

## 1.1 Booking lifecycle

| Situation | Required behavior |
|---|---|
| Before RSVP closes | Free cancellation. Preserve existing instant and tiered allocation behavior. |
| At RSVP close | Complete allocation exactly once. Charge confirmed, uncovered seats. |
| After close, before start | Offer vacancies to all eligible waiting players. First valid claim wins. |
| New player, vacancy, no eligible waiters | Allow an explicitly priced self-join until start. |
| New player, eligible waiters | Allow joining the waitlist. Never bypass it through ordinary self-service. |
| Late cancellation | Retain the original charge. Record Late Cancelled. |
| Replacement found | Original charge remains. Replacement pays their own applicable fee. |
| Pass holder cancels late | Record Late Cancelled. No additional personal charge. |
| Guest cancels late | Retain the applicable guest charge against the payer. |
| Event starts | Expire offers and close self-service booking and cancellation. |
| No-show | Attendance classification only. No financial adjustment. |
| Organizer reduces headcount | Reverse applicable current charges and reduce capacity. |
| Club cancels event | Apply existing whole-event cancellation and reversal rules. |
| Qualifying club change | Preserve the existing free-cancellation window and applicable reversals. |

These rules apply across **all paid club events**, regardless of series access mode.

Free events and member-organized events retain their existing behavior.

## 1.2 Non-negotiable invariants

1. **A free action can never become a paid action.**
2. A waitlisted player cannot incur a charge through automatic post-close promotion.
3. A confirmed playing seat must have an applicable charge or valid coverage.
4. A late cancellation never creates a second penalty charge.
5. Returning to the same seat cannot duplicate a retained fee.
6. Replacing someone never reverses their retained fee.
7. A correction cannot accidentally reverse another person's charge.
8. No action may exceed capacity without explicit approval of the resulting capacity.
9. Repeating an operation must produce one financial outcome.
10. Access restrictions must be enforced by the server.
11. Historical financial records and issued receipts remain intact.
12. An attendee's Late Cancelled history survives subsequent booking changes.

## 1.3 Confirmed product decisions

The following choices are settled.

- **Late joins** — eligible players can join an available paid event until start when there is no eligible queue.
- **Captain override** — a captain may add a different consenting entrant ahead of outstanding offers after an explicit warning identifying the affected players. A waiting player must personally claim before start.
- **Existing commitments** — already-booked dates retain their previous policy through completion. Apply protection to the entire event.
- **Release independence** — invite-only access and independent guest entry remain separate capabilities.
- **Guest coverage** — a member's pass covers their own seat only.
- **Captain authority** — captains may legitimately reduce headcount for themselves or their own guests, with an audit trail.
- **Pass revocation** — preserve the existing downgrade behavior, with improved disclosure and safeguards.

## 1.4 Deliberate exclusions

Agents must not introduce these without a separately approved product decision.

- A replacement booking engine.
- A replacement ledger.
- Configurable cancellation policies per event.
- Cancellation penalty points or public reliability scores.
- Sequential waitlist offers, timers or reservations.
- Guest accounts or an approval inbox.
- A generic permissions framework.
- A new pricing, quoting or payment service.
- A redesign of pass sales or discounts.

---

# 2. Delivery structure and engineering contract

## 2.1 Master task list

| Story | Deliverable | Depends on | Acceptance checks | Status |
|---|---|---|---|---|
| S14.0 | Booking contracts, compatibility and rollout foundation | — | A01 | ☐ |
| S14.1 | Allocation, financial lifecycle and pass correctness | S14.0 | A03, A07–A10 | ☐ |
| S14.2 | Waitlist, claims and safe booking actions | S14.1 | A04–A06 | ☐ |
| S14.3 | Organizer roster and capacity controls | S14.2 | A11 | ☐ |
| S14.4 | Member booking experience and History | S14.0 | A02, A12 | ☐ |
| **Gate A** | **Integrated paid booking release** | **All S14 stories** | **12/12** | ☐ |
| S15.1 | Invite-only permissions and visibility | Gate A | B01, B04 | ☐ |
| S15.2 | Invite management and single-event access | S15.1 | B02, B03 | ☐ |
| **Gate B** | **Invite-only release** | **All S15 stories** | **4/4** | ☐ |
| S16.1 | Independent guest storage and compatibility | Gate A | C01, C05 | ☐ |
| S16.2 | Court-side entry and attendance workflow | S16.1 | C02, C03 | ☐ |
| S16.3 | Guest financial lifecycle, privacy and History | S16.2 | C04 | ☐ |
| **Gate C** | **Court-side entry release** | **All S16 stories** | **5/5** | ☐ |

### Recommended execution order

```text
S14.0  Contracts and rollout
  │
  ├── S14.1 ── S14.2 ── S14.3
  │
  └── S14.4  Member experience
             │
          GATE A
             │
       ┌─────┴─────┐
       │           │
    S15.1       S16.1
       │           │
    S15.2       S16.2
       │           │
    GATE B      S16.3
                   │
                GATE C
```

B and C are technically independent after A. Deliver them sequentially by default because they share organizer and event surfaces.

**Do not assign ten agents simultaneously.** Use one integrator, one backend implementation agent and one frontend implementation agent during A. Assign an independent reviewer at each release gate.

## 2.2 Repository safety and ownership

Before implementation begins, the integrator must:

- Preserve every pre-existing uncommitted file, including deleted and untracked files.
- Use isolated, clean worktrees based on the integration branch.
- Never stash, reset, restore, stage or overwrite the user's existing changes.
- Reconcile overlapping changes through the integration process.
- Register the stories in `docs/STORIES.md` with dependencies and enforceable `Owns` paths.
- Place the approved design and acceptance checklist in version-controlled project documentation with portable links.
- Follow the repository's existing story, migration, ownership and test-first conventions.

One story owns one implementation PR. Shared contract changes and migrations go through the integrator.

## 2.3 Shared technical contract

Establish these conventions once in S14.0. All subsequent stories consume them.

| Concern | Implementation requirement |
|---|---|
| Policy selection | Resolve paid club policy independently of personal pass coverage. Preserve protected event terms. |
| Time | Server-authoritative UTC comparisons using the injected clock. Display Stockholm local time. |
| Boundaries | Before close means `now < closesAt`. Claims require `now < startsAt`. |
| Money | Whole kronor. Append-only ledger. Existing reversal and receipt mechanisms. |
| Seat identity | Member by event and member ID. Guest by persistent guest ID. |
| Late history | Persistent first-late fact independent of current RSVP status. |
| Financial attribution | Identify the charge belonging to the current confirmation, including whether it reused an earlier retained fee. |
| Offer identity | Fresh identifier for each newly issued offer. Stable through retries of that offer. |
| Concurrency | Existing transactional locking. Acquire series before event when both are involved. |
| Retry safety | Durable action identity and recoverable outcome recorded within the business transaction. |
| Notifications | Existing notification infrastructure and preferences. Deduplicate by actual business operation. |
| Authorization | Revalidate actor, target, eligibility and consequences inside the write transaction. |

### API changes

Extend the existing RSVP, claim, organizer and capacity endpoints. Avoid introducing parallel endpoints where existing actions can express the intent.

The authoritative booking response must supply enough information to render:

- Current policy and booking state.
- Available actions.
- Relevant member and guest seat IDs.
- Applicable fee, coverage and financial consequence.
- Deadline and applicable cancellation exception.
- Current offer identity.
- Expected capacity and displaced players where relevant.

Every consequential write must identify the intended action, affected seats and expected material consequences.

| Server outcome | Client behavior |
|---|---|
| Successful operation | Refresh authoritative booking and balance state. |
| `409 stale_action` | Refresh and require a new choice for changed consequences. |
| `409 refresh_required` | Update the outdated client before allowing the action. |
| `409 event_not_settled` | Explain that a price has not been established. Block paid entry. |
| Lost response | Recover the original operation using the same idempotency key. |
| Authorization lost | Remove inaccessible actions and return the user to an accessible screen. |

A retry that already succeeded must resolve its original result before applying current deadline checks. Reject reuse of an action key with a different payload.

---

# 3. Release A — Paid club bookings

**Objective** — Everyone understands when they are committing, what they owe, and what happens if they cancel.

Release A is one coordinated member-facing release. Its stories may merge behind a temporary rollout gate, but incomplete financial and UI behavior must never become active independently.

## ☐ S14.0 — Contracts, compatibility and rollout foundation

**Owner** · Integrator / senior backend agent  
**Acceptance** · A01

### Implement

- Establish the shared policy resolver, action contracts and common test fixtures.
- Identify all booking, cancellation, promotion, refund, capacity and pass mutation paths.
- Introduce the minimum additive schema changes required for late history, offer identity, financial attribution and reliable retries.
- Inventory existing paid events, commitments, offers, historical late cancellations and communicated pass obligations.
- Establish a single temporary activation mechanism.
- Where required, snapshot protected events under a short booking-write fence at activation.
- Ensure old clients cannot submit financial actions under newly changed terms.

### Definition of done

- [ ] Every booking mutation path is listed with its owning story.
- [ ] Existing events can be classified deterministically.
- [ ] A protected event keeps its old rules for all participants through completion.
- [ ] A new-policy event consistently follows the new rules.
- [ ] Database changes work with the previous application version.
- [ ] A stale client cannot create a financial commitment under different terms.
- [ ] A rollback procedure has been rehearsed without restoring or deleting financial history.

### Mandatory tests

- Clean deployment with zero existing bookings.
- Deployment with an already-booked event, waiting players and previous cancellation obligations.
- Booking attempted during policy activation.
- Event rescheduled across the activation date.
- Old application writing against the expanded schema.
- Cached PWA attempting an obsolete paid action.

**Pitfall** — Do not calculate grandfathering dynamically from event dates or current RSVP counts. A protected event remains protected even if everyone subsequently cancels.

Do not reserve a migration number from the old v1 document. Allocate the next available migration through the existing chain.

---

## ☐ S14.1 — Allocation, money, cancellations and passes

**Owner** · Backend financial-domain agent  
**Depends on** · S14.0  
**Acceptance** · A03, A07, A08, A09, A10

### Implement

Preserve the current allocation engine and ledger. Change the financial consequences of booking transitions.

- Retain instant pre-close filling and tiered close allocation.
- Resolve overdue allocation exactly once before consequential changes.
- Freeze total-mode prices at close using the existing whole-krona rounding rule.
- Keep paid fixed-price events created inside the former promotion cutoff usable immediately.
- Retain applicable charges after late cancellation.
- Remove replacement-triggered reversals from every new-policy paid confirmation path while preserving shared charging functions.
- Preserve late history and applicable retained fees across re-entry.
- Limit ordinary reversals to charges attributable to the affected current confirmation.
- Preserve whole-event cancellation and qualifying event-change exceptions.
- Validate live pass coverage against the series and original close.
- Protect existing commitments from fee increases, changed fee basis, paid/free transitions and earlier deadlines.
- Apply those protections to individual event edits and recurrence edits.
- Preserve pass revocation behavior with an accurate preview, member disclosure and notification.

### Definition of done

- [ ] Allocation produces the same result regardless of whether cron or a request closes the event.
- [ ] Every confirmed, uncovered seat has exactly one applicable financial obligation.
- [ ] A replacement never triggers a late-cancellation reversal.
- [ ] Returning to a retained seat creates no duplicate charge.
- [ ] Later cancellation or correction of a return cannot reverse its earlier retained fee.
- [ ] Guest and member reversals are independently attributable.
- [ ] A pass cannot accidentally provide free entry outside its coverage.
- [ ] Revocation cannot retroactively charge the same session twice.
- [ ] Existing issued receipts remain immutable and review flags remain correct.
- [ ] Historical ledger outcomes are unchanged.

### Mandatory financial scenarios

| Scenario | Expected result |
|---|---|
| Anders cancels before close | 0 kr |
| Anders cancels late | Original 85 kr remains |
| Johan replaces Anders | Anders 85 kr, Johan 85 kr |
| Erik cancels late with a pass | 0 kr additional, Late Cancelled recorded |
| Erik and Anders cancel in either order | Identical financial outcome |
| Roster returns to 7/8 or 8/8 | Identical original obligations |
| Anders returns, waits and claims again | Original 85 kr applies once |
| Captain removes Anders' return as a correction | Earlier retained 85 kr remains |
| Covered host cancels with a confirmed guest | Only applicable guest fee remains |
| Previously cancelled Ravi and waiting Lina | Later host reversal affects neither incorrectly |
| 200 kr split across 15 confirmed seats | Frozen share of 14 kr |
| Empty total-mode event at close | No invented zero price. Paid entry blocked |
| Pass bought exactly at close | No retroactive coverage |
| Pass revoked immediately before close | Existing downgrade rule and prompt disclosure |
| Pass revoked after overdue close | Resolve close first, recalculate actual consequences |
| Partially waived charge | Admin review without crediting forgiven debt |
| No-show | No ledger change |

Repeat replacement tests through claims, direct joins, organizer additions and capacity changes.

**Pitfalls**

- Never use broad member-wide charge reversal for a seat-specific cancellation.
- Never infer fee liability solely from mutable RSVP status.
- Never remove the entire refill module if shared charging behavior still depends on it.
- Never silently recalculate a settled split when roster size changes.

---

## ☐ S14.2 — Waitlist, offer claims and consequential action safety

**Owner** · Backend RSVP agent  
**Depends on** · S14.1  
**Acceptance** · A04, A05, A06

### Implement

Create one shared offer reconciliation function used after every relevant paid-event roster change.

A vacancy must be reconciled after:

- Member or linked guest cancellation.
- Organizer removal or correction.
- Capacity increase or reduction.
- Membership exit.
- Successful claim or direct addition.
- Changes to an eligible guest's host status.

After close and before start, offer genuine vacancies to all eligible waiting seats. An offer reserves nothing.

A linked self-service guest requires a confirmed host. After the host claims, recalculate the guest's eligibility. Guest confirmation requires its own claim.

Distinguish direct join, joining the waitlist, leaving, claiming, editing guests and cancelling in the write contract.

### Definition of done

- [ ] No automatic post-close paid promotion remains on a new-policy event.
- [ ] Every eligible waiter can see and accept an available offer.
- [ ] Direct self-join respects an existing eligible queue.
- [ ] An unsuccessful claimant remains waiting without a new charge.
- [ ] Full events withdraw outstanding offers and notify affected users.
- [ ] Reissued offers receive fresh identities.
- [ ] Offers expire at event start.
- [ ] Leaving or ignoring an offer is free.
- [ ] Notifications are deduplicated and respect preferences.
- [ ] Stale or repeated actions cannot create unintended commitments.

### Mandatory concurrency tests

Run against real PostgreSQL transactions using independently executing requests.

| Race | Required outcome |
|---|---|
| Three claimants, one vacancy | One winner, one applicable charge |
| Three claimants, two vacancies | Two winners, two applicable charges |
| Join Waitlist while vacancy opens | Waiting or optional offer, no charge |
| Leave Waitlist after second-device claim | Confirmed seat remains |
| Guest edit after host cancellation | Booking stays cancelled |
| Pass coverage changes during claim | Updated price requires consent |
| Old offer reused after withdrawal and reissue | Old claim rejected |
| Claim races captain addition | Capacity respected, no unauthorized charge |
| Claim at 17:59, response lost, retry after 18:00 | Original committed result recovered |
| Event start races offer dispatch | No actionable expired offer |

Also exercise vacancies at 10:00 and 17:59 for an 18:00 event.

**Pitfall** — The existing HTTP idempotency cache alone does not close the gap between a committed database operation and a lost cached response. Persist recoverable operation identity with the transaction.

---

## ☐ S14.3 — Captain roster, removals and capacity

**Owner** · Organizer full-stack agent  
**Depends on** · S14.2  
**Acceptance** · A11

### Implement

Repair the existing member picker against the real directory response. Retain the existing organizer surfaces.

For confirmed post-close removals, present two ordinary choices.

| Action | Result |
|---|---|
| **Player Cancelled** | Apply the member's normal cancellation consequences. Offer a genuine vacancy before start. |
| **Reduce Headcount** | Reverse applicable current charges and reduce capacity to remaining confirmed seats. |

For pre-close, waiting and requested seats, use simple removal with accurate consequences.

Provide a separate admin correction action on a verifiable mistaken entry within the existing edit window.

Before any consequential action, show affected players and guests, payer, charge changes, final capacity and offers being withdrawn.

Allow a captain to explicitly add a different consenting player ahead of outstanding offers. Require the exact displacement warning. Never use ordinary Add Member to confirm a waiting player before start.

### Definition of done

- [ ] The actual member directory works without nonexistent response fields.
- [ ] Captain authorization is scoped to the relevant event.
- [ ] Captain self-removal and guest reduction work.
- [ ] Reducing a 10/12 roster by one produces 9/9.
- [ ] The last remaining seat cannot be reduced to zero.
- [ ] No automatic capacity increase occurs.
- [ ] Stale capacity, financial or displacement approval requires renewed confirmation.
- [ ] Independent waiting offers remain available when genuine vacancies remain.
- [ ] Admin corrections affect only the mistaken entry.
- [ ] Audit records explain actor, beneficiary, reason, capacity and financial effects.

### Mandatory tests

- Captain removes themselves for either reason.
- Captain removes their own confirmed guest.
- Remove a waiting player without issuing a reversal.
- Reduce headcount with several unused places.
- Reduce headcount affecting linked guests.
- Override displacing outstanding member and guest offers.
- Two organizers act on the same roster simultaneously.
- Correction creates a pre-start vacancy.
- Organizer attempts to bypass the queue for an existing waiter.
- Organizer records an actual waiting player after start within the existing edit window.

**Pitfall** — Never let an organizer approve one consequence and commit another because the roster changed between opening the sheet and submitting it.

---

## ☐ S14.4 — Member RSVP experience, History and communication

**Owner** · Frontend / UX agent  
**Depends on** · S14.0, integration against S14.1–S14.3  
**Acceptance** · A02, A12

### Implement

Consolidate booking and claim behavior into one authoritative RSVP card.

Remove competing state ownership between booking panels. Show one clear primary action, relevant secondary actions and the actual financial consequence.

| State | Primary experience |
|---|---|
| Available | Price or pass coverage, deadline, Join |
| Requested | Price if confirmed, allocation timing, Cancel Request |
| Confirmed | Booking status, coverage or fee, cancellation action |
| Waiting | Explain that claiming is required, Leave Waitlist |
| Offered | Exact consequence, Claim Spot, Leave Waitlist |
| Claim lost | Explain outcome, preserve waiting controls |
| Late cancellation | Destructive confirmation with exact consequences |
| Returned | Explain original fee and absence of an additional charge |
| Expired | Clear final state without obsolete buttons |
| Uncertain network result | Checking your booking, recover original action |

Route paid shortcuts from Home, Inbox, push notifications, shared links and authentication continuations into the event without changing the booking.

Update History, member-facing settings, help, notification wording and relevant terminology.

### Required copy examples

**Paid cancellation**

> Your 85 kr charge stays even if someone takes your spot. Cancelling gives another player a chance to join.

**Pass-covered cancellation**

> This will be marked Late Cancelled. Cancelling gives another player a chance to join.

**Covered member with guests**

> You and Ravi will be marked Late Cancelled. Ravi’s 85 kr charge stays. Lina will leave the waitlist.

**Lost claim**

> Spot taken. You’re still waiting. No new charge.

**Returning member**

> Your original 85 kr charge still applies. No new charge.

Use the actual amounts, people and applicable exceptions. Avoid irrelevant refund explanations for covered seats.

### Definition of done

- [ ] Every booking state has an understandable screen and valid next action.
- [ ] Long names, multiple guests and variable financial outcomes remain readable.
- [ ] Paid shortcuts never mutate a booking.
- [ ] Sign-in continuation preserves existing guests.
- [ ] Individual guest claims and cancellations work.
- [ ] Foregrounding, deadline crossing and completed actions refresh authoritative state.
- [ ] Lost responses never invite accidental duplicate purchases.
- [ ] Late Cancelled is visible to the player and organizers.
- [ ] Ordinary attendees see Not Going for a cancelled player.
- [ ] Late cancellation counts once per event and can coexist with subsequent attendance.
- [ ] No Show remains separate.
- [ ] Future confirmations do not inflate attendance statistics.

### Mandatory UX tests

- 320 px and 375 × 667 mobile layouts.
- Desktop, iPhone and Android Playwright projects.
- Long player and guest names.
- Keyboard-only navigation and focus return.
- Screen-reader announcements for changing booking outcomes.
- 44 px interaction targets and safe-area behavior.
- Slow connection, double tap, background and foreground recovery.
- Cancel with confirmed and waiting guests together.
- Qualifying free-cancellation window replacing the normal fee warning.
- Push disabled while an offer remains available in the event.
- Free-event shortcuts retaining existing behavior.

Follow `docs/PWA_UI_Rules.md`. Use a single sheet at a time, existing design components and visible financial consequences.

**Pitfall** — A polished confirmation dialog cannot make an unsafe mutation safe. The server must enforce everything the member sees.

---

# 4. Releases B and C

## Release B — Invite-only series

**Objective** — Restrict recurring participation without introducing another booking or pricing system.

## ☐ S15.1 — Series access policy and visibility

**Owner** · Backend authorization agent  
**Depends on** · Gate A  
**Acceptance** · B01, B04

### Implement

Add an access mode to the series and a single invitation relationship.

Use one shared access evaluation across feeds, event detail, attendee lists, RSVP actions, claims, reminders, pass purchases and organizer operations.

### Access matrix for invite-only series

| Person | View eligible dates | Play | Buy pass | Manage invitations |
|---|---:|---:|---:|---:|
| Active administrator | Yes | Yes | Yes | Yes |
| Assigned active captain | Yes | Yes | Yes | Yes |
| Invited active member | Yes | Yes | Yes | No |
| Active series pass holder | Yes | Yes | Existing pass rules | No |
| Event-only participant | Own date | Own date | No | No |
| Uninvited active member | No | No | No | No |
| Inactive member | No | No | No | No |

Only administrators change the series access mode.

Deliberate administrator pass grants may confer access. Existing returning-rate eligibility remains independent.

Preserve public published-event previews without private names. Keep drafts inaccessible.

### Definition of done

- [ ] All permission checks use the same underlying policy.
- [ ] Direct API calls cannot bypass access restrictions.
- [ ] Restricted dates are filtered before pagination and limits.
- [ ] Unauthorized requests cannot trigger targeted allocation or other side effects.
- [ ] Pass access is evaluated dynamically.
- [ ] An active booking grants access only to its own occurrence.
- [ ] Existing member-organized one-off audiences remain protected.
- [ ] A forged one-off request cannot target an unauthorized series.
- [ ] Existing open series retain their behavior after migration.

### Mandatory tests

Run the complete access matrix against list, detail, attendees, booking, claim, purchase, grant, notifications and direct-link paths.

Include revoked invitations, expired passes, removed captains, deactivated accounts and guessed event IDs.

**Pitfall** — Hiding an event in the frontend provides no protection against direct requests.

---

## ☐ S15.2 — Invited Players and single-event participation

**Owner** · Series management full-stack agent  
**Depends on** · S15.1  
**Acceptance** · B02, B03

### Implement

- Add the administrator's Open / Invite-Only selection.
- Provide **Invited Players** to administrators and assigned captains.
- Display automatic pass access separately from editable invitations.
- Explain that adding someone grants access without sending a message.
- Confirm removal with the actual retained pass and booking consequences.
- Save discrete invitation additions and removals.
- Provide **This Event Only** through the existing captain Add Member flow.
- Apply ordinary tiered allocation, prices, capacity and cancellation rules.
- Default new restricted series to zero self-service guests.
- Preserve existing occurrence guest limits when changing access mode.
- Clone access mode and active invitations into a new term. Require fresh captain assignments.

### Definition of done

- [ ] Two captains editing different invitations cannot overwrite each other's changes.
- [ ] Existing inactive invitations survive unrelated edits.
- [ ] Removing an invitation preserves active passes and current bookings.
- [ ] Event-only participants gain no additional series or pass rights.
- [ ] Cancellation warns when it will remove the last access reason.
- [ ] Losing access redirects to Events with a clear explanation.
- [ ] History and financial records remain available.
- [ ] Cloning, deletion, export and erasure handle invitation data correctly.

### Mandatory tests

- Remove an invite with and without future bookings.
- Remove an invite while a pass remains active.
- Concurrent invitation edits.
- An event-only player attempts another date or pass purchase.
- An event-only player cancels their final booking.
- Clone a series containing active and inactive invitees.
- Change a live series with existing guests to Invite-Only.

**Pitfall** — Do not copy invitations into every occurrence or automatically grant permanent series membership through one-date participation.

---

## Release C — Court-side entry

**Objective** — Allow captains to record the people who actually played and charge the agreed payer, including a guest whose payer did not attend.

This is the only release requiring independent guest ownership.

## ☐ S16.1 — Independent guest storage and migration

**Owner** · Database / backend agent  
**Depends on** · Gate A  
**Acceptance** · C01, C05

### Implement

Give each guest a direct event reference and payer reference. Make the existing RSVP relationship optional while enforcing consistency when it exists.

Preserve two understandable behaviors.

| Guest type | Booking relationship |
|---|---|
| Self-service guest | Linked to the member's RSVP and eligibility |
| Organizer-entered guest | Independent confirmed seat with a named payer |

Update every consumer of guest participation, including capacity, roster, draw, attendance, financial calculations and History.

### Required migration sequence

1. Introduce nullable compatible fields.
2. Deploy compatible readers and writers.
3. Confirm obsolete writers have retired.
4. Backfill existing guests and reconcile totals.
5. Enforce consistency constraints.
6. Enable independent guest creation only after all consumers support it.

### Definition of done

- [ ] Every migrated guest resolves to the correct event and payer.
- [ ] Existing guest counts, charges and attendance remain unchanged.
- [ ] A payer can be absent without requiring a fabricated RSVP.
- [ ] Independent guests count once everywhere.
- [ ] Host cancellation never removes an independent guest.
- [ ] Independent guests never enter an unclaimable waitlist.
- [ ] Unsafe capacity reductions are rejected until the independent seat is resolved.
- [ ] Old-client removal requests cannot accidentally delete independent guests.
- [ ] A populated upgrade and compatible rollback have been demonstrated.

### Mandatory tests

Use populated fixtures containing cancelled guests, waiting guests, confirmed guests, completed events, issued receipts, erased accounts and existing attendance records.

Compare pre-migration and post-migration counts and financial totals.

**Pitfall** — Changing the guest table is only part of this story. Any remaining roster calculation that assumes every guest has a host RSVP can silently lose a player.

---

## ☐ S16.2 — Court-side Add Player and attendance

**Owner** · Organizer full-stack agent  
**Depends on** · S16.1  
**Acceptance** · C02, C03

### Implement

Reuse one Add Player sheet from both the roster and Attendance.

- Before close, offer member entry.
- After close, allow independent guest entry.
- Require an active named payer and agreed payment responsibility.
- Display guest, payer, immediate fee and final capacity before confirmation.
- Permit recorded organizer guest entry beyond the self-service guest limit.
- Require explicit capacity approval when full.
- Record actual waiting participants after start without issuing offers.
- Preserve attendance edits by seat ID above the sheet transition.
- Save roster and financial changes immediately, independently of unsaved roll-call marks.

### Organizer authority

| Operation | Captain | Administrator |
|---|---|---|
| Add eligible participant | Through seven days after event end | Any non-cancelled date |
| Ordinary removal | Until event end | Until event end |
| Correct a verifiable erroneous entry | Refer to administrator | Allowed after end |
| Add to closed term | Within captain window, with warning | With warning |
| Add to cancelled event | Never | Never |

### Definition of done

- [ ] Adding a guest with an absent payer works.
- [ ] Adding a guest with a playing payer works.
- [ ] A full 8/8 roster explicitly offers **Raise to 9 & Add**.
- [ ] Two competing approvals for nine cannot silently create ten seats.
- [ ] Lost-response retries create one guest, one applicable charge, one notice and one capacity adjustment.
- [ ] Replaying an original addition after correction cannot recreate it.
- [ ] Two intentionally entered guests with the same first name remain possible.
- [ ] Unsaved no-show and attendance marks survive Back, errors and successful additions.
- [ ] Captain time limits are enforced server-side.

### Mandatory tests

- Two captains approve the same capacity increase.
- Network interruption immediately after commit.
- Retry after correction.
- Add a second intentional same-name guest.
- Record a formerly waiting player after start.
- Attempt entry immediately before and after the seven-day boundary.
- Add from Attendance while several marks are unsaved.
- Submit an old attendance request after the roster changed.

**Pitfall** — Guest names are not identifiers. Use durable operation and seat identities.

---

## ☐ S16.3 — Guest financial lifecycle, notifications and privacy

**Owner** · Financial / privacy full-stack agent  
**Depends on** · S16.2  
**Acceptance** · C04

### Implement

- Notify the payer immediately after organizer entry.
- Include who acted, the guest, applicable amount and a live correction contact.
- Show payer-owned guest participation in History even when the payer has no RSVP.
- Preserve restricted roster privacy.
- Support qualifying event-change cancellation rights for an absent payer.
- Allow documented timely cancellation requests to be honored through administrator correction when processed late.
- Correct a mistaken payer by reversing the precise erroneous entry and recording the correct one.
- Restore a related capacity increase only when attributable and still safe.
- Apply event cancellation and receipt-review behavior consistently.
- Update export, erasure, deactivation, audit and cached response handling.

### Definition of done

- [ ] Guest-only payers can understand their financial obligation.
- [ ] Guest-only payers gain no unrelated event or series access.
- [ ] Incorrect charges can be corrected without changing unrelated entries.
- [ ] Whole-event cancellation includes independent guest charges.
- [ ] Existing receipt and financial-retention rules remain intact.
- [ ] New guest first-name visibility is disclosed to the organizer.
- [ ] Historical private guest information remains masked.
- [ ] Audit and idempotency records avoid unnecessary personal information.
- [ ] Erased recipients receive no subsequent guest notifications or new charges.
- [ ] Guest-only data is included in privacy exports and applicable erasure operations.

### Mandatory tests

- Guest payer loses series access.
- Guest payer never had series access.
- Event venue changes with an absent payer.
- Timely cancellation request processed after the deadline.
- Wrong payer with an existing receipt.
- Whole-event cancellation.
- Deactivation between opening and submitting Add Player.
- Erasure followed by notification replay.
- Cached attendance replay after guest correction.

**Pitfall** — A financial relationship must not implicitly grant roster visibility or require continued series access.

---

# 5. Verification, release gates and handoff

## 5.1 Definition of done for every implementation story

A story is complete only when all applicable items are satisfied.

### Engineering

- [ ] Acceptance tests committed first and demonstrated failing.
- [ ] Implementation makes those tests pass.
- [ ] Existing relevant tests remain green.
- [ ] All changed writes enforce authorization and retry safety.
- [ ] No unrelated refactoring or dependency changes.
- [ ] No production fake or temporary mock remains in active wiring.
- [ ] Database changes follow the integrator's migration sequence.
- [ ] Ownership checks pass.
- [ ] Relevant area documentation is updated.
- [ ] Acceptance IDs are linked to test and PR evidence.

### Required commands

```bash
npm run typecheck
npm run lint
npm test
npm run build
npm run test:e2e
bash scripts/ci/check-migrations.sh db/migrations
bash scripts/ci/test/run.sh
```

Run the affected projects during individual development. The integrator runs the complete suite at every release gate.

Database concurrency and upgrade tests must use real PostgreSQL. Mocked database tests cannot establish transaction correctness.

### UX

- [ ] Tested at mobile and desktop widths.
- [ ] Loading, empty, permission-denied and failure states exist.
- [ ] Double taps, stale screens and lost connectivity have been exercised.
- [ ] Money and cancellation outcomes appear before commitment.
- [ ] Keyboard, screen reader and focus handling are verified.
- [ ] Existing PWA conventions are followed.
- [ ] No stale or contradictory wording remains on related screens.

## 5.2 Mandatory integrated regression suite

The integrator owns this suite across stories.

| Dimension | Required coverage |
|---|---|
| Event | Paid tiered series, paid instant series, fixed-price one-off, split-cost one-off, free club event, member-run event |
| Time | Before close, exact close, overdue close, after close, immediately before start, exact start, after start, after end |
| Participant | Covered member, drop-in member, linked guest, waiting guest, returning cancelled player |
| Capacity | Empty, one vacancy, multiple vacancies, full, reduced, raised |
| Actor | Member, assigned captain, unrelated captain, administrator, inactive member |
| Money | Unpaid, paid, partially waived, reversed, receipted, pass-covered |
| Client | Current, cached older version, offline recovery, two devices |
| Access | Open, invited, pass-only, event-only, unauthorized |
| Migration | Empty database, populated database, compatible old writer, rollback |

Use shared parameterized fixtures for boundary coverage. Reserve full end-to-end flows for meaningful combinations.

### Financial reconciliation assertions

After every financial integration scenario, verify:

- Exact ledger entries and amounts.
- Correct payer.
- Correct member or guest attribution.
- Expected reversals and their original charge references.
- Expected outstanding balance.
- Unchanged unrelated balances.
- Unchanged issued receipt contents.
- Correct capacity, RSVP state and late history.
- Expected notification count.

An HTTP success response alone is insufficient evidence.

## 5.3 Independent adversarial review

Before each release, assign a reviewer who did not implement the affected domain.

The reviewer must attempt to demonstrate:

1. A player being charged without the necessary commitment.
2. A player participating without applicable payment or coverage.
3. A duplicate charge caused by retry or concurrency.
4. An incorrect reversal caused by another person's cancellation.
5. An unauthorized player gaining access.
6. A roster exceeding approved capacity.
7. A stale screen causing a materially different outcome.
8. A lost or duplicated guest after migration.
9. An organizer benefiting from an unaudited correction.
10. A rule that would be simpler to delete than maintain.

Every confirmed defect receives a regression test before correction.

Repeat review for affected areas until no unresolved release-blocking finding remains.

## 5.4 Release gates

### ☐ Gate A — Paid booking activation

- [ ] All 12 A checks pass.
- [ ] All five S14 stories are integrated.
- [ ] Existing commitments have been inventoried and protected.
- [ ] All new-policy replacement refund paths are disabled.
- [ ] No obsolete paid-event shortcuts remain.
- [ ] Booking, roster, ledger and History agree.
- [ ] Cached-client compatibility is verified.
- [ ] Free and member-run regressions pass.
- [ ] Member-facing policy, help, notification and decision documentation agree.
- [ ] Compatible rollback is rehearsed.

### ☐ Gate B — Invite-only activation

- [ ] All four B checks pass.
- [ ] Complete permission matrix passes.
- [ ] No unauthorized feeds, direct access or notification leaks.
- [ ] Existing booking and financial behavior is unchanged.
- [ ] Invitation removal and clone behavior are verified.

### ☐ Gate C — Court-side activation

- [ ] All five C checks pass.
- [ ] Populated migration results reconcile exactly.
- [ ] Obsolete guest writers have retired.
- [ ] All guest consumers support independent seats.
- [ ] Capacity and replay races pass.
- [ ] Financial correction, privacy and receipt tests pass.
- [ ] Existing attendance workflows remain functional.

## 5.5 Deployment and monitoring

Deploy compatible schema and readers before enabling dependent writes. Account for the existing separate application build and migration processes.

Monitor through existing operational and audit facilities.

| Signal | Required response |
|---|---|
| Duplicate financial obligation | Pause affected writes and investigate immediately |
| Confirmed uncovered seat without charge | Pause affected booking path and reconcile |
| Unauthorized restricted access | Disable affected access path |
| Over-capacity confirmation | Pause affected mutation path |
| Unexpected replacement reversal | Stop new-policy booking writes and investigate |
| Missing or duplicate guest after migration | Halt guest activation |
| Elevated stale-action responses | Investigate screen refresh and compatibility |
| Notification duplication | Inspect operation identity and delivery handling |

Rollback must preserve accepted commitments and ledger history. Use a compatible prior application version or pause affected writes. Never restore an old database snapshot to undo a financial deployment.

Remove temporary transition behavior after the last protected event completes.

## 5.6 Agent handoff and tracking

Every story must return the following handoff record.

```markdown
Story:
Owner:
Status:
Parent stories:
Branch / PR:
Acceptance check IDs:

Implemented behavior:
Tests added:
Failing-test evidence:
Passing-test evidence:
Migration and compatibility evidence:
UX evidence:
Authorization and financial verification:
Documentation updated:
Remaining risks:
Independent reviewer:
Release-gate result:
```

Use these statuses consistently.

**Ready → In Progress → In Review → Verified → Released**

A merged PR is eligible for integration verification. Only the release gate establishes that the feature is ready for production.

---

## Final recommendation

**Build Release A first. Stop and evaluate it before committing to the remaining releases.**

The booking simplification is a sound product decision. It removes confusing replacement refunds, surprise confirmations and inconsistent cancellation outcomes while retaining the existing allocation and accounting foundations.

Release B is a reasonable, contained access-control feature.

Release C carries the largest additional maintenance cost because independent guests affect financial attribution, attendance, capacity, migration and privacy. Build it when the club genuinely needs to record and bill players whose payer is absent.

The ten stories deliberately separate those concerns without turning individual buttons, database fields or edge cases into separate projects.

**The acceptance checklist contains 21 release conditions. All remain pending implementation and verification.** No production code, migrations or pre-existing uncommitted files have been modified as part of this planning handoff.
