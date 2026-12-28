# Invite-only series, RSVPs and captain roster tools

**Working plan v2 · 28 December 2026 · Design only**

**RSVP close is the commitment deadline.** Anyone still waiting after close chooses whether to claim an opening. A player who cancels a confirmed spot late keeps their original fee even if someone else plays. A valid pass covers its holder’s own seat.

Start with the member experience below. The delivery tracker near the end links each change to its acceptance checks. The [v1 plan and interview](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L338) supply the remaining context. The new decisions below supersede v1’s B7, D11 and the promotion and refill portions of D12. They also supersede the **refill** recommendation in the [earlier design review](./restricted-series-design-review.md).

## 1. Confirmed club decisions

| ID | Decision | Scope |
| --- | --- | --- |
| P1 | Keep normal allocation through RSVP close. Afterwards, offer available places to all eligible people waiting. First successful claim wins. | All paid club events, including open and invite-only series and club one-offs. |
| P2 | A normal late cancellation never receives an automatic reversal for a replacement. No second charge for cancelling. | Same outcome for a claim, a direct join, an organizer addition or a capacity change. |
| P3 | Pass holders pay no extra fee for their own covered seat. Record **Late Cancelled** clearly for them too. | A confirmed guest still has a separate fee billed to the host. |
| P4 | A captain may reduce the roster for legitimate team balancing, including themselves or their own guest. Audit the action. | Personal cancellation still follows P2. No new permission to edit or waive ledger entries directly. |
| P5 | A captain may charge an active member for an agreed walk-in guest even if that member is absent. Charge on confirmation and notify the payer immediately. | No separate in-app approval or pending charge. |

**Preserve exceptions for changes the club initiates.** A cancelled event, the 24-hour free cancellation window following a qualifying time or venue change, and a club decision to withdraw a seat have different consequences from a player cancelling late. Correcting a mistaken charge is also distinct. Free events and member-organized events keep their current rules. All implementation choices below are recommendations unless already agreed in v1 or P1–P5.

## 2. What Thursday looks like

**Eight places · 85 kr per drop-in · RSVPs close Wednesday at 18:00 · play starts Thursday at 18:00.** Times shown to members use Stockholm local time.

| Moment | Roster and money | What a member sees |
| --- | --- | --- |
| Before Wednesday 18:00 | Cancel freely. Instant events fill vacancies automatically. In a tiered series pass holders can already be confirmed, while other requests compete in normal priority order at close. | “Cancel by Wed 18:00. If confirmed, your 85 kr fee still applies if you cancel later.” |
| Wednesday 18:00 | Allocate once. Eight confirmed, three waiting. Bill confirmed drop-ins and confirmed guests. | **Confirmed** or **Waitlisted**. “If a spot opens, you choose whether to claim it.” |
| Thursday 10:00 | Anders late-cancels. Seven confirmed. Anders’s original 85 kr stays. | **Late Cancelled**. All three eligible waiting players get **Spot Offered**. |
| Thursday 10:01 | Johan claims. Eight confirmed. Johan owes 85 kr. Other waiting players keep their place without a charge. | Johan sees **Confirmed**. Others see “Someone else claimed the spot. You’re still on the waitlist.” |
| At start | Stop offers and claims. Unclaimed places stay empty unless the organizer records an actual participant. | No expired claim button. A no-show is recorded in Attendance. |

An offer reserves nothing. Two free seats allow two successful claims. A person already waiting can ignore the offer or leave the waitlist. Neither action incurs a fee or a late-cancellation mark. If another spot opens, offer it again to everyone still eligible.

**The two-cancellation example is now simple.** Erik has a pass. Anders pays 85 kr. Both cancel late and one replacement joins. Anders’s 85 kr stays at 7/8 and still stays if the event reaches 8/8. Erik pays nothing extra. Cancellation order no longer matters. The club may receive two fees for a replaced seat. Explain this before the member commits.

## 3. Screen and notification copy

Use the actual amount for the selected seat. For a split-cost club event, disclose that the share is fixed at close and use that frozen amount afterwards. For an instant paid event created already closed, disclose the immediate charge and cancellation rule **before** the first booking.

| Situation | Suggested copy | Action |
| --- | --- | --- |
| Confirmed drop-in leaving late | “Your 85 kr charge stays even if someone takes your spot. Cancelling now gives another player a chance to join.” | **Keep Spot** / **Cancel Spot** |
| Covered pass holder leaving late | “This will be marked Late Cancelled. Cancelling now gives another player a chance to join.” | **Keep Spot** / **Cancel Spot** |
| Pass holder with one confirmed guest | “You and Ravi will be marked Late Cancelled. Ravi’s 85 kr guest charge stays.” | **Keep Spots** / **Cancel Both** |
| Two paid seats and one waiting guest | “Your spot and Ravi’s spot will be cancelled. Both charges stay, 170 kr in total. Lina will leave the waitlist.” | **Keep Spots** / **Confirm Cancellation** |
| Qualifying free cancellation | “The club changed the event. Cancel by Thu 17:00 to reverse your 85 kr charge.” Use the true deadline, capped by the self-service window. | **Cancel Spot** |
| Waiting player | “You’ll only be confirmed if you claim a spot.” | **Leave Waitlist** |
| Available paid seat | “First to claim gets the spot. You’ll be charged 85 kr if confirmed. Late cancellations keep the fee.” | **Claim Spot** |
| Available covered seat | “First to claim gets the spot. Covered by your series pass.” | **Claim Spot** |
| Available guest seat | “Claim Ravi’s spot for 85 kr. The charge goes on your balance.” | **Claim for Ravi** |
| Walk-in payer notice | “Anders added Ravi to Thursday Doubles. 85 kr was added to your balance. If this is wrong, contact Anders or an admin.” | **View Details** |

**Visible accountability.** Use a text badge **Late Cancelled** on the member’s event, History row and History summary, alongside a distinct **No Show** count. Keep the two outcomes separate. Someone who gave notice helped the club find another player. Avoid refund language and zero-krona arithmetic for covered players. A pass holder’s guest message should name any charge that stays.

**Suggested visibility.** The player and relevant organizers can see the late status. Other attendees continue to see **Not Going**. A member who loses event access can still see their own History. No public ranking or additional penalty system.

**One decision per screen.** Use a single mobile sheet, a short summary, safe dismissal and one final destructive action. Confirm a guest removal even when initiated by reducing the guest count. Show changes per affected seat. Name edits leave charges alone. Keep actions reachable at 375 × 667 with the keyboard open. Follow the [PWA rules](../../docs/PWA_UI_Rules.md#L33).

## 4. Rules that protect the promise

### Offers and consent

- After close and before start, every newly available seat follows the same offer logic, including a capacity increase, guest cancellation, organizer cancellation on behalf of a player, or member exit. Reducing the headcount deliberately closes the released places. Do not send offers in that case.
- A claim is an explicit action on the event screen. Opening a push, a shared link or an old RSVP shortcut cannot accept an offer. A player who is already waitlisted or offered must claim for themselves. **Recommended safeguard** — the captain’s Add Member action cannot silently confirm that person. Show **Spot Offered** to the captain and **Claim Spot** to the member when an offer is available.
- For a self-service guest, offer the seat to the confirmed host. After a successful host claim, reassess guest eligibility if space remains. Never charge for an additional guest just because the host claimed their own seat.
- Recheck availability, access, event phase, pass coverage and the displayed amount under the event lock. If the result would cost more or affect different seats, refresh and ask again. Preserve request identity through retries. A conflicting claim or an expired offer writes no charge. When full, clear obsolete member and guest offers together.
- **New entrants are a separate question.** Preserve the existing cutoff for brand-new self-service joins, normally three hours before play. Before that cutoff, an eligible person who deliberately joins a free seat with an empty waitlist can confirm immediately with the fee shown. Inside it, direct new entrants to the organizer. Existing offers stay claimable up to start. Relabel the old setting for paid events as **Late Join Cutoff** and explain its narrower purpose.

### Money and identity

- Preserve the original seat charge on ordinary late cancellation. Disable automatic refill reversals, refill messages and automatic promotions for the new paid-event policy on **every** confirmation path. Keep historical reversals and old History descriptions accurate. Retain the shared charging utilities used by other actions.
- A member returning to the same event with their original seat fee still applied should see “Your existing 85 kr charge covers this spot.” Claim, self-join and organizer addition must all avoid a duplicate charge. An already reversed seat can incur a new charge. Match guests by seat identity. A fresh guest is a separate seat. Show any additional fee before accepting.
- A pass covers the member’s eligible series dates only. Align purchase eligibility with the original close deadline. Test a revoked pass against a later offer, a pass bought after close and repeated revocation cycles. Never infer the actual amount owed from the event fee or a saved tier alone. For partial waivers, show the true result or send the correction for admin review.
- Keep whole-krona, append-only ledger entries and existing receipt grouping. A reversal changes the club balance. Any linked issued receipt stays frozen and enters review when applicable. A split price never recalculates after close. A paid split event closing with nobody confirmed has no established price. Block later paid additions consistently until an organizer resolves that case.

## 5. Invite-only series and court-side changes

These can be delivered separately. Keep the existing club-wide booking policy independent of access mode.

| Audience | Scope |
| --- | --- |
| Active invitee or active pass holder | Access the series and book eligible dates. The invitation alone never covers a fee. |
| Member added for one date, or removed invitee with an active booking | **This Event Only** while the RSVP is active. No pass purchase or other dates through that booking. Warn before cancellation removes access. |
| Organizer | Admin controls access mode. Admin and series captain manage invitations. Management and personal booking privileges need an explicit choice below. |
| Uninvited member | Hide restricted events from the feed, offers and reminders. A direct link explains invite-only access. Keep the agreed public preview safe and draft terms hidden. |
| Absent guest payer | Proposed view of their own guest, fee and contact details, without booking rights or a full roster solely because they paid. |

**Series settings.** Show automatic pass access separately from editable invitations and returning-rate pricing. Explain that editing the list sends no message. Show retained bookings, passes and existing guest limits before a restriction change. Apply invitation edits without overwriting concurrent changes or dropping temporarily inactive members. Clone active invitations and access mode, then reassign captains. Enforce the same access test on direct requests, links, claims, grants, reminders and one-off audience selection. Filter before pagination. Keep deliberate admin pass grants possible.

**Add Player.** Use the live directory contract. A pre-close addition to a tiered event follows normal allocation, labelled **Request Spot** if confirmation is pending. After close, show the player, payer, actual charge and resulting capacity. A walk-in is a confirmed seat with its own payer and no linked RSVP. Count it in capacity, draw, attendance, History, event cancellation, export and erasure. Keep it out of waitlist offers and host cancellation cascades. Require explicit removal before a capacity reduction would displace a walk-in. Preserve all unrelated pending attendance changes when switching sheets. A charge commits when the organizer adds the player.

**Remove Player.** Choose **Player Cancelled** to apply P2 and offer the place before start. Choose **Reduce Headcount** when the club needs fewer players. Reverse eligible charges for exactly the removed seats, show “10 of 12 becomes 9 of 9”, withdraw offers and close unused places. Never reduce to zero. Apply changes only to active linked guests. Preserve old cancelled guest fees and independent walk-ins. During play, send no offers. After the end, captains mark no-shows and can record additions for seven days. Admins can correct mistaken entries. Keep a correction separate from a genuine cancellation. Record the actor, affected members and seats, action, charge changes and capacity changes, including when actor and payer coincide. Avoid guest names in audit and replay caches.

**Concurrency.** Two captains approving an increase to nine authorize a final capacity of nine. Reconfirm if a second operation would make it ten. Use a durable request identity for guest creation, charge and notification. Test loss of the HTTP replay record after commit. Recheck active status during addition and erasure. Keep the series-before-event lock order wherever both are needed.

## 6. Delivery tracker

Each row is proposed work. Each story starts with failing checks. Add the issue, PR and test evidence in the last column when work starts. A story closes only when worker, member-facing text and relevant tests agree.

| Story | Decision and implementation | Acceptance checks | State · evidence |
| --- | --- | --- | --- |
| S1 · RSVP commitment | P1–P3. [Close](../../src/worker/rsvp/close.ts#L127), [post-close](../../src/worker/rsvp/postclose.ts#L147), [fees](../../src/worker/rsvp/refill.ts#L157), [capacity](../../src/worker/rsvp/capacity.ts#L369), [claims](../../src/worker/rsvp/claim.ts#L129), [organizer](../../src/worker/rsvp/organizer.ts#L235). | T1–T5 | Planned · — |
| S2 · Member experience | P1–P3. [Cancel](../../src/app/components/rsvp/postclose.tsx#L377), [claim](../../src/app/components/rsvp/claim.tsx#L185), [event list](../../src/app/routes/events/EventListPage.tsx#L41), [History explanation](../../src/worker/attendance/me.ts#L118) and [badges](../../src/app/routes/me/attendance/AttendanceHistoryPage.tsx#L58). Update settings, quick actions and [notifications](../../docs/PUSH_NOTIFICATIONS.md#L25). Activate with S1. | T2–T6 | Planned · — |
| S3 · Series access | V1 A1–A8. Series settings, invitations, sharing, permissions, passes, clone, reminders and one-date access. Independent of guest storage. | T7–T8 | Draft · — |
| S4 · Captain tools | P1–P5. Entry and removal, correction, exact capacity approval, audit, Attendance shortcut and independent payer support. Stage guest storage before activation. | T4, T6, T8–T10 | Draft · — |

| Check | Evidence required before release |
| --- | --- |
| T1 | Instant vacancy auto-fills before close. Tiered allocation resolves once at close. Test one instant paid event created already closed. A delayed close job performs only the original allocation and never promotes anyone from the resulting waitlist. |
| T2 | Run the Thursday sequence at 10:00 and 17:00. At both times, all eligible waiters are offered, none are charged until claiming. Repeat for capacity increase and guest cancellation. |
| T3 | Race three claims for one seat. Exactly one winner and one applicable fee. Ignore, leave, retry, stale notification, multiple vacancies, host then guest, and start-time expiry produce no accidental charge. |
| T4 | Reproduce both cancellation orders at 7/8 and 8/8. Repeat for a captain add, a direct join, a claim and a frozen share. Assert no refill reversal or refill notification. Rejoin using a retained charge once. |
| T5 | Validate pass-only, paid guest under a pass, revoked pass, changed venue, event cancellation and no-show. Verify each affected charge, History reason and receipt impact. |
| T6 | Check narrow-screen dialogs, screen-reader labels, waitlist and guest edits, History counts, push and share links. Covered members see no fictitious fee. If a form stays open past the deadline, require the player to review the new cancellation terms. |
| T7 | Outsider, invitee, temporary access, pass holder, captain, admin, inactive member and draft term. Test list, link, claim, purchase, grant, reminders, concurrent invite edits and clone. |
| T8 | Test the real member directory, pre-close requests, retained bookings, explicit one-date exit, pass cap after capacity changes, and no booking or charge via a stale share intent. |
| T9 | Captain reduces own or own guest’s seat. Ordinary cancellation retains fees. Correction restores the intended roster and balance. Test two concurrent approvals, a retry after commit and unchanged unsaved no-show marks. |
| T10 | Absent payer receives one notice and sees the correct history. Cancel the host, change the event, cancel it, export and erase. No unrelated reversals, leaked guest names or charges after erasure. |

**Release safely.** Set an explicit effective boundary for new bookings and honor the earlier terms for already committed events. Show the applicable policy before accepting a booking. Avoid old app versions promising a reversal while the server keeps a fee. Keep old data readable, reject stale financial actions with a refresh prompt, and stage guest columns, compatible writers, backfill, constraints and new readers before enabling independent rows. Update the [decision log](../../docs/DECISIONS.md), [business rules](../../docs/PLAN.md#L182), area guides and tests together at implementation time. Follow the [repository definition of done](../../docs/STORIES.md#L15).

## 7. Remaining choices for the broader plan

P1–P5 are settled. The draft keeps the club’s current practice of posting a fee to the member’s balance without requiring cash in advance. The following items remain proposals.

- **Organizer access and team selection.** Prefer separate playing eligibility, ordinary priority for pre-close trials, and no bypass of an outstanding waitlist offer through direct addition. Confirm whether an organizer may deliberately place a different person ahead of that queue.
- **Changing an existing series.** Prefer zero self-service guests on future restricted dates, with a preview and existing bookings protected. Confirm the transition for already-generated dates.
- **Corrections.** Prefer an admin correction at any time and a captain correction before the event ends. This extends the v1 correction window. Decide the cutoff for captain corrections.
- **Privacy.** Prefer the limited payer view above, player-and-organizer visibility of the late mark, and historical guest names kept private. Explain first-name visibility when collecting new guest entries.

This document changes no software, no club balances and no historical decisions in the repository. No issues or PRs have been opened.
