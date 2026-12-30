import { useCallback, useEffect, useId, useRef, useState } from "react";

import { ApiError, apiFetch, isFinalRefusal, newIdempotencyKey } from "../../api/client";
import type { EventDetail } from "../../api/events";
import { navigate } from "../../lib/navigate";
import { formatRsvpAt } from "../../routes/events/format";
import type { SlotProps } from "../../routes/events/slots";
import { noteRsvpSaved } from "../install";
import {
  BottomSheet,
  Button,
  ConfirmDialog,
  Skeleton,
  StatusChip,
  Stepper,
  useToast,
  type StatusTone,
} from "../ui";
import {
  cancelRsvp,
  declineRsvp,
  getMyRsvpState,
  getPostCloseState,
  isPaidClubEvent,
  notifyRsvpUpdated,
  putRsvp,
  RSVP_UPDATED_EVENT,
  type PostCloseRsvpState,
  type RsvpGuestView,
  type RsvpStatus,
  type RsvpView,
} from "./api";
import "./rsvp.css";

const LABEL: Record<RsvpStatus, string> = {
  requested: "Requested",
  confirmed: "Confirmed",
  waitlisted: "Waitlisted",
  offered: "Spot Offered",
  cancelled: "Cancelled",
  late_cancelled: "Late Cancelled",
  declined: "Not Going",
};

const TONE: Record<RsvpStatus, StatusTone> = {
  requested: "info",
  confirmed: "success",
  waitlisted: "warning",
  offered: "warning",
  cancelled: "neutral",
  late_cancelled: "neutral",
  declined: "neutral",
};

const ERRORS: Record<string, string> = {
  rsvp_closed: "RSVPs for this event have closed.",
  rsvp_not_closed: "RSVPs have not closed yet.",
  rsvp_cutoff_frozen: "Late RSVPs are closed for this session.",
  event_ended: "This event has already started.",
  event_not_settled: "The split price is not settled yet.",
  guest_limit: "That's more guests than this event allows.",
  invalid_body: "Please check the guest names.",
  no_active_rsvp: "You don't have an active RSVP to cancel.",
  host_not_confirmed: "You must be confirmed before claiming a spot for your guest.",
  no_seat: "Spot taken. You’re still waiting. No new charge.",
  not_offered: "Spot taken. You’re still waiting. No new charge.",
  idempotency_key_in_progress: "Checking your booking…",
};

const isActiveStatus = (s: RsvpStatus): boolean =>
  s !== "cancelled" && s !== "late_cancelled" && s !== "declined";

const isActive = (r: RsvpView | null): r is RsvpView => r !== null && isActiveStatus(r.status);

type Phase = "pre_close" | "post_close" | "ended";

function computePhase(e: EventDetail, nowMs: number): Phase {
  const startsMs = Date.parse(e.startsAt);
  const closeMs = Date.parse(e.rsvpCloseAt);
  if (
    e.readOnly ||
    e.status === "cancelled" ||
    e.status === "completed" ||
    (Number.isFinite(startsMs) && startsMs <= nowMs)
  ) {
    return "ended";
  }
  if (e.status === "closed" || (Number.isFinite(closeMs) && closeMs <= nowMs)) {
    return "post_close";
  }
  return "pre_close";
}

function errorCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = (error.body as { error?: unknown } | null)?.error;
  return typeof code === "string" ? code : undefined;
}

function errorText(error: unknown): string {
  const code = errorCodeOf(error);
  if (code && ERRORS[code]) return ERRORS[code];
  return "We couldn't save your RSVP. Please try again.";
}

function isUncertainError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (error.status >= 500) return true;
  return errorCodeOf(error) === "idempotency_key_in_progress";
}

function formatContactList(names: readonly string[] | undefined): string {
  if (!names || names.length === 0) return "a club admin";
  return new Intl.ListFormat("en", { style: "long", type: "disjunction" }).format(names);
}

function joinList(items: readonly string[]): string {
  return new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(items);
}

function guestDisplayLabel(
  guest: Pick<RsvpGuestView, "name">,
  index: number,
  nameCounts: ReadonlyMap<string, number>,
): string {
  const trimmed = guest.name.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === "guest") return `Guest ${String(index + 1)}`;
  if ((nameCounts.get(lower) ?? 0) > 1) return `Guest ${String(index + 1)} · ${trimmed}`;
  return trimmed;
}

function buildGuestNameCounts(guests: readonly RsvpGuestView[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const g of guests) {
    const key = g.name.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function seatFeeFromEvent(event: EventDetail): number {
  return event.adhocFeeMode === "total" ? (event.settledShareSek ?? 0) : event.adhocFee;
}

function buildLateCancelDescription(params: {
  event: EventDetail;
  policy: "legacy" | "v2";
  rsvp: RsvpView;
  activeGuests: ReadonlyArray<{ readonly guest: RsvpGuestView; readonly label: string }>;
  targetGuest: { readonly guest: RsvpGuestView; readonly label: string } | null;
  coveredByPass: boolean;
  memberFeeSek: number;
  guestFeeSek: number;
  inFreeCancelWindow: boolean;
  freeCancelUntil: string | null;
  freeCancelReversalSek: number | undefined;
}): string {
  const {
    event,
    policy,
    rsvp,
    activeGuests,
    targetGuest,
    coveredByPass,
    memberFeeSek,
    guestFeeSek,
    inFreeCancelWindow,
    freeCancelUntil,
    freeCancelReversalSek,
  } = params;

  const isPaid = isPaidClubEvent(event);
  const memberCovered = coveredByPass || rsvp.tier === 1;

  if (inFreeCancelWindow) {
    const until = freeCancelUntil ? ` until ${formatRsvpAt(freeCancelUntil)}` : "";
    const amount =
      freeCancelReversalSek === undefined
        ? "Eligible charges will be reversed."
        : freeCancelReversalSek === 0
          ? "No charge will be reversed."
          : `${String(freeCancelReversalSek)} kr will be reversed on your balance.`;
    const guestNote =
      !targetGuest && activeGuests.length > 0 ? " Your guests will also be cancelled." : "";
    return `Free cancellation is open${until} due to an event change. ${amount}${guestNote}`;
  }

  if (policy === "legacy") {
    const base = isPaid
      ? `Your ${String(memberFeeSek)} kr charge stands unless your spot is refilled.`
      : "Your spot will be given to the next person.";
    if (targetGuest) return `Cancel ${targetGuest.label}? ${base}`;
    return activeGuests.length > 0 ? `${base} Your guests will also be cancelled.` : base;
  }

  if (targetGuest) {
    if (isPaid && guestFeeSek > 0) {
      return `${targetGuest.label} will be marked Late Cancelled. ${targetGuest.label}’s ${String(guestFeeSek)} kr charge stays. Cancelling gives another player a chance to join.`;
    }
    return `${targetGuest.label} will be marked Late Cancelled. Cancelling gives another player a chance to join.`;
  }

  const confirmedGuests = activeGuests.filter((g) => g.guest.status === "confirmed");
  const waitingGuests = activeGuests.filter((g) => g.guest.status !== "confirmed");

  if (confirmedGuests.length === 0 && waitingGuests.length === 0) {
    if (memberCovered || !isPaid || memberFeeSek <= 0) {
      return "This will be marked Late Cancelled. Cancelling gives another player a chance to join.";
    }
    return `Your ${String(memberFeeSek)} kr charge stays even if someone takes your spot. Cancelling gives another player a chance to join.`;
  }

  const parts: string[] = [];
  const latePeople = ["You", ...confirmedGuests.map((g) => g.label)];
  parts.push(`${joinList(latePeople)} will be marked Late Cancelled.`);

  if (isPaid) {
    const chargeClauses: string[] = [];
    if (!memberCovered && memberFeeSek > 0) {
      chargeClauses.push(`Your ${String(memberFeeSek)} kr charge`);
    }
    if (guestFeeSek > 0) {
      for (const g of confirmedGuests) {
        chargeClauses.push(`${g.label}’s ${String(guestFeeSek)} kr charge`);
      }
    }
    const firstCharge = chargeClauses[0];
    if (chargeClauses.length === 1 && firstCharge !== undefined) {
      parts.push(`${firstCharge} stays.`);
    } else if (chargeClauses.length > 1) {
      parts.push(`${joinList(chargeClauses)} stay.`);
    }
  }

  if (waitingGuests.length > 0) {
    parts.push(`${joinList(waitingGuests.map((g) => g.label))} will leave the waitlist.`);
  }

  return parts.join(" ");
}

interface PendingRetry {
  readonly idempotencyKey: string;
  readonly kind:
    "claim" | "late_put" | "late_cancel" | "pre_put" | "guest_edit" | "pre_cancel" | "decline";
  readonly execute: (key: string) => Promise<RsvpView>;
  readonly successMessage: string | ((saved: RsvpView) => string);
  readonly toastMessage?: string;
  readonly isClaim?: boolean;
  readonly isGuest?: boolean;
  readonly expectedFreeCancel?: boolean;
}

const EVENT_ONLY_WARNING =
  " You are not on the Invited Players list for this series, so cancelling removes your last access to this event. Your Attendance History and payment records remain available.";

function storeEventsNoticeAndRedirect(
  eventTitle: string,
  reason: "cancelled" | "revoked" = "cancelled",
) {
  const title = eventTitle.trim();
  const message =
    reason === "revoked"
      ? title
        ? `You no longer have access to ${title} (invite-only).`
        : "You no longer have access to that invite-only event."
      : title
        ? `You cancelled your booking for ${title} and no longer have access to that invite-only event.`
        : "You cancelled your booking and no longer have access to that invite-only event.";
  try {
    window.sessionStorage.setItem(
      "bcq:events-notice",
      JSON.stringify({
        message,
        eventTitle,
        reason,
      }),
    );
  } catch {
    // Ignore storage failures when private mode disables sessionStorage.
  }
  navigate("/events");
}

type Load = "loading" | "hidden" | "error" | "ready";

/**
 * Single authoritative RSVP & Claim card (`RsvpSlot`, S14.4 / A02, A12).
 * Owns pre-close, post-close, waitlist, offered, lost-claim, late-cancel,
 * returned, expired, and uncertain-network recovery states in one place.
 */
export function RsvpPanel({ event, viewer }: SlotProps) {
  const isEventOnly = viewer.eventOnlyAccess === true;
  const toast = useToast();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const serverOffsetRef = useRef(0);
  const phase = computePhase(event, nowMs);

  const [load, setLoad] = useState<Load>("loading");
  const [rsvp, setRsvp] = useState<RsvpView | null>(null);
  const [coveredByPassPre, setCoveredByPassPre] = useState(false);
  const [postClose, setPostClose] = useState<PostCloseRsvpState | null>(null);
  const [names, setNames] = useState<string[]>([]);
  const [draftNames, setDraftNames] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmMode, setConfirmMode] = useState<"cancel" | "decline" | "leave_waitlist">("cancel");
  const [leaveExpectedStatus, setLeaveExpectedStatus] = useState<RsvpStatus>("waitlisted");
  const [openedFreeCancel, setOpenedFreeCancel] = useState(false);
  const [guestCancelTarget, setGuestCancelTarget] = useState<{
    readonly guest: RsvpGuestView;
    readonly label: string;
  } | null>(null);
  const [liveStatus, setLiveStatus] = useState<{
    readonly text: string;
    readonly tone: "success" | "info" | "warn";
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState<PendingRetry | null>(null);

  const headingId = useId();
  const updateFormId = useId();
  const quickHandledRef = useRef(false);
  const reqSeqRef = useRef(0);
  const actionKeyRef = useRef<string>(newIdempotencyKey());
  const busyRef = useRef(false);

  const applyPreClose = useCallback(
    (next: RsvpView | null, covered: boolean, serverNow?: string) => {
      setRsvp(next);
      setCoveredByPassPre(covered);
      setNames(isActive(next) ? next.guests.map((g) => g.name) : []);
      if (serverNow) {
        const parsed = Date.parse(serverNow);
        if (Number.isFinite(parsed)) {
          serverOffsetRef.current = parsed - Date.now();
          setNowMs(parsed);
        }
      }
    },
    [],
  );

  const applyPostClose = useCallback((next: PostCloseRsvpState) => {
    setPostClose(next);
    setRsvp(next.rsvp);
    setNames(isActive(next.rsvp) ? next.rsvp.guests.map((g) => g.name) : []);
    if (next.serverNow) {
      const parsed = Date.parse(next.serverNow);
      if (Number.isFinite(parsed)) {
        serverOffsetRef.current = parsed - Date.now();
        setNowMs(parsed);
      }
    }
  }, []);

  const refreshAuthoritative = useCallback(
    async (targetPhase: Phase = phase) => {
      const seq = ++reqSeqRef.current;
      if (targetPhase === "pre_close") {
        const pre = await getMyRsvpState(event.id);
        if (reqSeqRef.current !== seq) return;
        applyPreClose(pre.rsvp, pre.coveredByPass, pre.serverNow);
        setLoad("ready");
      } else {
        const pc = await getPostCloseState(event.id);
        if (reqSeqRef.current !== seq) return;
        applyPostClose(pc);
        setLoad("ready");
      }
    },
    [applyPostClose, applyPreClose, event.id, phase],
  );

  // Initial load & phase-change load
  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled;
    const seq = ++reqSeqRef.current;

    if (phase === "pre_close") {
      getMyRsvpState(event.id)
        .then(async (state) => {
          if (isCancelled() || reqSeqRef.current !== seq) return;
          const params = new URLSearchParams(window.location.search);
          const quick = params.get("quickRsvp");
          if (!quickHandledRef.current && (quick === "going" || quick === "decline")) {
            quickHandledRef.current = true;
            params.delete("quickRsvp");
            const qs = params.toString();
            window.history.replaceState(
              null,
              "",
              `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`,
            );
            // A02: Paid shortcuts never mutate bookings; route cleanly into the event.
            if (!isPaidClubEvent(event)) {
              try {
                if (quick === "going" && !isActive(state.rsvp)) {
                  const saved = await putRsvp(event.id, [], newIdempotencyKey(), headingId);
                  if (isCancelled()) return;
                  applyPreClose(saved, state.coveredByPass, state.serverNow);
                  noteRsvpSaved();
                  setLoad("ready");
                  return;
                }
                if (quick === "decline" && state.rsvp?.status !== "declined") {
                  const saved = await declineRsvp(event.id, newIdempotencyKey(), headingId);
                  if (isCancelled()) return;
                  applyPreClose(saved, state.coveredByPass, state.serverNow);
                  setLoad("ready");
                  return;
                }
              } catch (quickErr: unknown) {
                if (isCancelled()) return;
                applyPreClose(state.rsvp, state.coveredByPass, state.serverNow);
                setError(errorText(quickErr));
                setLoad("ready");
                return;
              }
            }
          }
          applyPreClose(state.rsvp, state.coveredByPass, state.serverNow);
          setLoad("ready");
        })
        .catch((err: unknown) => {
          if (isCancelled() || reqSeqRef.current !== seq) return;
          const status = err instanceof ApiError ? err.status : 0;
          if (status === 403 && errorCodeOf(err) === "not_eligible") {
            setLoad("hidden");
            storeEventsNoticeAndRedirect(event.title, "revoked");
            return;
          }
          setLoad(status === 401 || status === 403 ? "hidden" : "error");
        });
    } else {
      // Strip ?quickRsvp= on closed/ended paid events too without mutating.
      const params = new URLSearchParams(window.location.search);
      if (!quickHandledRef.current && params.has("quickRsvp")) {
        quickHandledRef.current = true;
        params.delete("quickRsvp");
        const qs = params.toString();
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`,
        );
      }
      getPostCloseState(event.id)
        .then((pc) => {
          if (isCancelled() || reqSeqRef.current !== seq) return;
          applyPostClose(pc);
          setLoad("ready");
        })
        .catch((err: unknown) => {
          if (isCancelled() || reqSeqRef.current !== seq) return;
          const status = err instanceof ApiError ? err.status : 0;
          if (status === 403 && errorCodeOf(err) === "not_eligible") {
            setLoad("hidden");
            storeEventsNoticeAndRedirect(event.title, "revoked");
            return;
          }
          setLoad(status === 401 || status === 403 ? "hidden" : "error");
        });
    }

    return () => {
      cancelled = true;
    };
  }, [applyPostClose, applyPreClose, event, headingId, phase]);

  const refreshAuthoritativeSafe = useCallback(
    async (targetPhase: Phase = phase) => {
      try {
        await refreshAuthoritative(targetPhase);
      } catch (err: unknown) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          setLoad("hidden");
          if (err.status === 403 && errorCodeOf(err) === "not_eligible") {
            storeEventsNoticeAndRedirect(event.title, "revoked");
          }
        }
      }
    },
    [event.title, phase, refreshAuthoritative],
  );

  // Refresh when returning to foreground, regaining focus/network, or when another panel updates.
  useEffect(() => {
    const onUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ eventId?: string; sourceId?: string } | undefined>).detail;
      if ((!detail?.eventId || detail.eventId === event.id) && detail?.sourceId !== headingId) {
        void refreshAuthoritativeSafe();
      }
    };
    const refreshForClock = () => {
      const nextNow = Date.now() + serverOffsetRef.current;
      const nextPhase = computePhase(event, nextNow);
      setNowMs(nextNow);
      if (nextPhase === phase) {
        void refreshAuthoritativeSafe(nextPhase);
      }
    };
    const onForeground = () => {
      if (document.visibilityState === "visible") {
        refreshForClock();
      }
    };
    const onFocusOrOnline = () => {
      refreshForClock();
    };

    window.addEventListener(RSVP_UPDATED_EVENT, onUpdated);
    document.addEventListener("visibilitychange", onForeground);
    window.addEventListener("focus", onFocusOrOnline);
    window.addEventListener("online", onFocusOrOnline);
    return () => {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
      document.removeEventListener("visibilitychange", onForeground);
      window.removeEventListener("focus", onFocusOrOnline);
      window.removeEventListener("online", onFocusOrOnline);
    };
  }, [event, headingId, phase, refreshAuthoritativeSafe]);

  // Deadline-crossing timers (rsvpCloseAt -> post_close, freeCancelUntil -> paid cancel, startsAt -> ended/expired).
  useEffect(() => {
    const now = Date.now() + serverOffsetRef.current;
    const candidates = [
      Date.parse(event.rsvpCloseAt),
      Date.parse(event.startsAt),
      postClose?.freeCancelUntil ? Date.parse(postClose.freeCancelUntil) : NaN,
    ]
      .filter((ms) => Number.isFinite(ms) && ms > now)
      .map((ms) => ms - now);
    if (candidates.length === 0) return;
    const nextDelay = Math.min(...candidates, 24 * 60 * 60 * 1000) + 50;
    const timer = window.setTimeout(() => {
      const nextNow = Date.now() + serverOffsetRef.current;
      const nextPhase = computePhase(event, nextNow);
      setNowMs(nextNow);
      if (nextPhase === phase) {
        void refreshAuthoritativeSafe(nextPhase);
      }
    }, nextDelay);
    return () => {
      window.clearTimeout(timer);
    };
  }, [event, phase, postClose?.freeCancelUntil, nowMs, refreshAuthoritativeSafe]);

  const executeMutation = async (pending: PendingRetry, isRetry = false) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    if (!isRetry) setLiveStatus(null);

    try {
      const saved = await pending.execute(pending.idempotencyKey);
      actionKeyRef.current = newIdempotencyKey();
      setUncertain(null);
      setRsvp(saved);
      setNames(isActive(saved) ? saved.guests.map((g) => g.name) : []);
      if (pending.kind === "pre_put") noteRsvpSaved();
      if (pending.toastMessage) {
        toast.show(pending.toastMessage, "success");
      }
      const successMessage =
        typeof pending.successMessage === "function"
          ? pending.successMessage(saved)
          : pending.successMessage;
      if (successMessage) setLiveStatus({ text: successMessage, tone: "success" });
      notifyRsvpUpdated(event.id, headingId);
      const removedSelfAccess =
        isEventOnly &&
        (pending.kind === "pre_cancel" ||
          pending.kind === "decline" ||
          (pending.kind === "late_cancel" && !pending.isGuest));
      if (removedSelfAccess) {
        storeEventsNoticeAndRedirect(event.title);
        return;
      }
      if (phase !== "pre_close") {
        await refreshAuthoritativeSafe(phase);
      }
    } catch (err: unknown) {
      if (isUncertainError(err)) {
        setUncertain(pending);
        setLiveStatus({ text: "Checking your booking…", tone: "info" });
        return;
      }

      if (isFinalRefusal(err)) {
        actionKeyRef.current = newIdempotencyKey();
      }
      setUncertain(null);
      const code = errorCodeOf(err);
      const body =
        err instanceof ApiError
          ? (err.body as { reason?: string; actualFeeSek?: number | null } | null)
          : null;

      if (code === "stale_action" || code === "no_seat" || code === "not_offered") {
        await refreshAuthoritativeSafe(phase);
        if (
          pending.isClaim &&
          (code === "no_seat" ||
            code === "not_offered" ||
            body?.reason === "offer_invalid" ||
            body?.reason === "no_seat")
        ) {
          setLiveStatus({
            text: "Spot taken. You’re still waiting. No new charge.",
            tone: "warn",
          });
        } else if (body?.reason === "price_changed") {
          const feeLabel =
            body.actualFeeSek !== null && body.actualFeeSek !== undefined
              ? `${String(body.actualFeeSek)} kr`
              : "a new amount";
          setLiveStatus({
            text: `The fee changed to ${feeLabel}. Review and try again.`,
            tone: "warn",
          });
        } else if (body?.reason === "queue_exists") {
          setLiveStatus({
            text: "Someone is on the waitlist. You can join the waitlist instead.",
            tone: "warn",
          });
        } else if (body?.reason === "reversal_changed") {
          setError("The reversal amount changed. Review the updated booking before cancelling.");
        } else if (body?.reason === "status_changed" && pending.expectedFreeCancel === true) {
          setLiveStatus({
            text: "The free cancellation window ended. Review the updated terms before cancelling.",
            tone: "warn",
          });
        } else {
          setLiveStatus({
            text: "Your booking changed. Review the updated status.",
            tone: "warn",
          });
        }
        return;
      }

      if (err instanceof ApiError && err.status === 403 && code === "not_eligible") {
        setLoad("hidden");
        storeEventsNoticeAndRedirect(event.title, "revoked");
        return;
      }

      if (code === "refresh_required") {
        setError("Please refresh this page to continue under the updated booking rules.");
        return;
      }

      setError(errorText(err));
      if (phase !== "pre_close") {
        await refreshAuthoritativeSafe(phase);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const startAction = (spec: Omit<PendingRetry, "idempotencyKey">) => {
    const key = actionKeyRef.current;
    void executeMutation({ ...spec, idempotencyKey: key }, false);
  };

  if (load === "hidden") return null;
  if (load === "loading") return <Skeleton lines={2} label="Loading your RSVP" />;

  const policy = postClose?.bookingPolicy ?? event.bookingPolicy ?? "legacy";
  const isV2 = policy === "v2";
  const isPaid = isPaidClubEvent(event);
  const active = isActive(rsvp);
  const declined = rsvp !== null && rsvp.status === "declined";
  const maxGuests = event.maxGuestsPerMember;
  const confirmedGuests = rsvp?.guests.filter((g) => g.status === "confirmed").length ?? 0;

  const activeGuestsWithLabels = (() => {
    if (!active) return [];
    const counts = buildGuestNameCounts(rsvp.guests);
    return rsvp.guests.map((guest, index) => ({
      guest,
      label: guestDisplayLabel(guest, index, counts),
    }));
  })();

  const isUnsettled =
    phase === "post_close" &&
    postClose !== null &&
    (postClose.seatFeeSek === null || postClose.unitFeeSek === null);
  const seatFeeSek = postClose?.seatFeeSek ?? seatFeeFromEvent(event);
  const unitFeeSek = postClose?.unitFeeSek ?? seatFeeSek;
  const guestUnitFeeSek = postClose?.guestUnitFeeSek ?? seatFeeSek;
  const coveredByPass =
    phase === "pre_close" ? coveredByPassPre : (postClose?.coveredByPass ?? rsvp?.tier === 1);
  const hasRetainedCharge = postClose?.hasRetainedCharge === true;
  const freeCancelUntil = postClose?.freeCancelUntil ?? null;
  const freeCancelUntilMs = freeCancelUntil ? Date.parse(freeCancelUntil) : NaN;
  const inFreeCancelWindow =
    postClose?.inFreeCancelWindow === true &&
    (!Number.isFinite(freeCancelUntilMs) || nowMs < freeCancelUntilMs);
  const isLateCancelled = rsvp?.status === "late_cancelled";
  const showReturnedNote =
    isV2 &&
    hasRetainedCharge &&
    rsvp !== null &&
    !isLateCancelled &&
    Boolean(rsvp.firstLateCancelledAt) &&
    seatFeeSek > 0;

  const resizeNames = (current: string[], nextCount: number) =>
    nextCount > current.length
      ? [...current, ...Array<string>(nextCount - current.length).fill("")]
      : current.slice(0, nextCount);

  const preCloseFeeHint = () => {
    const closeTime = formatRsvpAt(event.rsvpCloseAt);
    if (event.adhocFeeMode === "total" && event.kind !== "member_oneoff") {
      return `Your share is set when RSVPs close. The total is divided by the number of confirmed seats and rounded up to the nearest krona per seat.${closeTime ? ` Closes ${closeTime}.` : ""}`;
    }
    if (!isPaid) return "Free event.";
    if (coveredByPass) return "Covered by season pass (0 kr).";
    if (rsvp?.status === "requested") {
      return `${String(seatFeeSek)} kr drop-in if confirmed. Confirmed when RSVPs close${closeTime ? ` (${closeTime})` : ""}.`;
    }
    return `${String(seatFeeSek)} kr drop-in${closeTime ? ` · Closes ${closeTime}` : ""}`;
  };

  const offerText = () => {
    if (coveredByPass) {
      return "A spot opened. Covered by your season pass — no extra charge.";
    }
    if (showReturnedNote) {
      return `Your original ${String(seatFeeSek)} kr charge still applies. No new charge.`;
    }
    if (isPaid && unitFeeSek > 0) {
      return `A spot opened. Claiming charges ${String(unitFeeSek)} kr.`;
    }
    return "A spot opened.";
  };

  const postCloseCancelCall = (opts: {
    guestId?: string;
    action: "leave" | "late_cancel";
    expectedStatus: RsvpStatus;
    expectedFreeCancel?: boolean;
    expectedReversalSek?: number;
    key: string;
  }) =>
    apiFetch<{ rsvp: RsvpView }>(`/events/${encodeURIComponent(event.id)}/rsvp/late-cancel`, {
      method: "POST",
      body: isV2
        ? {
            ...(opts.guestId ? { guestId: opts.guestId } : {}),
            action: opts.action,
            expectedStatus: opts.expectedStatus,
            ...(opts.expectedFreeCancel ? { expectedFreeCancel: true } : {}),
            ...(opts.expectedReversalSek !== undefined
              ? { expectedReversalSek: opts.expectedReversalSek }
              : {}),
          }
        : {
            ...(opts.guestId ? { guestId: opts.guestId } : {}),
            ...(opts.expectedReversalSek !== undefined
              ? { expectedReversalSek: opts.expectedReversalSek }
              : {}),
          },
      idempotencyKey: opts.key,
    }).then((res) => res.rsvp);

  const postClosePutCall = (opts: {
    guests: readonly string[];
    action: "join" | "waitlist_join" | "guest_edit";
    key: string;
  }) =>
    apiFetch<{ rsvp: RsvpView }>(`/events/${encodeURIComponent(event.id)}/rsvp/late`, {
      method: "PUT",
      body: isV2
        ? {
            guests: opts.guests,
            action: opts.action,
            ...(opts.action === "join" ? { expectedFeeSek: unitFeeSek } : {}),
            expectedStatus: rsvp?.status ?? null,
          }
        : { guests: opts.guests },
      idempotencyKey: opts.key,
    }).then((res) => res.rsvp);

  const claimCall = (opts: {
    guestId?: string;
    offerId?: string | null;
    expectedFeeSek: number;
    key: string;
  }) =>
    apiFetch<{ rsvp: RsvpView }>(`/events/${encodeURIComponent(event.id)}/claim`, {
      method: "POST",
      body: isV2
        ? {
            ...(opts.guestId ? { guestId: opts.guestId } : {}),
            ...(opts.offerId ? { offerId: opts.offerId } : {}),
            expectedFeeSek: opts.expectedFeeSek,
          }
        : opts.guestId
          ? { guestId: opts.guestId }
          : {},
      idempotencyKey: opts.key,
    }).then((res) => res.rsvp);

  const frozenForNewJoin =
    phase === "post_close" && !active && !isV2 && (postClose?.isPastCutoff ?? false);
  const canDirectJoin =
    postClose?.canDirectJoin ??
    ((postClose?.freeSpots ?? 0) > 0 && (postClose?.waitlistCount ?? 0) === 0);

  const headingText =
    phase === "post_close" && rsvp?.status === "offered" ? "Claim Offered Spot" : "Your RSVP";

  const statusChip = postClose?.offerExpired
    ? { tone: "neutral" as StatusTone, label: "Expired" }
    : rsvp && (active || declined || phase !== "pre_close")
      ? { tone: TONE[rsvp.status], label: LABEL[rsvp.status] }
      : phase === "post_close" && frozenForNewJoin
        ? { tone: "warning" as StatusTone, label: "Closed" }
        : null;

  const preCloseStatusHint =
    rsvp?.status === "confirmed" && confirmedGuests > 0
      ? `You're in (${String(confirmedGuests)} ${confirmedGuests === 1 ? "guest" : "guests"}).`
      : rsvp?.status === "requested"
        ? "You'll hear when RSVPs close whether you got a spot."
        : rsvp?.status === "confirmed"
          ? "You're in."
          : rsvp?.status === "waitlisted"
            ? "You're on the waitlist. We'll tell you if a spot opens."
            : rsvp?.status === "declined"
              ? "You're marked as not going and won't get reminders for this event."
              : null;

  const isPreCloseRequestCancel =
    !guestCancelTarget &&
    confirmMode === "cancel" &&
    phase === "pre_close" &&
    isV2 &&
    rsvp?.status === "requested";

  const freeCancelReversalSek = guestCancelTarget
    ? postClose?.freeCancelReversal?.guestSek[guestCancelTarget.guest.id]
    : postClose?.freeCancelReversal?.bookingSek;

  const baseCancelDialogDescription =
    confirmMode === "decline"
      ? "Marking yourself as not going removes you from this event."
      : confirmMode === "leave_waitlist"
        ? "Leaving the waitlist removes your request for a spot."
        : phase === "pre_close"
          ? isPreCloseRequestCancel
            ? "Cancelling your request will release your spot for this event."
            : "Cancelling your RSVP will release your spot for this event."
          : rsvp
            ? buildLateCancelDescription({
                event,
                policy,
                rsvp,
                activeGuests: activeGuestsWithLabels,
                targetGuest: guestCancelTarget,
                coveredByPass,
                memberFeeSek: seatFeeSek,
                guestFeeSek: guestUnitFeeSek,
                inFreeCancelWindow,
                freeCancelUntil,
                freeCancelReversalSek,
              })
            : "";

  const cancelDialogDescription =
    isEventOnly && !guestCancelTarget
      ? `${baseCancelDialogDescription}${EVENT_ONLY_WARNING}`
      : baseCancelDialogDescription;

  const isEditingExistingV2Guests = phase === "post_close" && isV2 && active;
  const minSheetGuests = isEditingExistingV2Guests ? rsvp.guests.length : 0;

  return (
    <section className="bcq-rsvp" aria-labelledby={headingId}>
      <div className="bcq-rsvp__head">
        <h2 id={headingId} className="bcq-rsvp__title">
          {headingText}
        </h2>
        {statusChip ? <StatusChip tone={statusChip.tone}>{statusChip.label}</StatusChip> : null}
      </div>

      {load === "error" ? (
        <p role="alert" className="bcq-rsvp__error">
          We couldn&apos;t load your RSVP.
        </p>
      ) : null}

      <div aria-live="polite" aria-atomic="true">
        {liveStatus ? (
          <p
            role="status"
            className={
              liveStatus.tone === "warn"
                ? "bcq-rsvp__live-status bcq-rsvp__live-status--warn"
                : liveStatus.tone === "info"
                  ? "bcq-rsvp__live-status bcq-rsvp__live-status--info"
                  : "bcq-rsvp__live-status"
            }
          >
            {liveStatus.text}
          </p>
        ) : null}
      </div>

      {uncertain ? (
        <div className="bcq-rsvp__actions">
          <p className="bcq-rsvp__hint">
            Your last request may have gone through. Check status before trying again.
          </p>
          <Button
            type="button"
            variant="primary"
            block
            disabled={busy}
            onClick={() => {
              void executeMutation(uncertain, true);
            }}
          >
            {busy ? "Checking…" : "Check Status"}
          </Button>
        </div>
      ) : phase === "ended" ? (
        <>
          {postClose?.offerExpired ? (
            <p className="bcq-rsvp__hint">This offer expired when the event started.</p>
          ) : event.status === "cancelled" ? (
            <p className="bcq-rsvp__hint">This event was cancelled.</p>
          ) : (
            <p className="bcq-rsvp__hint">RSVPs are closed.</p>
          )}
        </>
      ) : phase === "pre_close" ? (
        <>
          {(active || declined) && preCloseStatusHint ? (
            <p className="bcq-rsvp__hint">{preCloseStatusHint}</p>
          ) : null}

          {(event.adhocFeeMode === "total" && event.kind !== "member_oneoff") || isV2 ? (
            <>
              <p className="bcq-rsvp__hint">{preCloseFeeHint()}</p>
              {isV2 && isPaid ? (
                <p className="bcq-rsvp__hint">
                  Cancel before RSVPs close for free. If you cancel a confirmed seat after close,
                  its fee stays unless a free cancellation window applies.
                </p>
              ) : null}
            </>
          ) : null}

          {active && activeGuestsWithLabels.length > 0 ? (
            <ul className="bcq-rsvp__guests" aria-label="Your guests">
              {activeGuestsWithLabels.map(({ guest, label }) => (
                <li key={guest.id}>
                  <div className="bcq-rsvp__guest-row">
                    <span className="bcq-rsvp__guest-label">{label}</span>
                    <StatusChip tone={TONE[guest.status]}>{LABEL[guest.status]}</StatusChip>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}

          {load === "ready" ? (
            active ? (
              <div className="bcq-rsvp__actions">
                {maxGuests > 0 ? (
                  <Button
                    type="button"
                    variant="tonal"
                    block
                    disabled={busy}
                    onClick={() => {
                      setDraftNames(rsvp.guests.map((g) => g.name));
                      setUpdateOpen(true);
                    }}
                  >
                    Update RSVP
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="destructive-tonal"
                  block
                  disabled={busy}
                  onClick={() => {
                    setGuestCancelTarget(null);
                    setConfirmMode("cancel");
                    setConfirmCancel(true);
                  }}
                >
                  {isV2 && rsvp.status === "requested" ? "Cancel Request" : "Cancel RSVP"}
                </Button>
              </div>
            ) : (
              <form
                className="bcq-rsvp__form"
                onSubmit={(e) => {
                  e.preventDefault();
                  startAction({
                    kind: "pre_put",
                    execute: (key) => putRsvp(event.id, names, key, headingId),
                    successMessage: "RSVP saved.",
                  });
                }}
              >
                {maxGuests > 0 ? (
                  <div className="bcq-rsvp__field">
                    <span className="bcq-rsvp__label" aria-hidden="true">
                      Guests (max {maxGuests})
                    </span>
                    <Stepper
                      label="guests"
                      value={names.length}
                      min={0}
                      max={maxGuests}
                      onChange={(n) => {
                        setNames((current) => resizeNames(current, n));
                      }}
                    />
                    {names.map((name, i) => (
                      <label key={i} className="bcq-rsvp__guest">
                        <span>Guest {i + 1} name</span>
                        <input
                          type="text"
                          value={name}
                          maxLength={60}
                          autoComplete="off"
                          placeholder="Guest"
                          onChange={(e) => {
                            const value = e.target.value;
                            setNames((current) => current.map((n, j) => (j === i ? value : n)));
                          }}
                        />
                      </label>
                    ))}
                  </div>
                ) : null}

                <div className="bcq-rsvp__actions">
                  <Button type="submit" block disabled={busy}>
                    {isV2 ? "Join" : "Going"}
                  </Button>
                  {!declined ? (
                    <Button
                      variant="tonal"
                      block
                      disabled={busy}
                      onClick={() => {
                        if (isEventOnly) {
                          setGuestCancelTarget(null);
                          setConfirmMode("decline");
                          setConfirmCancel(true);
                          return;
                        }
                        startAction({
                          kind: "decline",
                          execute: (key) => declineRsvp(event.id, key, headingId),
                          successMessage: "Marked as not going.",
                        });
                      }}
                    >
                      Not Going
                    </Button>
                  ) : null}
                </div>
              </form>
            )
          ) : null}
        </>
      ) : (
        /* post_close phase */
        <>
          {showReturnedNote && rsvp.status !== "offered" ? (
            <p className="bcq-rsvp__returned-note">
              Your original {String(seatFeeSek)} kr charge still applies. No new charge.
            </p>
          ) : null}

          {rsvp?.status === "offered" ? (
            <div className="bcq-rsvp__offer-callout">
              <p className="bcq-rsvp__offer-text">
                {isUnsettled ? "The split price is not settled yet." : offerText()}
              </p>
              {!isUnsettled ? (
                <p className="bcq-rsvp__hint">First to claim gets the spot.</p>
              ) : null}
              <div className="bcq-rsvp__actions">
                {!isUnsettled ? (
                  <Button
                    type="button"
                    variant="primary"
                    block
                    disabled={busy}
                    onClick={() => {
                      startAction({
                        kind: "claim",
                        isClaim: true,
                        execute: (key) =>
                          claimCall({
                            offerId: postClose?.offerId ?? rsvp.offerId ?? null,
                            expectedFeeSek: unitFeeSek,
                            key,
                          }),
                        successMessage: "Spot claimed! You’re confirmed.",
                      });
                    }}
                  >
                    Claim Spot
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="tonal"
                  block
                  disabled={busy}
                  onClick={() => {
                    if (isEventOnly) {
                      setGuestCancelTarget(null);
                      setConfirmMode("leave_waitlist");
                      setLeaveExpectedStatus("offered");
                      setConfirmCancel(true);
                      return;
                    }
                    startAction({
                      kind: "late_cancel",
                      execute: (key) =>
                        postCloseCancelCall({ action: "leave", expectedStatus: "offered", key }),
                      successMessage: "You left the waitlist.",
                    });
                  }}
                >
                  Leave Waitlist
                </Button>
              </div>
            </div>
          ) : null}

          {rsvp?.status === "waitlisted" ? (
            <div className="bcq-rsvp__actions">
              <p className="bcq-rsvp__hint">
                You’re on the waitlist. If a spot opens, you’ll need to claim it before start — you
                won’t be charged automatically.
              </p>
              <Button
                type="button"
                variant="tonal"
                block
                disabled={busy}
                onClick={() => {
                  if (isEventOnly) {
                    setGuestCancelTarget(null);
                    setConfirmMode("leave_waitlist");
                    setLeaveExpectedStatus("waitlisted");
                    setConfirmCancel(true);
                    return;
                  }
                  startAction({
                    kind: "late_cancel",
                    execute: (key) =>
                      postCloseCancelCall({ action: "leave", expectedStatus: "waitlisted", key }),
                    successMessage: "You left the waitlist.",
                  });
                }}
              >
                Leave Waitlist
              </Button>
            </div>
          ) : null}

          {rsvp?.status === "confirmed" ? (
            <p className="bcq-rsvp__coverage">
              {coveredByPass
                ? "Covered by season pass."
                : showReturnedNote
                  ? "Your spot is confirmed."
                  : isPaid && seatFeeSek > 0
                    ? `${String(seatFeeSek)} kr drop-in.`
                    : "Your spot is confirmed."}
            </p>
          ) : null}

          {active && activeGuestsWithLabels.length > 0 ? (
            <div className="bcq-rsvp__field bcq-rsvp__guests-section">
              <span className="bcq-rsvp__subhead">Your Guests</span>
              <ul className="bcq-rsvp__guests" aria-label="Your guests">
                {activeGuestsWithLabels.map(({ guest, label }) => (
                  <li key={guest.id}>
                    <div className="bcq-rsvp__guest-row">
                      <span className="bcq-rsvp__guest-label">{label}</span>
                      <StatusChip tone={TONE[guest.status]}>{LABEL[guest.status]}</StatusChip>
                    </div>
                    {guest.status === "offered" ? (
                      <p className="bcq-rsvp__hint">
                        {isUnsettled
                          ? "The split price is not settled yet."
                          : isPaid && guestUnitFeeSek > 0
                            ? `Claiming charges ${String(guestUnitFeeSek)} kr to your balance.`
                            : `A spot opened for ${label}.`}
                      </p>
                    ) : null}
                    {guest.status === "offered" && !isUnsettled ? (
                      <p className="bcq-rsvp__hint">First to claim gets the spot.</p>
                    ) : null}
                    <div className="bcq-rsvp__guest-actions">
                      {guest.status === "offered" && !isUnsettled ? (
                        <Button
                          type="button"
                          variant="primary"
                          disabled={busy}
                          aria-label={`Claim spot for ${label}`}
                          onClick={() => {
                            startAction({
                              kind: "claim",
                              isClaim: true,
                              execute: (key) =>
                                claimCall({
                                  guestId: guest.id,
                                  offerId: guest.offerId ?? null,
                                  expectedFeeSek: guestUnitFeeSek,
                                  key,
                                }),
                              successMessage: `Spot claimed for ${label}.`,
                            });
                          }}
                        >
                          Claim Spot
                        </Button>
                      ) : null}
                      {guest.status === "offered" ||
                      guest.status === "waitlisted" ||
                      guest.status === "requested" ? (
                        <Button
                          type="button"
                          variant="tonal"
                          disabled={busy}
                          aria-label={`Remove ${label} from waitlist`}
                          onClick={() => {
                            startAction({
                              kind: "late_cancel",
                              isGuest: true,
                              execute: (key) =>
                                postCloseCancelCall({
                                  guestId: guest.id,
                                  action: "leave",
                                  expectedStatus: guest.status,
                                  key,
                                }),
                              successMessage: `${label} left the waitlist.`,
                            });
                          }}
                        >
                          Leave Waitlist
                        </Button>
                      ) : null}
                      {guest.status === "confirmed" ? (
                        <Button
                          type="button"
                          variant="destructive-tonal"
                          disabled={busy}
                          aria-label={`Cancel ${label}`}
                          onClick={() => {
                            setGuestCancelTarget({ guest, label });
                            setConfirmMode("cancel");
                            setOpenedFreeCancel(inFreeCancelWindow);
                            setConfirmCancel(true);
                          }}
                        >
                          Cancel Guest
                        </Button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {rsvp?.status === "confirmed" ? (
            <div className="bcq-rsvp__actions">
              {maxGuests > 0 ? (
                <Button
                  type="button"
                  variant="tonal"
                  block
                  disabled={busy}
                  onClick={() => {
                    setDraftNames(rsvp.guests.map((g) => g.name));
                    setUpdateOpen(true);
                  }}
                >
                  Update Guests
                </Button>
              ) : null}
              <Button
                type="button"
                variant="destructive-tonal"
                block
                disabled={busy}
                onClick={() => {
                  setGuestCancelTarget(null);
                  setConfirmMode("cancel");
                  setOpenedFreeCancel(inFreeCancelWindow);
                  setConfirmCancel(true);
                }}
              >
                {inFreeCancelWindow ? "Cancel Free" : "Late Cancel"}
              </Button>
            </div>
          ) : null}

          {!active && isUnsettled ? (
            <div className="bcq-rsvp__callout">
              <p className="bcq-rsvp__callout-text">The split price is not settled yet.</p>
            </div>
          ) : !active && frozenForNewJoin ? (
            <div className="bcq-rsvp__callout">
              <p className="bcq-rsvp__callout-text">
                Late RSVPs are closed — contact {formatContactList(postClose?.contactNames)} if
                you&apos;d like to join last-minute.
              </p>
            </div>
          ) : !active && load === "ready" ? (
            <form
              className="bcq-rsvp__form"
              onSubmit={(e) => {
                e.preventDefault();
                const action = canDirectJoin ? "join" : "waitlist_join";
                startAction({
                  kind: "late_put",
                  execute: (key) => postClosePutCall({ guests: names, action, key }),
                  successMessage: (saved) =>
                    saved.status === "confirmed"
                      ? "You’re confirmed!"
                      : saved.status === "offered"
                        ? "Spot offered. Claim it before the event starts."
                        : "Joined waitlist.",
                });
              }}
            >
              <p className="bcq-rsvp__hint">
                {canDirectJoin
                  ? `${String(postClose?.freeSpots ?? 0)} ${(postClose?.freeSpots ?? 0) === 1 ? "spot" : "spots"} free${
                      coveredByPass
                        ? " · Covered by season pass."
                        : isPaid && unitFeeSek > 0
                          ? ` · ${String(unitFeeSek)} kr drop-in.`
                          : ""
                    }`
                  : (postClose?.freeSpots ?? 0) > 0
                    ? "Others are waiting ahead of you. You won’t be charged automatically — if a spot opens, you’ll need to claim it before start."
                    : "Event is full. You won’t be charged automatically — if a spot opens, you’ll need to claim it before start."}
                {isV2 && hasRetainedCharge && isLateCancelled && seatFeeSek > 0
                  ? ` Your original ${String(seatFeeSek)} kr charge still applies — rejoining won’t add a new charge.`
                  : ""}
              </p>
              {maxGuests > 0 ? (
                <div className="bcq-rsvp__field">
                  <span className="bcq-rsvp__label" aria-hidden="true">
                    Guests (max {maxGuests})
                  </span>
                  <Stepper
                    label="guests"
                    value={names.length}
                    min={0}
                    max={maxGuests}
                    onChange={(n) => {
                      setNames((current) => resizeNames(current, n));
                    }}
                  />
                  {names.map((name, i) => (
                    <label key={i} className="bcq-rsvp__guest">
                      <span>Guest {i + 1} name</span>
                      <input
                        type="text"
                        value={name}
                        maxLength={60}
                        autoComplete="off"
                        placeholder="Guest"
                        onChange={(e) => {
                          const value = e.target.value;
                          setNames((current) => current.map((n, j) => (j === i ? value : n)));
                        }}
                      />
                    </label>
                  ))}
                </div>
              ) : null}
              <Button type="submit" block disabled={busy}>
                {canDirectJoin ? "Join" : "Join Waitlist"}
              </Button>
            </form>
          ) : null}
        </>
      )}

      <BottomSheet
        open={updateOpen}
        title={phase === "pre_close" ? "Update RSVP" : "Update Guests"}
        onClose={() => {
          if (!busy) setUpdateOpen(false);
        }}
        footer={
          <div className="bcq-rsvp__sheet-footer">
            <Button
              type="button"
              variant="tonal"
              block
              disabled={busy}
              onClick={() => {
                setUpdateOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" form={updateFormId} variant="primary" block disabled={busy}>
              {busy ? "Saving…" : "Save Changes"}
            </Button>
          </div>
        }
      >
        <form
          id={updateFormId}
          className="bcq-rsvp__form"
          onSubmit={(e) => {
            e.preventDefault();
            if (busyRef.current) return;
            setUpdateOpen(false);
            const nextDraft = [...draftNames];
            startAction({
              kind: phase === "pre_close" ? "pre_put" : "guest_edit",
              execute: (key) =>
                phase === "pre_close"
                  ? putRsvp(event.id, nextDraft, key, headingId)
                  : postClosePutCall({
                      guests: nextDraft,
                      action: "guest_edit",
                      key,
                    }),
              successMessage: "",
              toastMessage: "RSVP updated",
            });
          }}
        >
          <div className="bcq-rsvp__field">
            <span className="bcq-rsvp__label" aria-hidden="true">
              Guests (max {maxGuests})
            </span>
            <Stepper
              label="guests"
              value={draftNames.length}
              min={minSheetGuests}
              max={maxGuests}
              onChange={(n) => {
                setDraftNames((current) => resizeNames(current, Math.max(n, minSheetGuests)));
              }}
            />
            {isEditingExistingV2Guests && minSheetGuests > 0 ? (
              <p className="bcq-rsvp__hint">
                To remove an existing guest, use their Cancel Guest or Leave Waitlist button.
              </p>
            ) : null}
            {isV2 && phase === "post_close" ? (
              <p className="bcq-rsvp__hint">
                Guests added after close join the waitlist when no spot is available.
              </p>
            ) : null}
            {draftNames.map((name, i) => (
              <label key={i} className="bcq-rsvp__guest">
                <span>Guest {i + 1} name</span>
                <input
                  type="text"
                  value={name}
                  maxLength={60}
                  autoComplete="off"
                  placeholder="Guest"
                  onChange={(e) => {
                    const value = e.target.value;
                    setDraftNames((current) => current.map((n, j) => (j === i ? value : n)));
                  }}
                />
              </label>
            ))}
          </div>
          {event.kind === "member_oneoff" && event.adhocFee > 0 ? (
            <p className="bcq-rsvp__fee-summary">Settled outside the app.</p>
          ) : event.adhocFee > 0 ? (
            event.adhocFeeMode === "total" ? (
              <p className="bcq-rsvp__fee-summary">
                {phase === "post_close" && !isUnsettled && guestUnitFeeSek > 0
                  ? draftNames.length > 0
                    ? `Guest share: ${String(draftNames.length)} × ${String(guestUnitFeeSek)} kr = ${String(draftNames.length * guestUnitFeeSek)} kr`
                    : `No extra guest fee (${String(guestUnitFeeSek)} kr per guest)`
                  : "Your share is set when RSVPs close."}
              </p>
            ) : (
              <p className="bcq-rsvp__fee-summary">
                {draftNames.length > 0
                  ? `Guest fee: ${String(draftNames.length)} × ${String(event.adhocFee)} kr = ${String(draftNames.length * event.adhocFee)} kr`
                  : `No extra guest fee (${String(event.adhocFee)} kr per guest)`}
              </p>
            )
          ) : null}
        </form>
      </BottomSheet>

      <ConfirmDialog
        open={confirmCancel}
        title={
          guestCancelTarget
            ? `Cancel ${guestCancelTarget.label}?`
            : confirmMode === "decline"
              ? "Decline Event?"
              : confirmMode === "leave_waitlist"
                ? "Leave Waitlist?"
                : phase === "pre_close"
                  ? isPreCloseRequestCancel
                    ? "Cancel Request?"
                    : "Cancel RSVP?"
                  : inFreeCancelWindow
                    ? "Cancel Booking for Free?"
                    : "Late Cancel RSVP?"
        }
        description={cancelDialogDescription}
        cancelLabel={
          guestCancelTarget ? "Keep Guest" : isPreCloseRequestCancel ? "Keep Request" : "Keep RSVP"
        }
        confirmLabel={
          confirmMode === "decline"
            ? "Confirm Decline"
            : confirmMode === "leave_waitlist"
              ? "Leave Waitlist"
              : "Confirm Cancel"
        }
        destructive={confirmMode !== "leave_waitlist" && !inFreeCancelWindow}
        onCancel={() => {
          setConfirmCancel(false);
          setConfirmMode("cancel");
          setOpenedFreeCancel(false);
          setGuestCancelTarget(null);
        }}
        onConfirm={() => {
          const targetGuest = guestCancelTarget;
          const mode = confirmMode;
          const expectedLeaveStatus = leaveExpectedStatus;
          const expectedFreeCancel = openedFreeCancel;
          setConfirmCancel(false);
          setConfirmMode("cancel");
          setOpenedFreeCancel(false);
          setGuestCancelTarget(null);
          if (mode === "decline") {
            startAction({
              kind: "decline",
              execute: (key) => declineRsvp(event.id, key, headingId),
              successMessage: "Marked as not going.",
            });
          } else if (mode === "leave_waitlist") {
            startAction({
              kind: "late_cancel",
              execute: (key) =>
                postCloseCancelCall({
                  action: "leave",
                  expectedStatus: expectedLeaveStatus,
                  key,
                }),
              successMessage: "You left the waitlist.",
            });
          } else if (phase === "pre_close") {
            startAction({
              kind: "pre_cancel",
              execute: (key) => cancelRsvp(event.id, key, headingId),
              successMessage: "RSVP cancelled.",
            });
          } else {
            startAction({
              kind: "late_cancel",
              isGuest: Boolean(targetGuest),
              expectedFreeCancel,
              execute: (key) =>
                postCloseCancelCall({
                  ...(targetGuest ? { guestId: targetGuest.guest.id } : {}),
                  action: "late_cancel",
                  expectedStatus: targetGuest ? targetGuest.guest.status : "confirmed",
                  expectedFreeCancel,
                  ...(expectedFreeCancel && freeCancelReversalSek !== undefined
                    ? { expectedReversalSek: freeCancelReversalSek }
                    : {}),
                  key,
                }),
              successMessage: targetGuest
                ? `${targetGuest.label} cancelled.`
                : expectedFreeCancel
                  ? "Booking cancelled free of charge."
                  : "Booking marked Late Cancelled.",
            });
          }
        }}
      />

      {error ? (
        <p role="alert" className="bcq-rsvp__error">
          {error}
        </p>
      ) : null}
    </section>
  );
}
