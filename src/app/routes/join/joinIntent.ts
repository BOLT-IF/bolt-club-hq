import { apiFetch, isFinalRefusal, newIdempotencyKey } from "../../api/client";
import { isPaidClubEvent } from "../../components/rsvp/api";

/**
 * The RSVP a pending member asked for before they were approved (PLAN §7 flow 5). The server
 * has nowhere to keep it (`join_request` has no intent column and stories add no migrations),
 * so it lives here and is completed on the first app open after approval. Separate from the
 * 30-minute sign-in intent (`auth/intent.ts`) because an approval can take days.
 */
const KEY = "bcq.join-rsvp-intent";
export const JOIN_INTENT_TTL_MS = 14 * 86_400_000;

export interface JoinRsvpIntent {
  readonly eventSlug: string;
  /** Reused on every attempt, so a retried PUT replays instead of repeating. */
  readonly idempotencyKey: string;
  readonly savedAt: number;
}

export function peekJoinRsvpIntent(now: number = Date.now()): JoinRsvpIntent | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<JoinRsvpIntent>;
    if (typeof v.eventSlug !== "string" || typeof v.idempotencyKey !== "string") return null;
    if (typeof v.savedAt !== "number" || now - v.savedAt > JOIN_INTENT_TTL_MS) return null;
    return { eventSlug: v.eventSlug, idempotencyKey: v.idempotencyKey, savedAt: v.savedAt };
  } catch {
    return null;
  }
}

/** Saves (or refreshes) the intent. The same event keeps its idempotency key. */
export function saveJoinRsvpIntent(eventSlug: string, now: number = Date.now()): void {
  const existing = peekJoinRsvpIntent(now);
  const idempotencyKey =
    existing?.eventSlug === eventSlug ? existing.idempotencyKey : newIdempotencyKey();
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ eventSlug, idempotencyKey, savedAt: now }));
    if (inFlight && inFlight.key !== idempotencyKey) inFlight.controller.abort();
  } catch {
    // Storage blocked: the member RSVPs by hand after approval.
  }
}

export function clearJoinRsvpIntent(): void {
  inFlight?.controller.abort();
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}

export type CompleteResult =
  | { readonly kind: "none" }
  | { readonly kind: "waiting" }
  | { readonly kind: "retry" }
  | { readonly kind: "done"; readonly eventSlug: string }
  | { readonly kind: "open_event"; readonly eventSlug: string }
  | { readonly kind: "dropped"; readonly eventSlug: string };

let inFlight: {
  key: string;
  controller: AbortController;
  result: Promise<CompleteResult>;
} | null = null;

/**
 * Sends the stored RSVP once the member is active. Never overwrites an RSVP they already
 * have. A final refusal (RSVPs closed, event gone) drops the intent; transient errors
 * (network, 5xx, 409 idempotency_key_in_progress) keep it for the next open.
 */
export function completeJoinRsvpIntent(now: number = Date.now()): Promise<CompleteResult> {
  const intent = peekJoinRsvpIntent(now);
  if (!intent) {
    clearJoinRsvpIntent();
    return Promise.resolve({ kind: "none" });
  }
  const key = intent.idempotencyKey;
  if (inFlight?.key === key && !inFlight.controller.signal.aborted) return inFlight.result;
  inFlight?.controller.abort();
  const controller = new AbortController();
  const result = runCompleteJoinRsvpIntent(intent, now, controller.signal).finally(() => {
    if (inFlight?.controller === controller) inFlight = null;
  });
  inFlight = { key, controller, result };
  return result;
}

async function runCompleteJoinRsvpIntent(
  intent: JoinRsvpIntent,
  now: number,
  signal: AbortSignal,
): Promise<CompleteResult> {
  const { eventSlug } = intent;
  const stillCurrent = () =>
    !signal.aborted && peekJoinRsvpIntent(now)?.idempotencyKey === intent.idempotencyKey;
  const options = { signal, redirectOnUnauthorized: false };
  try {
    const me = await apiFetch<{ status: string }>("/me", options);
    if (!stillCurrent()) return { kind: "none" };
    if (me.status !== "active") return { kind: "waiting" };
  } catch (error) {
    if (!stillCurrent()) return { kind: "none" };
    return isFinalRefusal(error) ? { kind: "waiting" } : { kind: "retry" };
  }
  try {
    const { event } = await apiFetch<{
      event: { id: string; kind?: string; adhocFee?: number };
    }>(`/events/by-slug/${encodeURIComponent(eventSlug)}`, options);
    if (!stillCurrent()) return { kind: "none" };
    if (isPaidClubEvent(event)) {
      clearJoinRsvpIntent();
      return { kind: "open_event", eventSlug };
    }
    const rsvpPath = `/events/${encodeURIComponent(event.id)}/rsvp`;
    const { rsvp } = await apiFetch<{ rsvp: unknown }>(rsvpPath, options);
    if (!stillCurrent()) return { kind: "none" };
    if (rsvp === null) {
      await apiFetch(rsvpPath, {
        ...options,
        method: "PUT",
        body: { guests: [] },
        idempotencyKey: intent.idempotencyKey,
      });
    }
    if (!stillCurrent()) return { kind: "none" };
    clearJoinRsvpIntent();
    return { kind: "done", eventSlug };
  } catch (error) {
    if (!stillCurrent()) return { kind: "none" };
    if (!isFinalRefusal(error)) return { kind: "retry" };
    clearJoinRsvpIntent();
    return { kind: "dropped", eventSlug };
  }
}
