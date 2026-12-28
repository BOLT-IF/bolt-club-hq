# Invite-only series and captain roster tools

**Design review · 27 December 2026 · Recommendation to pause the proposed rollout**

I would build invite-only series. I would stop the five-PR plan before PR 0. The competitive group needs a clear answer to “Who can join this night?” Answering that does not require changing guest ownership, refunds, attendance or the allocation engine. The [council’s conclusion that all blockers are resolved](./RESTRICTED-SERIES-ROSTER-COUNCIL.md#L79) goes further than the evidence supports.

The second problem is real, too. Captains need to record who actually played and who owes the club. The biggest simplification is to treat a walk-in as **a confirmed seat with a named payer**. A walk-in should never need to win a place from a waitlist.

## What I would ship

| Order | Useful outcome | What stays out |
| --- | --- | --- |
| 1 · Series access | An admin sets **Invite-Only**. Captains manage **Invited Players**. Existing passes and bookings are respected. One event can admit a member without granting a pass or access to other dates. | Guest migration, new removal rules, changes to who gets a refund. Keep the current money rules visible during this release. |
| 2 · Court-side entry | After close, add a member or guest, confirm the payer, amount and capacity, and correct an error. Reuse this action from Attendance. Support a payer who is absent. | New guest waitlist or claim behavior, dummy RSVPs, receipt redesign, reopening settled splits. |
| 3 · Cancellation policy, if needed | Give captains two clearly described reasons to remove a player. Enable the manual-fill exception only once the mixed-fill cases below pass. | Extra normal removal choices, configurable fee policies, a new financial subsystem. |

These are product milestones. Ship the access controls and their UI together. If the club needs B7 from the first manual add, hold that action until its fee behavior is ready. The sequence above deliberately separates decisions bundled in [§6](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L314). Recommendations that change a locked choice are called out below.

## 1 · Make invite-only access understandable

**Explain the actual access rule where it is edited.** Today the proposed list is only one of several ways in. Keep active passes dynamic, preserve existing requests, offers, waiting spots and confirmations, and keep returning-rate discounts separate. Show automatic access alongside the editable list. Under [D2](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L59), admins and captains can also play and buy passes without an invitation. Say so explicitly if that is intended. A member can manage a series without necessarily playing at its level.

- **On switching an existing series**, show the number of people retaining access and how many upcoming nights still allow guests. A generated occurrence copies its own [guest limit](../../src/worker/terms/recurrence-routes.ts#L325). A new default of zero leaves those dates unchanged. Let the admin review that before saving. Keep public link previews as agreed. Describe the setting as restricting participation and in-app visibility, with public event details still shareable.
- **On adding a name**, say “They can book this series. No message will be sent.” On removal, “Mira keeps her pass and 2 upcoming bookings.” Show why someone still has access after removal. Keep clone copy explicit about active invitations transferring and captains needing reassignment.
- **On adding a member for one date**, show **This Event Only**. Avoid labelling someone a trial player, especially someone who simply retained an existing booking. Explain before they cancel that they lose access and may need a captain to re-add them. A one-date RSVP never qualifies someone to buy the series pass. Preserve a path to their charges in History.

### Fix before enabling restricted access

1. **Two editors can lose invitations.** [The proposed full-list replacement](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L208) can erase a second captain’s edits even with a row lock. Active-only validation also conflicts with D4 when an invited person is temporarily inactive. Send additions and removals, validate new additions and preserve untouched inactive rows. Recheck the actor’s role under the same lock. Test deactivate → unrelated edit → reactivate, and clone active names only.
2. **The proposed exception reaches unrelated events.** Today [event management includes ordinary one-off creators](../../src/worker/events/rules.ts#L18). Removing [the target check](../../src/worker/rsvp/organizer.ts#L170) globally would let them bypass existing audience restrictions. Scope the exception to an authorized organizer of that restricted series. Apply the same selection rule to the one-off options and [creation endpoint](../../src/worker/events/oneoff-routes.ts#L69), which currently checks existence and then [notifies the selected audience](../../src/worker/events/oneoff-routes.ts#L105). Access to Thursday alone must never authorize targeting the entire pass group.
3. **Filter before limiting results.** [The upcoming and past queries](../../src/worker/events/model.ts#L141) limit rows before the application filters access. A full page of hidden nights can hide a legitimate booking. Check the exact event returned by a series link. Keep draft terms out of lookup, join, previews, reminders and targeted close. Recheck under lock after any close attempt. [Close can skip a locked row](../../src/worker/rsvp/close.ts#L81), so an overdue scheduled row is unsafe to treat as open.
4. **Opening a link must preserve a booking.** [SharePage](../../src/app/routes/share/SharePage.tsx#L65) can replay a sign-in intent with an empty guest list, overwriting an existing RSVP’s guests. Check current state first. Reuse the same event permissions from both entry points, including post-game organizer tools. Distinguish club membership from access to this event. A denied link should offer **Browse Open Events**.

## 2 · Make one trustworthy confirmation

**An existing defect blocks the current picker.** The [active-member directory](../../src/worker/members/routes.ts#L135) returns names and IDs. [AddMemberSheet](../../src/app/components/organizer/AddMemberSheet.tsx#L93) filters on a missing status field and drops every row. [The test fixture](../../src/app/components/organizer/hub.test.tsx#L127) supplies the extra field. Fix the contract and test with the real response before reusing this picker anywhere.

The [proposed screens](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L288) promise exact amounts the client cannot determine. The directory cannot tell who has a qualifying pass. [Attendees](../../src/worker/rsvp/model.ts#L563) collapses late cancellations into cancellations. Neither tells a captain whether a guest has already been charged, whether the 24-hour exception applies, or what happens to offers.

**Use one server calculation for the selected action.** Show only the affected people, payer, balance change, status, capacity and waitlist consequence. Run that calculation again under lock on submit. If a material outcome changes, show the revised summary and ask for confirmation again. Leave unrelated account details private. No general-purpose quote system is needed.

| Situation | Suggested summary | Single final action |
| --- | --- | --- |
| Before close, tiered event | “Mira can play this Thursday only. 85 kr if confirmed at close.” | **Request Spot** |
| Guest at a full event | “Ravi · Ashok will be charged 85 kr. Capacity goes from 8 to 9.” | **Raise to 9 & Add** |
| Existing charge on re-entry | “Mira’s 85 kr charge still applies. No new charge.” | **Add Member** |
| Headcount reduction | “Reverse 85 kr on Mira’s balance. 10 of 12 becomes 9 of 9. Two unused spots also close.” | **Reduce to 9** |
| Player cancels during play | “Mira’s 85 kr charge stays. Play has started.” | **Mark Cancelled** |

A pre-close [tiered addition can be a request](../../src/worker/rsvp/organizer.ts#L193). If the captain needs a guaranteed seat, the present A5 design does not provide it. Preserve normal priority and make that explicit. On a scheduled split-cost night say the share is set at close. For a member-run event say “Settle with the organizer.” A posted charge, cash received, and reversing a balance are three different events. A1 works if the rule is **every paid club seat has pass coverage or a charge**. Requiring payment before play would be a different product.

Use one sheet, with the selected player and summary above a sticky footer. Drop the extra trial dialog. Follow [the PWA action rules](../../docs/PWA_UI_Rules.md#L60) with a labelled row action in place of a tiny ×, a reason selection, and one explicit final confirmation. Check 375 × 667 with long names, the keyboard open and the largest expected amounts.

## 3 · Money cases that block the proposed rules

### The manual-fill exception can refund the wrong person

I ran the existing [refill selector](../../src/worker/rsvp/refill.ts#L44) in memory with the state produced by [D11](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L83). Consider an 8/8 event, no waitlist, 85 kr per player, outside the free window and before the cutoff.

| Action | Seats | What the proposed implementation leaves behind |
| --- | --- | --- |
| A late-cancels | 7/8 | A waits for a possible reversal. |
| Captain adds B | 8/8 | Both charges stand as agreed in B7. Skipping the refill call leaves A first in line. |
| C late-cancels | 7/8 | A and C are both waiting. |
| D joins through the app | 8/8 | One fill, zero free spots. The selector picks A. C still owes 85 kr. |

**B7 implies A keeps the fee and C gets the reversal.** The current code [does run the matching step for organizer adds](../../src/worker/rsvp/organizer.ts#L235). Simply removing it creates the wrong-recipient case above. This is separate from knowingly collecting both A’s and B’s fees.

My preferred simplification is to keep **one refill rule regardless of who tapped Add**. That reopens B7. If captain recruitment must stay different, retain B7 and match every fill once. Record when a matched cancellation is closed with its fee kept. Distinguish that outcome from a reversal in History. Preserve vacancies that existed before a cancellation. A captain tapping Add on an already-offered player and that player tapping Claim can otherwise produce different bills for the same recruitment. Decide which rule wins and explain it on the [member’s cancellation screen](../../src/app/components/rsvp/postclose.tsx#L377), where the person taking the financial risk sees it.

### A tier is unreliable evidence of a charge

- **PR 0 changes the arithmetic.** After a paying player and a pass holder cancel from a full event, one replacement leaves one free seat. Filtering out the pass row gives the selector one candidate minus one free seat, hence zero reversals. Specify whether the first replacement should refund the paying player. Test both cancellation orders and distinguish an already-empty seat. Track physical vacancies separately from which fees can be reversed.
- **Revocation is a real counterexample.** [Revocation downgrades scheduled events](../../src/worker/passes/model.ts#L178) and [retroactively charges confirmed closed tier-1 seats](../../src/worker/passes/model.ts#L635) without resetting their tier. That player can now owe 85 kr and be excluded by PR 0. Conversely a closed waitlisted player may retain tier 1 after revocation, then [promote](../../src/worker/rsvp/postclose.ts#L180) or [claim](../../src/worker/rsvp/claim.ts#L218) with [no charge](../../src/worker/rsvp/refill.ts#L169). Revoke, repurchase and revoke again can revisit the same old session under a new pass key. Test exactly one charge per uncovered seat and use the pass that actually covered that date.
- **Align the cutoff.** [Proration requires purchase strictly before close](../../src/worker/passes/model.ts#L99). D14 uses “at or before”, and [event edits can move the deadline](../../src/worker/rsvp/eventchange.ts#L357). Use the same fixed eligibility boundary on purchase, late addition, claim, promotion and revocation. Tell a member if revocation preserves future requests that can now incur drop-in fees.
- **The cap can stay stale.** Changing two minimum-capacity queries cannot repair [offers](../../src/worker/passes/model.ts#L358) and [sales](../../src/worker/passes/model.ts#L430) that read the stored cap. [Direct capacity edits](../../src/worker/rsvp/capacity.ts#L333) update the event. Test a future 8 → 6 reduction and the departure of the only six-seat date at close or cancellation. Derive the limit from remaining bookable dates under the series lock, with the series default for dates awaiting generation. Preserve the existing below-sold safeguard.
- **Keep pass grants deliberate.** Display that a restricted grant confers access. Include any [annual fee added during issuance](../../src/worker/passes/model.ts#L475) in the [confirmation](../../src/app/routes/admin/money/AssignPassSheet.tsx#L245). Label a price as charged unless cash settlement is known.

### Remove seats individually, even in one action

For **Player Cancelled** outside the free window, this is the minimum acceptance case for removing a host.

| Seat | Expected outcome |
| --- | --- |
| Host covered by pass | Remove, 0 kr. |
| Confirmed self-service guest, 85 kr | Remove, retain 85 kr pending an eligible refill. |
| Waitlisted self-service guest | Remove, no charge and no refund claim. |
| Earlier cancelled guest | Preserve the earlier charge and cancellation outcome. |
| Independent walk-in billed to the same host | Keep the seat and its 85 kr charge. |

Within the free window reverse eligible charges on the affected seats. **Reduce Headcount** reverses eligible charges and closes all spare seats as agreed. Compute capacity from remaining confirmations and hide this action when it would leave zero. [D12](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L84) needs a decision per seat. [The current reversal helper](../../src/worker/rsvp/eventchange.ts#L48) can reach every charge for a member on the event. Constrain it to the exact seats in the confirmation. After play starts, a retained fee is final for ordinary refills. Resolve the [council’s post-start wording](./RESTRICTED-SERIES-ROSTER-COUNCIL.md#L77) accordingly.

**Allow correction at any time for an admin.** At 7/8, adding the wrong guest makes it 8/8. Before the end, one card can keep the mistaken charge and the other makes it 7/7. Extend B4’s admin correction to entry mistakes before the end. Reverse only the mistaken charge, preserve the original capacity where safe, and avoid sending a surprise offer. Keep this out of the two regular decisions. After play, show captains how to contact an admin. A no-show belongs in Attendance and never changes money. Require another organizer for discretionary reversals benefiting the actor, since [system reversals bypass the normal self-ledger check](../../src/worker/ledger/service.ts#L179).

**Handle two exceptions explicitly.** An 85 kr charge with 50 kr paid and 35 kr [waived](../../src/worker/ledger/admin-routes.ts#L280) already has a reversal. [The ledger allows one reversal](../../src/domain/ledger/reversal.ts#L31). Send this to admin review without promising 85 kr or silently skipping it. For split-cost club events, apply [the missing-share guard](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L245) only after close. A scheduled split naturally has no share. If nobody confirmed at close, block later paid additions consistently, including self-service, where [a missing share falls back to zero](../../src/worker/rsvp/refill.ts#L139). Keep settled shares fixed, keep [receipt grouping](../../docs/DECISIONS.md#L9), and test that reversing a receipted charge triggers review without rewriting an issued receipt.

## 4 · Keep walk-ins smaller and safer

**Keep the payer relationship. Cut the waitlist work.** B2 justifies storing the event and payer independently of an RSVP. The composite foreign key is a reasonable integrity check. But [§3](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L179) puts independent guests into the queue while deliberately keeping claims tied to an RSVP. A capacity override can [bump the newest guest first](../../src/worker/rsvp/capacity.ts#L243). A later offer cannot be claimed even by an attending payer because [claim requires that guest to belong to their RSVP](../../src/worker/rsvp/claim.ts#L147).

Reserve confirmed walk-in seats when computing remaining capacity. Keep them out of pre-close allocation, automatic bumping, waitlists and claims. If a reduction would displace one, ask the organizer to resolve that seat explicitly. Count it everywhere else, including attendance, draw, balance, event cancellation, history and erasure. Once removed, its fee can still qualify for the ordinary refill policy. This is a deliberate change to §3. The [claimed live walk-in bugs](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L364) are hazards of introducing the feature. Today’s captain endpoint only adds members.

**Protect the actual approval.** With [D10](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L82), two captains see 8/8 and each approves 9 for a different player. Serialized writes still yield 9 then 10. Send the actual approved limit of 9. On changed terms, refresh before committing. Also test a seat becoming free, a pass being revoked, and confirmation crossing close, start, end or the seven-day limit.

**Protect retries separately.** A lost response record [can be released after the business transaction commits](../../src/worker/core/idempotency.ts#L147). [A fresh random guest ID on every attempt](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L254) gives a retry a fresh charge key. Follow the [receipt precedent](../../src/worker/receipts/service.ts#L53) with a durable identity for actor, event, action and request key. Replaying a committed operation must produce one guest, one charge, one notification and at most one capacity change, including after correction. Preserve the client key for an uncertain retry. Use a new key for changed inputs.

**Waitlist promises must be true.** Withdraw stale member and self-service guest offers whenever a manual add fills the last spot or a cap closes vacancies. Explain when someone is being added ahead of an outstanding offer. Use the same series cutoff on [capacity changes](../../src/worker/rsvp/capacity.ts#L369) and [ordinary promotions](../../src/worker/rsvp/postclose.ts#L147). No action may issue an offer after play starts. Before cutoff, a promotion can confirm and charge immediately. After cutoff, an offer may go unclaimed.

## 5 · Close the loop for members and captains

| Risk | Smallest useful safeguard |
| --- | --- |
| An absent payer gains the full roster, including declined players. Previously private guest entries become visible to everyone eligible. | Narrow [D13](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L96) to the intended audience. Give payer-only users their own guest summary and contact path. Keep historical private names masked. Explain first-name visibility before new entries in both forms. Keep names off public previews. |
| A payer misses a time change or cannot use the 24-hour exception. | Include independent payers in [change](../../src/worker/rsvp/eventchange.ts#L366) and [cancellation](../../src/worker/rsvp/eventchange.ts#L176) notices, even at 0 kr. Tell them who can remove the guest and how to request it in time. Specify how a timely request is honored if the captain acts later. |
| A removed player gets a broken link or a misleading bill. | Include hosted event IDs before [History’s early return](../../src/worker/attendance/me.ts#L147). Explain actual charges and reversals, including guest-only cases. Cover event cancellation, removal, refill and loss of the last access reason. Avoid [linking back](../../src/app/routes/me/attendance/AttendanceHistoryPage.tsx#L110) to an inaccessible event. |
| Attendance edits disappear while adding a player. | [Draft state is local](../../src/app/components/organizer/attendance.tsx#L37). A [closed sheet unmounts its content](../../src/app/components/ui/BottomSheet.tsx#L86). Keep dirty marks by ID above the swap, refresh and merge on both Back and success. Say the charge is saved immediately even if roll-call edits are discarded. |
| An erased name survives in another member’s cached response. | [Attendance PUT](../../src/worker/attendance/routes.ts#L57) also returns names. [Erasure deletes cached requests by actor](../../src/worker/privacy/erasure.ts#L156), which can leave the captain’s copy. Store minimal replay data and rebuild authorized views. Race deactivation and erasure against new bookings and charges. Verify no post-erasure debt. |

## 6 · Release checks

1. **Access first.** Test an outsider, invitee, pass holder, removed invitee with a booking, captain, admin and one-night participant across feed, direct link, reminders, RSVP, claim, self-purchase and grant. Include a draft term and direct requests bypassing the UI. No eligibility change should silently cancel a seat or post money.
2. **Stage guest storage.** [The proposed migration](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L138) immediately requires two columns old [scheduled](../../src/worker/rsvp/model.ts#L291) and [late](../../src/worker/rsvp/postclose.ts#L399) writers omit. [Worker and migration deployment are independent](../../.github/workflows/deploy.yml#L61). Add nullable fields first, deploy compatible readers and writers, backfill after old writers retire, then enforce constraints. Enable independent guests only after old readers retire. Update insert fixtures and test a populated upgrade.
3. **Coordinate contract changes.** PR 3 requires a removal mode while [the current app](../../src/app/components/rsvp/AttendeesPanel.tsx#L409) omits it until PR 4. Ship compatible support before activation. Give stale clients an explicit refresh path. Never silently choose a financial outcome.
4. **Test outcomes together.** For the mixed-fill, mixed-guest, retry and correction examples, assert the roster, capacity, each person’s net balance, each notification and History. Include one mobile run from an unsaved no-show through guest addition and back.

**Review basis.** I read the [full plan and appendices](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L1), [council](./RESTRICTED-SERIES-ROSTER-COUNCIL.md#L1), repository guidance, UI rules and decision log, and checked the relevant docs, worker, domain, schema, app, tests and deployment path. I exercised the current refill selector in memory and checked the directory and capacity examples against their code and proposed contracts. The new feature is still a design. The scenarios above are proposed acceptance checks. I did not run the repository test suites or a live deployment.
