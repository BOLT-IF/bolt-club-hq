import "./attendance.css";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";

import { ApiError } from "../../../api/client";
import {
  ChevronRightIcon,
  EmptyState,
  ErrorState,
  Skeleton,
  StatusChip,
  type StatusTone,
} from "../../../components/ui";
import { navigate } from "../../../lib/navigate";
import {
  fetchMyAttendanceHistory,
  type MemberAttendanceHistory,
  type MemberAttendanceItem,
} from "./api";

const TZ = "Europe/Stockholm";
const eventDate = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: TZ,
});

const kr = (sek: number): string => `${sek < 0 ? "−" : ""}${String(Math.abs(sek))} kr`;

const GUEST_STATUS_LABEL: Record<string, string> = {
  requested: "Requested",
  waitlisted: "Waitlisted",
  offered: "Spot Offered",
  cancelled: "Cancelled",
  declined: "Not Going",
};

const REASON_LABEL: Record<string, string> = {
  adhoc: "Event Fee",
  guest: "Guest Fee",
  club_fee: "Club Fee",
  manual: "Charge",
  waiver: "Waiver",
  pass: "Season Pass",
  revocation: "Pass Revoked",
  opening_balance: "Opening Balance",
};

function isUpcomingEvent(item: MemberAttendanceItem): boolean {
  return item.isUpcoming === true;
}

function statusBadge(item: MemberAttendanceItem): { tone: StatusTone; text: string } {
  if (item.eventStatus === "cancelled") {
    return { tone: "neutral", text: "Event Cancelled" };
  }
  const r = item.rsvp;
  if (!r) {
    if (item.guests.length > 0) {
      const allInactive = item.guests.every(
        (g) => g.status === "cancelled" || g.status === "late_cancelled" || g.status === "declined",
      );
      return allInactive
        ? { tone: "neutral", text: "Guest Only" }
        : { tone: "info", text: "Guest Only" };
    }
    return { tone: "neutral", text: "Ledger Entry" };
  }
  if (r.status === "confirmed") {
    if (isUpcomingEvent(item)) {
      return { tone: "info", text: "Confirmed" };
    }
    if (r.effectiveAttendance === "no_show") {
      return { tone: "danger", text: "No Show" };
    }
    return { tone: "success", text: "Attended" };
  }
  if (r.status === "late_cancelled") {
    return item.bookingPolicy !== "v2" && r.refilled
      ? { tone: "info", text: "Spot Refilled" }
      : { tone: "warning", text: "Late Cancelled" };
  }
  if (r.status === "cancelled") {
    return { tone: "neutral", text: "Cancelled" };
  }
  if (r.status === "declined") {
    return { tone: "neutral", text: "Not Going" };
  }
  if (r.status === "waitlisted") return { tone: "info", text: "Waitlisted" };
  if (r.status === "offered") return { tone: "info", text: "Spot Offered" };
  return { tone: "neutral", text: "Requested" };
}

function summarizeHistory(items: readonly MemberAttendanceItem[]): string {
  let attended = 0;
  let lateCancelled = 0;
  let cancelled = 0;
  let noShow = 0;
  let upcoming = 0;
  let guestOnly = 0;
  for (const item of items) {
    if (!item.rsvp && item.guests.length > 0) {
      guestOnly += 1;
      continue;
    }
    const label = statusBadge(item).text;
    const hasLateFact =
      item.rsvp !== null &&
      ((item.rsvp.firstLateCancelledAt !== undefined && item.rsvp.firstLateCancelledAt !== null) ||
        item.rsvp.status === "late_cancelled");
    if (hasLateFact) lateCancelled += 1;

    if (isUpcomingEvent(item)) {
      upcoming += 1;
      continue;
    }
    if (label === "Attended") attended += 1;
    else if (label === "Event Cancelled" || label === "Cancelled") cancelled += 1;
    else if (label === "No Show") noShow += 1;
  }
  const parts: string[] = [];
  if (attended > 0) parts.push(`${String(attended)} Attended`);
  if (lateCancelled > 0) parts.push(`${String(lateCancelled)} Late Cancelled`);
  if (cancelled > 0) parts.push(`${String(cancelled)} Cancelled`);
  if (noShow > 0) parts.push(`${String(noShow)} No Show`);
  if (upcoming > 0) parts.push(`${String(upcoming)} Upcoming`);
  if (guestOnly > 0) {
    parts.push(`${String(guestOnly)} ${guestOnly === 1 ? "Guest Event" : "Guest Events"}`);
  }
  if (parts.length === 0) {
    parts.push(`${String(items.length)} ${items.length === 1 ? "Event" : "Events"}`);
  }
  return parts.join(" · ");
}

function spaLink(path: string) {
  return (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigate(path);
  };
}

function HistoryCard({
  item,
  highlighted,
  itemRef,
}: {
  readonly item: MemberAttendanceItem;
  readonly highlighted: boolean;
  readonly itemRef?: ((el: HTMLLIElement | null) => void) | undefined;
}) {
  const badge = statusBadge(item);
  const canOpen = item.canOpenEvent !== false;
  const eventPath = `/events/${encodeURIComponent(item.shareSlug)}`;
  const isGuestOnly = !item.rsvp && item.guests.length > 0;

  return (
    <li
      ref={itemRef}
      className="bcq-history__item"
      data-highlighted={highlighted ? "true" : undefined}
    >
      <div className="bcq-history__card-main">
        <div className="bcq-history__card-body">
          <div className="bcq-history__row">
            {canOpen ? (
              <a className="bcq-history__title" href={eventPath} onClick={spaLink(eventPath)}>
                {item.title}
              </a>
            ) : (
              <span className="bcq-history__title bcq-history__title--static">{item.title}</span>
            )}
            <div className="bcq-history__chips">
              <StatusChip tone={badge.tone}>{badge.text}</StatusChip>
              {item.rsvp?.firstLateCancelledAt && item.rsvp.status !== "late_cancelled" ? (
                <StatusChip tone="warning">Late Cancelled</StatusChip>
              ) : null}
            </div>
          </div>

          <div className="bcq-history__meta">
            <time dateTime={item.startsAt}>{eventDate.format(new Date(item.startsAt))}</time>
            {item.location ? ` · ${item.location}` : null}
          </div>

          <p className="bcq-history__fee-line">
            <span className="bcq-history__fee-amount">{kr(item.netChargedSek)}</span>
            {" · "}
            <span>{item.why}</span>
          </p>

          {!canOpen ? (
            <p className="bcq-history__restricted">
              {isGuestOnly
                ? "Guest billing record · Event roster is restricted"
                : "Event roster is restricted"}
            </p>
          ) : null}
        </div>

        {canOpen ? (
          <span className="bcq-history__chevron" aria-hidden="true">
            <ChevronRightIcon />
          </span>
        ) : null}
      </div>

      {item.guests.length > 0 ? (
        <ul className="bcq-history__guests" aria-label="Guests">
          {item.guests.map((g) => (
            <li key={g.id} className="bcq-history__guest-row">
              <span>
                Guest: <strong>{g.name}</strong> —{" "}
                {g.status === "confirmed"
                  ? isUpcomingEvent(item)
                    ? "Confirmed"
                    : g.effectiveAttendance === "no_show"
                      ? "No Show"
                      : "Attended"
                  : g.status === "late_cancelled"
                    ? item.bookingPolicy !== "v2" && g.refilled
                      ? "Spot Refilled"
                      : "Late Cancelled"
                    : (GUEST_STATUS_LABEL[g.status] ?? g.status)}
              </span>
              {g.isIndependent ? <StatusChip tone="neutral">Independent</StatusChip> : null}
            </li>
          ))}
        </ul>
      ) : null}

      {item.ledgerEntries.length > 0 ? (
        <ul className="bcq-history__ledger" aria-label="Linked ledger entries">
          {item.ledgerEntries.map((entry) => {
            const label = REASON_LABEL[entry.reason] ?? entry.reason;
            return (
              <li key={entry.id} className="bcq-history__ledger-row">
                <span>
                  {entry.kind === "reversal" ? `Reversal: ${label.toLowerCase()}` : label}
                  {entry.note ? ` (${entry.note})` : ""}
                </span>
                <span className="bcq-history__sum">{kr(entry.amountSek)}</span>
              </li>
            );
          })}
          <li className="bcq-history__ledger-row">
            <a className="bcq-history__money-link" href="/money" onClick={spaLink("/money")}>
              <span>View in Money</span>
              <ChevronRightIcon />
            </a>
          </li>
        </ul>
      ) : null}
    </li>
  );
}

/** Member attendance & "why" history screen (PLAN §9, S8.2). */
export function AttendanceHistoryPage() {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; forbidden: boolean }
    | { status: "ready"; history: MemberAttendanceHistory }
  >({ status: "loading" });

  const focusEventId =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("eventId")
      : null;
  const highlightedRef = useRef<HTMLLIElement | null>(null);
  const scrolledRef = useRef<string | null>(null);

  useEffect(() => {
    if (state.status !== "ready" || !focusEventId || scrolledRef.current === focusEventId) return;
    if (highlightedRef.current) {
      scrolledRef.current = focusEventId;
      if (typeof highlightedRef.current.scrollIntoView === "function") {
        highlightedRef.current.scrollIntoView({ block: "nearest" });
      }
    }
  }, [state.status, focusEventId]);

  const load = useCallback((signal?: AbortSignal) => {
    fetchMyAttendanceHistory(signal)
      .then((history) => {
        setState({ status: "ready", history });
      })
      .catch((error: unknown) => {
        if (signal?.aborted) return;
        setState({
          status: "error",
          forbidden: error instanceof ApiError && error.status === 403,
        });
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load]);

  return (
    <section aria-labelledby="history-title" className="bcq-history">
      <div className="bcq-history__header">
        <h1 id="history-title" className="bcq-page__title">
          Attendance History
        </h1>
        {state.status === "ready" && state.history.items.length > 0 ? (
          <p className="bcq-history__summary">{summarizeHistory(state.history.items)}</p>
        ) : null}
      </div>

      {state.status === "loading" ? <Skeleton label="Loading your attendance history" /> : null}

      {state.status === "error" ? (
        <ErrorState
          title="Couldn't Load Attendance History"
          onRetry={() => {
            setState({ status: "loading" });
            load();
          }}
        >
          {state.forbidden
            ? "You can only view your own attendance history."
            : "Check your connection and try again."}
        </ErrorState>
      ) : null}

      {state.status === "ready" ? (
        state.history.items.length === 0 ? (
          <EmptyState title="No Attendance History Yet">
            Your past and upcoming event RSVPs, attendance, and charges will appear here.
          </EmptyState>
        ) : (
          <ul className="bcq-history__list" aria-label="Attendance and charge history">
            {state.history.items.map((item) => (
              <HistoryCard
                key={item.eventId}
                item={item}
                highlighted={focusEventId === item.eventId}
                itemRef={
                  focusEventId === item.eventId
                    ? (el) => {
                        highlightedRef.current = el;
                      }
                    : undefined
                }
              />
            ))}
          </ul>
        )
      ) : null}
    </section>
  );
}
