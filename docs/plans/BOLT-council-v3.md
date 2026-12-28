# BOLT · Council review and decision record

28 December 2026 · Reviewed the working tree at d1d5496, the [original proposals](./RESTRICTED-SERIES-ROSTER-PLAN-v1.md#L338), [earlier council](./RESTRICTED-SERIES-ROSTER-COUNCIL.md#L70), [v2 draft](./restricted-series-roster-plan-v2-draft.md) and Ashok’s subsequent club-wide decisions.

**Verdict.** Build A as a standalone change. B solves a real but separate access problem. C is the largest structural change. Hold C until the club is ready to support independent guest billing and corrections. Retire the v1 five-PR sequence, the proposed pass-tier refill patch and the distinction between manual and organic replacements for the new paid-event policy.

[Design brief](./BOLT-booking-design-v3.md) · [Acceptance checks](./BOLT-delivery-checks-v3.md) · [Try the mockups](./BOLT-booking-walkthrough.html)

## The case for starting again

The rebuild advocate argued for throwing out the combined design. Four questions are sufficient. Who can request a spot? Who has committed? Who owes money for a seat? Who actually played?

A clean rewrite of the software would still need the working close-time allocator, serialized seat claims, pass coverage, append-only balances and attendance. It would also require migration of historical bookings and charges. **The council chose to rebuild the booking experience on those existing foundations.** One visible RSVP card and one rule for what a tap authorizes solve problems that a smaller copy change leaves intact.

| Candidate | Member clarity | Financial safety | Cost and verdict |
| --- | --- | --- | --- |
| Change the text and extend the current promotion cutoff | A waitlist tap can still trigger a charge. An instant event can be closed to its first player. | Current refill and organizer paths still reverse fees. | Small, fails the stated goal. |
| Implement the combined v1 or v2 sequence | Adds access, walk-ins and billing rules together. | V1 conflicts with today’s policy. V2 postpones parts of the organizer changes that A requires. | Too much coupled work. Reject. |
| Rewrite the application | Same visible experience achievable with existing components. | Replaces proven booking and money paths while migrating history. | No demonstrated payoff. Reject. |
| Release A independently, then B and C by need | One commitment rule and one clear next action per seat. | Protects booking intent and exact charge identity, including organizer actions. | Smallest complete change that meets the club’s goal. |

## Three rounds and a final check

Three independent agents covered rebuild and scope, mobile UX and club dynamics, and financial and roster integrity. The lead reviewed the source, tested the prototype, adjudicated conflicts and wrote each revision. The review covered design and local examples only.

### Round 1 · Reject v2 for implementation

All three reviewers independently found the same counterexample. Mira chooses **Join Waitlist** as someone cancels. [The client submits the same action for multiple choices](../../src/app/components/rsvp/postclose.tsx#L341). [The worker decides whether to bill based on availability when it receives the request](../../src/worker/rsvp/postclose.ts#L323). The design now binds action, target, status and cost. A free tap stays free.

The council also moved necessary organizer safeguards into A. [The existing removal path](../../src/worker/rsvp/organizer.ts#L391) can reach unrelated charges. [Rejoining overwrites RSVP state](../../src/worker/rsvp/postclose.ts#L345) and [History can say no charge](../../src/worker/attendance/me.ts#L133) while the earlier fee remains. The [instant event rule](../../src/worker/events/oneoff-rules.ts#L226) and [join cutoff](../../src/worker/rsvp/postclose.ts#L309) can together block every new self-service booking.

### Round 2 · Keep the split and narrow the changes

- **Rebuild advocate.** Removed automatic withdrawal of future bookings on pass revocation, unrestricted historical corrections in A, and unrelated pass-cap work from the critical path. Keep the existing downgrade behavior. Preserve the earlier fee when a returning player is later removed for club reasons.
- **Mobile reviewer.** Combined the two competing post-close views. Preserve Leave Waitlist, recover a lost response at 17:59, label the general price separately from pass coverage, and give new guest charges an explicit target. Include the effects of alternate capacity controls.
- **Money reviewer.** Freeze an already processed deadline, protect commitments from adverse edits and scope a reversal to the affected confirmation. Address cached names and notices held by a different actor. Keep earlier event terms through completion when necessary.

### Round 3 · Challenge the revised flows

The rebuild advocate approved A and asked for distinct identities on reissued offers. The financial reviewer required a guard against price changes crossing paid and free rules, and against downgrading an overdue booking before its close is processed. Both are in A05, A06 and A10. A pass revoked one minute before close remains an explicit existing risk. No new penalty or withdrawal rule was assumed.

The mobile reviewer approved the direction and caught two prototype errors. Cancelling after claiming should take the roster from 8 to 7, and leaving after losing a claim should leave it at 8. Both were fixed and retested. The final checks verified the specific revisions. The implementation and rollout gates remain open.

## Evidence and limits

A local Chromium run exercised all nine offline examples at 320 × 600, 375 × 667 and 1280 × 840. Additional assertions checked seat counts across consecutive actions, keyboard dismissal and the absence of personal price or refund language in the pass-only cancellation. This preview uses sample data. It cannot verify live concurrency, actual fees, delivery of notifications, physical devices, accessibility across assistive technologies or database migration behavior.

The three operational items at the end of the brief remain proposals until confirmed. The review does not authorize implementation. No repository files, GitHub issues, live bookings or account balances were changed.
