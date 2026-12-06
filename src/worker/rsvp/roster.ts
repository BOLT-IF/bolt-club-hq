import { and, asc, eq, inArray } from "drizzle-orm";

import { guest, rsvp } from "../../../db/schema";
import type { Candidate, Roster } from "../../domain/allocation";
import type { Tx } from "../core/db/client";
import type { EventRow, GuestRow } from "./model";

/**
 * Shared roster loader (#137). It previously existed three times — capacity.ts,
 * claim.ts and postclose.ts — with identical queries and candidate mapping and
 * only the returned projection differing. One implementation now; each caller
 * reads the fields it needs. (close.ts's inline scan deliberately omits
 * "offered": no offers exist before close, and it is not a copy of this loader.)
 */
export const ACTIVE_STATUSES = ["requested", "confirmed", "waitlisted", "offered"] as const;

export async function loadRoster(tx: Tx, e: EventRow) {
  const members = await tx
    .select()
    .from(rsvp)
    .where(and(eq(rsvp.eventId, e.id), inArray(rsvp.status, [...ACTIVE_STATUSES])))
    .orderBy(asc(rsvp.requestedAt), asc(rsvp.id));

  const rsvpIds = members.map((m) => m.id);
  const guests: GuestRow[] =
    rsvpIds.length === 0
      ? []
      : await tx
          .select()
          .from(guest)
          .where(and(inArray(guest.rsvpId, rsvpIds), inArray(guest.status, [...ACTIVE_STATUSES])))
          .orderBy(asc(guest.requestedAt), asc(guest.id));

  const confirmed: Candidate[] = [];
  const waitlist: Candidate[] = [];

  for (const m of members) {
    const candidate: Candidate = {
      kind: "member",
      id: m.id,
      tier: e.kind === "series" && m.tier === 1 ? 1 : 2,
      requestedAt: m.requestedAt.getTime(),
    };
    if (m.status === "confirmed") confirmed.push(candidate);
    else waitlist.push(candidate);
  }

  for (const g of guests) {
    const candidate: Candidate = {
      kind: "guest",
      id: g.id,
      hostId: g.rsvpId,
      tier: 3,
      requestedAt: g.requestedAt.getTime(),
    };
    if (g.status === "confirmed") confirmed.push(candidate);
    else waitlist.push(candidate);
  }

  return {
    roster: { capacity: e.capacity, confirmed, waitlist } satisfies Roster,
    rsvpIds,
    memberById: new Map(members.map((m) => [m.id, m])),
    guestById: new Map(guests.map((g) => [g.id, g])),
    guests,
  };
}
