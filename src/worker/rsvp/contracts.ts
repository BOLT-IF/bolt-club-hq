import { and, eq } from "drizzle-orm";

import { bookingAction, type BookingPolicy } from "../../../db/schema";
import type { Clock } from "../core/clock";
import type { Db, Tx } from "../core/db/client";

export const BOOKING_CONTRACT_VERSION = "2";
export const BOOKING_CONTRACT_HEADER = "X-Booking-Contract";

export type BookingActionKind =
  | "join"
  | "waitlist_join"
  | "leave"
  | "claim"
  | "late_cancel"
  | "guest_edit"
  | "roster_add"
  | "roster_remove"
  | "capacity_change"
  | "correction";

export type BookingErrorCode = "stale_action" | "refresh_required" | "event_not_settled";

export interface BookingExpectation {
  readonly policy?: BookingPolicy;
  readonly status?: string;
  readonly feeSek?: number;
  readonly capacity?: number;
  readonly offerId?: string | null;
  readonly displacedSeatIds?: readonly string[];
}

export interface AuthoritativeBookingState {
  readonly policy: BookingPolicy;
  readonly status: string;
  readonly availableActions: readonly BookingActionKind[];
  readonly seatId: string | null;
  readonly guestSeats: readonly {
    readonly id: string;
    readonly status: string;
    readonly offerId: string | null;
  }[];
  readonly feeSek: number | null;
  readonly coveredByPass: boolean;
  readonly deadlineAt: string;
  readonly freeCancelUntil: string | null;
  readonly offerId: string | null;
  readonly capacity: number;
  readonly displacedSeatIds: readonly string[];
}

export type BookingContractCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 409;
      readonly body: {
        readonly error: "refresh_required";
        readonly minBookingContract: typeof BOOKING_CONTRACT_VERSION;
      };
    };

export function requireBookingContractVersion(
  headerValue: string | null | undefined,
  eventPolicy: BookingPolicy,
): BookingContractCheckResult {
  if (eventPolicy === "legacy" || headerValue === BOOKING_CONTRACT_VERSION) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 409,
    body: { error: "refresh_required", minBookingContract: BOOKING_CONTRACT_VERSION },
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export async function hashBookingPayload(
  method: string,
  path: string,
  payload: unknown,
): Promise<string> {
  const input = `${method.toUpperCase()}\n${path}\n${JSON.stringify(canonicalize(payload ?? null))}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface BookingActionKey {
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly eventId: string;
  readonly action: BookingActionKind;
  readonly requestHash: string;
}

export type FindBookingActionResult =
  | "miss"
  | { readonly kind: "hit"; readonly statusCode: number; readonly responseJson: unknown }
  | { readonly kind: "mismatch" };

export async function findBookingAction(
  tx: Db | Tx,
  key: BookingActionKey,
): Promise<FindBookingActionResult> {
  const [existing] = await tx
    .select({
      requestHash: bookingAction.requestHash,
      statusCode: bookingAction.statusCode,
      responseJson: bookingAction.responseJson,
    })
    .from(bookingAction)
    .where(
      and(
        eq(bookingAction.idempotencyKey, key.idempotencyKey),
        eq(bookingAction.actorId, key.actorId),
        eq(bookingAction.eventId, key.eventId),
        eq(bookingAction.action, key.action),
      ),
    )
    .limit(1);
  if (!existing) return "miss";
  if (existing.requestHash !== key.requestHash) return { kind: "mismatch" };
  return { kind: "hit", statusCode: existing.statusCode, responseJson: existing.responseJson };
}

export type RecordBookingActionResult =
  | { readonly kind: "recorded"; readonly id: string }
  | { readonly kind: "hit"; readonly statusCode: number; readonly responseJson: unknown }
  | { readonly kind: "mismatch" };

/**
 * Records a booking action result inside the business transaction for durable retry recovery.
 * `responseJson` must contain IDs, statuses, and whole-krona amounts only — never guest names,
 * emails, or other PII (`booking_action` is classified as non-PII alongside `idempotency_record`).
 */
export async function recordBookingAction(
  tx: Db | Tx,
  clock: Clock,
  input: BookingActionKey & { readonly statusCode: number; readonly responseJson: unknown },
): Promise<RecordBookingActionResult> {
  const id = `act_${crypto.randomUUID()}`;
  const inserted = await tx
    .insert(bookingAction)
    .values({
      id,
      idempotencyKey: input.idempotencyKey,
      actorId: input.actorId,
      eventId: input.eventId,
      action: input.action,
      requestHash: input.requestHash,
      statusCode: input.statusCode,
      responseJson: input.responseJson,
      createdAt: clock.now(),
    })
    .onConflictDoNothing({
      target: [
        bookingAction.idempotencyKey,
        bookingAction.actorId,
        bookingAction.eventId,
        bookingAction.action,
      ],
    })
    .returning({ id: bookingAction.id });

  const row = inserted[0];
  if (row) return { kind: "recorded", id: row.id };

  const existing = await findBookingAction(tx, input);
  if (existing === "miss") {
    throw new Error("recordBookingAction: conflict reported but existing row not found");
  }
  return existing;
}
