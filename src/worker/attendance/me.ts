import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { event, guest, ledgerEntry, member, rsvp } from "../../../db/schema";
import { contextMiddleware } from "../core/context";
import type { Db } from "../core/db/client";
import { requireGuard } from "../core/permissions";
import { canAccessEvent } from "../events/audience";
import type { AppEnv } from "../types";
import type { MarkableAttendance, StoredAttendance } from "./model";

export interface MemberAttendanceGuest {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly tier: number;
  readonly requestedAt: string;
  readonly firstLateCancelledAt: string | null;
  readonly refilled: boolean;
  readonly attendance: StoredAttendance;
  readonly effectiveAttendance: MarkableAttendance | null;
  readonly isIndependent: boolean;
}

export interface MemberAttendanceRsvp {
  readonly id: string;
  readonly status: string;
  readonly tier: number;
  readonly requestedAt: string;
  readonly confirmedAt: string | null;
  readonly cancelledAt: string | null;
  readonly firstLateCancelledAt: string | null;
  readonly refilled: boolean;
  readonly attendance: StoredAttendance;
  readonly effectiveAttendance: MarkableAttendance | null;
}

export interface MemberAttendanceLedgerEntry {
  readonly id: string;
  readonly kind: "charge" | "payment" | "reversal" | "adjustment";
  readonly reason: string;
  readonly amountSek: number;
  readonly note: string;
  readonly createdAt: string;
  readonly guestId: string | null;
  readonly reversesEntryId: string | null;
}

export interface MemberAttendanceItem {
  readonly eventId: string;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly location: string | null;
  readonly shareSlug: string;
  readonly eventStatus: "scheduled" | "closed" | "cancelled" | "completed";
  readonly adhocFee: number;
  readonly kind: "series" | "member_oneoff" | "admin_oneoff";
  readonly bookingPolicy: "legacy" | "v2";
  readonly isUpcoming: boolean;
  readonly canOpenEvent: boolean;
  readonly rsvp: MemberAttendanceRsvp | null;
  readonly guests: readonly MemberAttendanceGuest[];
  readonly ledgerEntries: readonly MemberAttendanceLedgerEntry[];
  readonly netChargedSek: number;
  readonly why: string;
}

function effectiveOf(
  status: string,
  attendance: StoredAttendance,
  isUpcoming: boolean,
): MarkableAttendance | null {
  if (status !== "confirmed" || isUpcoming) return null;
  return attendance === "unknown" ? "attended" : attendance;
}

function explainEventWhy(input: {
  eventStatus: "scheduled" | "closed" | "cancelled" | "completed";
  eventKind: "series" | "member_oneoff" | "admin_oneoff";
  bookingPolicy: "legacy" | "v2";
  adhocFee: number;
  adhocFeeMode: "per_person" | "total";
  settledShareSek: number | null;
  rsvp: MemberAttendanceRsvp | null;
  guests: readonly MemberAttendanceGuest[];
  ledgerEntries: readonly MemberAttendanceLedgerEntry[];
  netChargedSek: number;
  guestNetChargedSek?: number;
}): string {
  const {
    eventStatus,
    eventKind,
    bookingPolicy,
    adhocFee,
    adhocFeeMode,
    settledShareSek,
    rsvp: r,
    guests,
    ledgerEntries,
    netChargedSek,
    guestNetChargedSek = 0,
  } = input;
  if (eventStatus === "cancelled") {
    return ledgerEntries.length > 0 && netChargedSek === 0
      ? "Event cancelled — all charges reversed."
      : "Event cancelled — no charge.";
  }
  if (!r) {
    if (guests.length > 0) {
      const allGuestsCancelled = guests.every(
        (g) => g.status === "cancelled" || g.status === "late_cancelled",
      );
      if (
        allGuestsCancelled &&
        ledgerEntries.some((e) => e.kind === "reversal") &&
        netChargedSek === 0
      ) {
        return "Guest entry cancelled — charge reversed.";
      }
      return netChargedSek > 0
        ? "Guest charge — you did not attend."
        : "Guest recorded — no charge.";
    }
    return netChargedSek !== 0
      ? `Adjusted on ledger (${String(netChargedSek)} kr).`
      : "Ledger activity recorded.";
  }
  if (r.status === "confirmed") {
    if (bookingPolicy === "v2" && r.firstLateCancelledAt !== null) {
      if (r.tier === 1) {
        return "Returned after late cancellation — covered by season pass (0 kr).";
      }
      if (netChargedSek > 0) {
        return `Returned after late cancellation — original ${String(netChargedSek)} kr charge applied (no extra fee).`;
      }
      return "Returned after late cancellation — no charge.";
    }
    if (r.tier === 1) {
      return r.attendance === "no_show"
        ? "Covered by season pass (marked no-show, no extra fee)."
        : "Covered by season pass (0 kr event fee).";
    }
    if (adhocFee === 0 || eventKind === "member_oneoff") {
      if (
        eventKind === "admin_oneoff" &&
        adhocFeeMode === "total" &&
        settledShareSek === null &&
        eventStatus === "scheduled"
      ) {
        return "Confirmed spot — share set when RSVPs close.";
      }
      return "Confirmed spot — free event (0 kr).";
    }
    if (bookingPolicy === "v2") {
      const amount = netChargedSek > 0 ? netChargedSek : adhocFee;
      const feeKind = adhocFeeMode === "total" ? "share" : "drop-in fee";
      return r.attendance === "no_show"
        ? `Confirmed spot, marked no-show — ${String(amount)} kr charge stands.`
        : `Confirmed spot — ${String(amount)} kr ${feeKind}.`;
    }
    return r.attendance === "no_show"
      ? `Confirmed spot, marked no-show — ${String(adhocFee)} kr charge stands.`
      : `Confirmed spot — ${String(adhocFee)} kr event fee.`;
  }
  if (r.status === "late_cancelled") {
    if (bookingPolicy === "v2") {
      if (netChargedSek > 0) {
        return `Late cancelled — ${String(netChargedSek)} kr charge stands.`;
      }
      if (ledgerEntries.some((e) => e.kind === "reversal")) {
        return "Late cancelled — charge reversed.";
      }
      if (r.tier === 1) {
        return "Late cancelled — covered by season pass (0 kr).";
      }
      return "Late cancelled — free event (0 kr).";
    }
    if (r.refilled) return "Late-cancelled, spot refilled — charge reversed.";
    if (adhocFee === 0 || eventKind === "member_oneoff") {
      return "Late-cancelled — free event (0 kr).";
    }
    return `Late-cancelled, spot not refilled — ${String(adhocFee)} kr charge stands.`;
  }
  if (r.status === "cancelled") {
    if (netChargedSek === 0 && guestNetChargedSek > 0) {
      return `Your spot cancelled — guest charge (${String(guestNetChargedSek)} kr) stands.`;
    }
    return ledgerEntries.some((e) => e.kind === "reversal")
      ? "Cancelled within free-cancel window — charge reversed."
      : "Cancelled in time — no charge.";
  }
  if (r.status === "declined") {
    if (netChargedSek === 0 && guestNetChargedSek > 0) {
      return `Not going — guest charge (${String(guestNetChargedSek)} kr) stands.`;
    }
    return "Not going — no charge.";
  }
  if (netChargedSek === 0 && guestNetChargedSek > 0) {
    return `Not confirmed (${r.status}) — guest charge (${String(guestNetChargedSek)} kr) stands.`;
  }
  return `Not confirmed (${r.status}) — no charge.`;
}

export async function loadMemberAttendanceHistory(
  db: Db,
  memberId: string,
  now: Date = new Date(),
): Promise<{ items: MemberAttendanceItem[] }> {
  const rsvps = await db.select().from(rsvp).where(eq(rsvp.memberId, memberId));
  const guestRows = await db.select().from(guest).where(eq(guest.hostMemberId, memberId));

  const ledgerRows = await db
    .select()
    .from(ledgerEntry)
    .where(and(eq(ledgerEntry.memberId, memberId), isNotNull(ledgerEntry.eventId)));

  const eventIds = [
    ...new Set([
      ...rsvps.map((r) => r.eventId),
      ...guestRows.map((g) => g.eventId),
      ...ledgerRows.flatMap((l) => (l.eventId ? [l.eventId] : [])),
    ]),
  ];

  if (eventIds.length === 0) return { items: [] };

  const events = await db
    .select()
    .from(event)
    .where(inArray(event.id, eventIds))
    .orderBy(desc(event.startsAt), desc(event.id));

  const [actorRow] = await db
    .select({ id: member.id, role: member.role, status: member.status })
    .from(member)
    .where(eq(member.id, memberId))
    .limit(1);
  const actor = actorRow ? { ...actorRow, seriesIds: [] } : null;
  const canOpenEntries = await Promise.all(
    events.map(async (ev) => [ev.id, await canAccessEvent(db, actor, ev)] as const),
  );
  const canOpenByEventId = new Map(canOpenEntries);

  const rsvpByEvent = new Map(rsvps.map((r) => [r.eventId, r]));

  const eventById = new Map(events.map((ev) => [ev.id, ev]));
  const isEventUpcoming = (ev: (typeof events)[number] | undefined) =>
    ev !== undefined &&
    ev.startsAt.getTime() > now.getTime() &&
    ev.status !== "cancelled" &&
    ev.status !== "completed";

  const guestsByEvent = new Map<string, MemberAttendanceGuest[]>();
  for (const g of guestRows) {
    const ev = eventById.get(g.eventId);
    const upcoming = isEventUpcoming(ev);
    const list = guestsByEvent.get(g.eventId) ?? [];
    list.push({
      id: g.id,
      name: g.name,
      status: g.status,
      tier: g.tier,
      requestedAt: g.requestedAt.toISOString(),
      firstLateCancelledAt: g.firstLateCancelledAt ? g.firstLateCancelledAt.toISOString() : null,
      refilled: g.refilled,
      attendance: g.attendance,
      effectiveAttendance: effectiveOf(g.status, g.attendance, upcoming),
      isIndependent: g.rsvpId === null,
    });
    guestsByEvent.set(g.eventId, list);
  }
  for (const list of guestsByEvent.values()) {
    list.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id));
  }

  const ledgerByEvent = new Map<string, MemberAttendanceLedgerEntry[]>();
  for (const row of ledgerRows) {
    if (!row.eventId) continue;
    const list = ledgerByEvent.get(row.eventId) ?? [];
    list.push({
      id: row.id,
      kind: row.kind,
      reason: row.reason,
      amountSek: row.amountSek,
      note: row.note,
      createdAt: row.createdAt.toISOString(),
      guestId: row.guestId,
      reversesEntryId: row.reversesEntryId,
    });
    ledgerByEvent.set(row.eventId, list);
  }
  for (const list of ledgerByEvent.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  const items: MemberAttendanceItem[] = events.map((ev) => {
    const r = rsvpByEvent.get(ev.id) ?? null;
    const upcoming = isEventUpcoming(ev);
    const rsvpView: MemberAttendanceRsvp | null = r
      ? {
          id: r.id,
          status: r.status,
          tier: r.tier,
          requestedAt: r.requestedAt.toISOString(),
          confirmedAt: r.confirmedAt ? r.confirmedAt.toISOString() : null,
          cancelledAt: r.cancelledAt ? r.cancelledAt.toISOString() : null,
          firstLateCancelledAt: r.firstLateCancelledAt
            ? r.firstLateCancelledAt.toISOString()
            : null,
          refilled: r.refilled,
          attendance: r.attendance,
          effectiveAttendance: effectiveOf(r.status, r.attendance, upcoming),
        }
      : null;
    const guests = guestsByEvent.get(ev.id) ?? [];
    const entries = ledgerByEvent.get(ev.id) ?? [];
    const netChargedSek = entries.reduce((sum, e) => sum + e.amountSek, 0);
    const memberNetChargedSek = entries
      .filter((e) => e.guestId === null)
      .reduce((sum, e) => sum + e.amountSek, 0);
    const effectiveFee = ev.adhocFeeMode === "total" ? (ev.settledShareSek ?? 0) : ev.adhocFee;

    return {
      eventId: ev.id,
      title: ev.title,
      startsAt: ev.startsAt.toISOString(),
      endsAt: ev.endsAt.toISOString(),
      location: ev.location,
      shareSlug: ev.shareSlug,
      eventStatus: ev.status,
      adhocFee: ev.adhocFee,
      kind: ev.kind,
      bookingPolicy: ev.bookingPolicy,
      isUpcoming: upcoming,
      canOpenEvent: canOpenByEventId.get(ev.id) ?? false,
      rsvp: rsvpView,
      guests,
      ledgerEntries: entries,
      netChargedSek,
      why: explainEventWhy({
        eventStatus: ev.status,
        eventKind: ev.kind,
        bookingPolicy: ev.bookingPolicy,
        adhocFee: effectiveFee,
        adhocFeeMode: ev.adhocFeeMode,
        settledShareSek: ev.settledShareSek,
        rsvp: rsvpView,
        guests,
        ledgerEntries: r ? entries.filter((e) => e.guestId === null) : entries,
        netChargedSek: r ? memberNetChargedSek : netChargedSek,
        guestNetChargedSek: netChargedSek - memberNetChargedSek,
      }),
    };
  });

  return { items };
}

function actorId(c: Context<AppEnv>): string {
  const actor = c.var.actor;
  if (!actor) throw new Error("me/attendance: route reached without an actor");
  return actor.id;
}

export const meAttendanceRoutes = new Hono<AppEnv>()
  .use("/me/attendance/*", contextMiddleware())
  .get("/me/attendance", requireGuard("member", { allowInactive: true }), async (c) => {
    const me = actorId(c);
    const asked = c.req.query("memberId");
    if (asked !== undefined && asked !== me) {
      return c.json({ error: "forbidden" }, 403);
    }
    const data = await loadMemberAttendanceHistory(c.var.db, me, c.var.clock.now());
    return c.json(data);
  });
