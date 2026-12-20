/**
 * Request parsing and error mapping for the receipts API (S12.5). Bodies are validated here
 * for shape only; text rules come from the domain (`src/domain/receipts`) and the printable
 * set (`charset.ts`).
 */
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  codePointLength,
  CONTROL,
  isWellFormed,
  ReceiptError,
  type ReceiptErrorCode,
} from "../../domain/receipts";
import type { AppEnv } from "../types";

/** A refused request: thrown anywhere (also inside a transaction, which rolls it back). */
export class Refused extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly error: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(error);
  }
}

/** Domain error → HTTP status. Codes that mean a caller bug are left to throw (500). */
const RECEIPT_ERROR_STATUS: Partial<Record<ReceiptErrorCode, ContentfulStatusCode>> = {
  invalid_period: 400,
  personnummer_invalid: 400,
  invalid_payer: 400,
  invalid_lines: 400,
  nothing_to_receipt: 409,
  receipt_sequence_exhausted: 409,
};

/** Runs a handler and maps `Refused` / `ReceiptError` to `{ error, ...extra }`. */
export async function respond(c: Context<AppEnv>, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Refused)
      return c.json({ error: error.error, ...error.extra }, error.status);
    if (error instanceof ReceiptError) {
      const status = RECEIPT_ERROR_STATUS[error.code];
      if (status !== undefined) return c.json({ error: error.code }, status);
    }
    throw error;
  }
}

export async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    throw invalidBody();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidBody();
  }
  return parsed as Record<string, unknown>;
}

const invalidBody = () => new Refused(400, "invalid_body");

const optionalText = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw invalidBody();
  return value;
};

export interface PayerInput {
  name: string;
  address: string | null;
  personnummer: string | null;
}

export function parsePayer(value: unknown, requireName = true): PayerInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidBody();
  const raw = value as Record<string, unknown>;
  let name = "";
  if (requireName) {
    if (typeof raw.name !== "string") throw invalidBody();
    name = raw.name;
  } else if (raw.name !== undefined) {
    if (typeof raw.name !== "string") throw invalidBody();
    name = raw.name;
  }
  return {
    name,
    address: optionalText(raw.address),
    personnummer: optionalText(raw.personnummer),
  };
}

export function parseLineDescriptions(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string")) {
    throw invalidBody();
  }
  return value;
}

function parseOptionalLineDescriptions(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  return parseLineDescriptions(value);
}

export interface IssueBody {
  kind: string;
  key: string;
  previewHash: string;
  payer: PayerInput;
  lineDescriptions: string[] | undefined;
}

/** `POST /me/receipts` (requireDetails=false) and `POST /admin/members/:memberId/receipts` (true). */
export function parseIssueBody(body: Record<string, unknown>, requireDetails = true): IssueBody {
  const { kind, key, previewHash } = body;
  if (typeof kind !== "string" || typeof key !== "string" || typeof previewHash !== "string") {
    throw invalidBody();
  }
  return {
    kind,
    key,
    previewHash,
    payer: parsePayer(body.payer, requireDetails),
    lineDescriptions: requireDetails
      ? parseLineDescriptions(body.lineDescriptions)
      : parseOptionalLineDescriptions(body.lineDescriptions),
  };
}

export interface ReissueBody {
  payer: PayerInput;
  lineDescriptions: string[] | undefined;
}

export function parseReissueBody(
  body: Record<string, unknown>,
  requireDetails = true,
): ReissueBody {
  return {
    payer: parsePayer(body.payer, requireDetails),
    lineDescriptions: requireDetails
      ? parseLineDescriptions(body.lineDescriptions)
      : parseOptionalLineDescriptions(body.lineDescriptions),
  };
}

export const VOID_REASON_MAX = 500;

/** `{ reason }`: 1–500 code points after trimming, well-formed, no control characters. */
export function parseVoidReason(body: Record<string, unknown>): string {
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (
    reason === "" ||
    codePointLength(reason) > VOID_REASON_MAX ||
    !isWellFormed(reason) ||
    CONTROL.test(reason)
  ) {
    throw new Refused(400, "invalid_reason");
  }
  return reason;
}

export function parseStateHash(body: Record<string, unknown>): string {
  if (typeof body.stateHash !== "string") throw invalidBody();
  return body.stateHash;
}

/** True for a Postgres unique violation on `constraint` (drizzle may wrap it in `cause`). */
export function isUniqueViolation(error: unknown, constraint: string): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 3; depth++) {
    const pg = e as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (pg.code === "23505" && pg.constraint === constraint) return true;
    e = pg.cause;
  }
  return false;
}
