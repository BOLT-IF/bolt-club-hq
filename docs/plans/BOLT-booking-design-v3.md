# BOLT · Booking rules and captain tools

28 December 2026 · Design v3 · Decision brief · No implementation

**Build the club-wide booking rule first.** A player knows when a place becomes a commitment. The club can fill an opening without giving a waiting player a surprise bill. This release must work even if no series ever becomes private.

| Delivery | Outcome | Decision |
| --- | --- | --- |
| A · All paid club events | Same commitment, claim and cancellation rules everywhere | Build with current organizer paths and member UI together. No new access or guest storage required. |
| B · Invite-only series | Restrict who can book and buy a pass | Deliver separately. Use normal booking rules. |
| C · Court-side entry | Record someone who actually plays, including an independent guest whose payer may be absent | Separate, later release. The guest data change earns its place only if captains need to charge these players through HQ. |

To review the design, [try nine examples](./BOLT-booking-walkthrough.html), see [release checks and source references](./BOLT-delivery-checks-v3.md) or inspect [what the council challenged](./BOLT-council-v3.md). The examples use fictional data. Every open choice below has a recommended default.

## A · What players agree to

Applies to open and invite-only series and paid club one-offs, including fixed split shares. A pass covering that date makes the member’s seat prepaid. It does not cover guests. Free events and member-organized events keep their current rules.

- **Before close** — cancel free. Instant events fill a vacancy in order. On tiered nights, covered members can be confirmed early. Other members and guests request a spot.
- **At close** — finish normal allocation once. Confirmed drop-ins and guests incur the stated fee. Waiting incurs no new fee. A split-cost event fixes its per-seat price here.
- **After close** — offer a released place to everyone eligible on the waitlist, including eligible guest hosts. First valid claim wins. An offer is optional and reserves nothing. Leaving or ignoring it adds no fee. A confirmed player who cancels late keeps the original fee even when replaced. No extra cancellation penalty.
- **At start** — expire offers and stop self-service claims and cancellation. A captain can add someone who actually appeared, including a player previously on the waitlist. A no-show is an attendance decision with no effect on charges.

**Thursday, 8 places at 85 kr.** Erik has a pass and Anders pays per night. Both cancel late. Johan claims. At 7/8 Erik pays nothing extra, Anders still owes 85 kr, and Johan owes 85 kr. At 8/8 the same holds. The order and how a replacement was found make no difference. There can be two fees for one replaced place.

## One RSVP card on the event

| State | What the player sees | Action |
| --- | --- | --- |
| Paid request | “85 kr if confirmed. Cancel free before Wed 18:00. After that, the charge stays even if someone replaces you.” | Request Spot |
| Waiting | “You’ll only get a spot if you claim one.” | Leave Waitlist |
| Offered | “First to claim gets the spot. Claiming adds 85 kr. The fee stays if you cancel.” | Claim Spot · Leave Waitlist |
| Lost claim | “Spot taken. You’re still waiting. No new charge.” | Leave Waitlist |
| Late cancellation | “Your 85 kr charge stays even if someone takes your spot. Cancelling gives another player a chance to join.” | Keep Spot · Cancel Spot |
| Covered seat | “This will be marked Late Cancelled. Cancelling gives another player a chance to join.” | Keep Spot · Cancel Spot |
| Covered seat plus confirmed Ravi and waiting Lina | “You and Ravi will be marked Late Cancelled. Ravi’s 85 kr charge stays. Lina will leave the waitlist.” | Keep Spots · Cancel All |

- Show Stockholm time and the actual terms. Say “Covered by your pass” for a covered seat. Show any guest charge separately. For a split, explain “600 kr divided between confirmed places, rounded up to whole kronor. The share is fixed at close.” Show the frozen amount afterwards.
- Paid instant bookings show the price and cancellation consequence before the first tap. Paid shortcuts from Home, Inbox, push, sign-in or a shared link open the event without changing a booking. One tap claims a clearly priced spot. Confirm destructive cancellations.
- Use individual guest actions after close. A member can cancel Ravi without removing Lina. When a club change allows free cancellation, replace the fee warning with the actual deadline and reversal amount.

**A free action must stay free.** If someone cancels while Mira taps **Join Waitlist**, show “A spot opened. You haven’t been charged.” She can claim or leave. If she taps **Leave Waitlist** after claiming on another device, refresh the screen and keep her seat. If the connection drops during a claim, show “Checking your booking…” and recover the original result, even after start.

**Late Cancelled** stays visible to the player and organizers. Show **No Show** separately. Ordinary attendees see **Not Going**. Thank members for giving notice. Keep the prior late mark through requeue, withdrawal and rejoining. History counts the late mark once per event. It can sit alongside an eventual **Attended** if the player returned. Count attendance only after the event. For a paid return, say “Your original 85 kr charge still applies. No new charge.” No public scoring.

## The captain’s two reasons

**Player Cancelled** follows the exact same rule as personal cancellation. Before start, offer the place. **Reduce Headcount** is for a club decision to run fewer places. Reverse applicable current charges, close all empty places and withdraw offers. Show “10 of 12 becomes 9 of 9. Two unused places also close.” No reduction to zero. A captain may act on themselves or their own guest. Record who made the decision and who benefited. Personal cancellation stays in **Your RSVP**.

Correct a mistaken entry through the affected row with an explicit summary. Keep corrections out of the ordinary cancellation choices. Attendance marks never issue refunds. Preserve full-event cancellation and the existing 24-hour free window after a qualifying club change, bounded by start for self-service. Show the real amount and deadline in place of the ordinary fee warning. Exempt cancellations have no new late mark. An earlier late fee still stands if a player returns and their new spot is later withdrawn, corrected or cancelled in the free window. Cancelling the event or correcting the original charge can reverse that earlier fee.

**One existing exception to flag.** If the club revokes an unpaid pass just before close, a covered booking can become a paid request and incur a fee at close. This affects an existing booking, separate from a waitlist offer. Preserve that rule for now, disclose it at pass purchase or grant, and warn the admin with the affected dates and charges before revocation. Never promise the member time to cancel when the deadline has already passed.

## B · Invite-only series

An admin chooses **Invite-Only**. Hide these dates from non-eligible members. Shared links keep public event details and explain how to contact a captain. An admin or series captain edits **Invited Players**. Say “This lets them book. No message is sent.” Pass access is automatic. Returning-rate discounts are independent. Removing an invitation preserves active passes and existing bookings. Show both effects before saving. Clone active invitations and the mode. Reassign captains.

**This Event Only** lets a captain add a consenting active member to one date. Before close, a tiered request follows normal priority. It grants no other date or pass. Before cancellation, warn if access will end. Keep History available. Default guest limit zero on new restricted series. Show existing dates’ guest limits before changing a live series, respect prior guests and avoid silently rewriting dates.

## C · A player arrives at court

Use the same **Add Player** sheet from the roster or Attendance. Before close, offer members only. After close, add a Guest option. “Ravi · Guest of Ashok. Ashok will be charged 85 kr now.” For a full event show the precise new limit and use **Raise to 9 & Add**. The guest can have an absent active payer by prior agreement. Notify the payer immediately with who acted, guest, amount and a correction contact. No pending charge or second approval.

This guest is a confirmed seat, never a queue candidate. Their host’s own cancellation does not remove them. A captain can add through seven days after the event, remove until end, and refer later corrections to an admin. Admins can add or correct entries on non-cancelled dates even after the event ends. Warn on closed terms. The payer sees their own guest in History, even without an RSVP. A venue-change notice includes a deadline, amount and captain contact. Recording from Attendance saves the charge immediately. Back and successful addition both preserve unsaved roll-call marks.

## Design recommendations awaiting club confirmation

These are recommendations, separate from confirmed club policy. The club-wide commitment, fee, waitlist, captain self-removal and absent-payer decisions are settled.

1. **Brand-new late joins.** For paid events allow an explicit priced join until start if nobody eligible is waiting. This makes an event created at 16:00 for 18:00 usable. Keep existing non-paid settings. A waiting player always has to claim.
2. **Captain override.** Let the captain add a different, consenting player before start after showing which offers will end. Never turn a waiting player into a paying one through **Add Member**. After start use **Record Player** for someone who actually came, even if they had been waiting.
3. **Launch.** Verify outstanding bookings first. Use one clean cutover when possible. Protect dates already booked on the old terms until they finish. No standing policy selector.

**Stop rule.** If A solves the club’s current problem, stop there. Build B for recurring access control. Build C when a real guest cannot be recorded and billed properly without it. Neither A nor B requires a change to guest ownership.
