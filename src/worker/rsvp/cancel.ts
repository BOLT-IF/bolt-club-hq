import { and, eq, gt, inArray, isNull, ne } from "drizzle-orm";

import { event, guest, rsvp } from "../../../db/schema";
import { lockMatchingDeactivation } from "../members/deactivation";
import type { RsvpCancelPort } from "../members/rsvp-cancel";
import { isInMaterialChangeWindow, reverseMemberEventCharges } from "./eventchange";
import { recordLateCancellationCharge } from "./late-cancellation";
import { cancelMemberRsvps, fillInstant } from "./model";
import { lockBookingEvent } from "./offers";
import { lateCancelRsvp, runPromotionAndRefill } from "./postclose";
import { resolveEventBookingPolicy } from "./policy";

export { cancelMemberRsvps };

const ACTIVE = ["requested", "confirmed", "waitlisted", "offered"] as const;

/**
 * Production `rsvp.cancel` port (PLAN §6.7, S2.1/S4.2/S4.4a): cancels pre-close RSVPs for free,
 * runs post-close late-cancel (with guest cascade, promotion, and refill) on future closed events,
 * and cancels future independent guests owned by the member.
 */
export const realRsvpCancel: RsvpCancelPort = {
  cancelFutureRsvps: async (input) => {
    await cancelMemberRsvps(input.db, input.clock, input);
    const remaining = await input.db
      .select({ eventId: rsvp.eventId })
      .from(rsvp)
      .where(and(eq(rsvp.memberId, input.memberId), inArray(rsvp.status, [...ACTIVE])));
    for (const { eventId } of remaining) {
      await lateCancelRsvp(input.db, input.clock, {
        eventId,
        memberId: input.memberId,
        enforceAccess: false,
        ...(input.requireDeactivation ? { deactivatedAt: input.at } : {}),
      });
    }

    const indepRows = await input.db
      .select({ eventId: guest.eventId })
      .from(guest)
      .innerJoin(event, eq(event.id, guest.eventId))
      .where(
        and(
          eq(guest.hostMemberId, input.memberId),
          isNull(guest.rsvpId),
          inArray(guest.status, [...ACTIVE]),
          gt(event.startsAt, input.at),
          ne(event.status, "cancelled"),
        ),
      );

    const eventIds = [...new Set(indepRows.map((row) => row.eventId))];
    if (eventIds.length === 0) return;

    // One clock for every seat: promotion/refill and ledger entries happen now; only the
    // cancellation stamps and window checks use the historical `input.at`.
    const clock = input.clock;
    for (const eventId of eventIds) {
      await input.db.transaction(async (tx) => {
        const e = await lockBookingEvent(tx, eventId);
        if (!e || e.status === "cancelled" || e.startsAt <= input.at) return;
        if (
          input.requireDeactivation &&
          !(await lockMatchingDeactivation(tx, input.memberId, input.at))
        ) {
          return;
        }

        const activeIndep = await tx
          .select()
          .from(guest)
          .where(
            and(
              eq(guest.eventId, e.id),
              eq(guest.hostMemberId, input.memberId),
              isNull(guest.rsvpId),
              inArray(guest.status, [...ACTIVE]),
            ),
          );
        if (activeIndep.length === 0) return;

        if (e.status === "scheduled") {
          let freedInstant = false;
          for (const g of activeIndep) {
            if (g.status === "confirmed") freedInstant = true;
            await tx
              .update(guest)
              .set({
                status: "cancelled",
                cancelledAt: input.at,
                offerId: null,
                activeChargeEntryId: null,
              })
              .where(eq(guest.id, g.id));
          }
          if (e.allocationMode === "instant" && freedInstant) {
            await fillInstant(tx, clock, e);
          }
          return;
        }

        if (e.status === "closed") {
          const freeWindow = isInMaterialChangeWindow(e, input.at);
          let freedConfirmed = false;
          for (const g of activeIndep) {
            const wasConfirmed = g.status === "confirmed";
            if (wasConfirmed && freeWindow) {
              await reverseMemberEventCharges(tx, clock, {
                eventId: e.id,
                memberId: input.memberId,
                guestId: g.id,
                keyPrefix: "free-cancel",
              });
            }
            const isLate = wasConfirmed && !freeWindow;
            if (isLate && resolveEventBookingPolicy(e) === "v2") {
              await recordLateCancellationCharge(tx, clock, g, input.at);
            }
            await tx
              .update(guest)
              .set({
                status: isLate ? "late_cancelled" : "cancelled",
                cancelledAt: input.at,
                ...(isLate ? { firstLateCancelledAt: g.firstLateCancelledAt ?? input.at } : {}),
                offerId: null,
                activeChargeEntryId: null,
              })
              .where(eq(guest.id, g.id));
            if (wasConfirmed) freedConfirmed = true;
          }
          if (freedConfirmed) {
            await runPromotionAndRefill(tx, clock, e);
          }
        }
      });
    }
  },
};
