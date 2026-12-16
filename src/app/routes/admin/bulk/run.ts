import { ApiError, apiFetch } from "../../../api/client";
import { describeError } from "../money/moneyApi";
import type { Plan, PlanRow } from "./plan";

export type RowOutcome = {
  line: number;
  result: "done" | "skipped" | "failed";
  message: string;
  balanceSek?: number;
};

export interface RunProgress {
  done: number;
  total: number;
}

const SESSION_EXPIRED = "Your session expired. Sign in and run the same file again.";

/** Lowercase hex SHA-256 of a string, via the Web Crypto API. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Same member, amount and note gives the same key, so running the same file twice never charges twice. */
export async function chargeKey(
  memberId: string,
  amountSek: number,
  note: string,
): Promise<string> {
  return `bulk-charge:${await sha256Hex(`${memberId}|${String(amountSek)}|${note}`)}`;
}

const isUnauthorized = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 401;

const isAbort = (error: unknown): boolean =>
  error instanceof DOMException && error.name === "AbortError";

// ---------------------------------------------------------------------------------------------
// Import

interface ImportResponse {
  results?: { row: number; email: string; memberAction: "created" | "existing" }[];
}

const IMPORT_FIELD_ERRORS: Record<string, string> = {
  invalid_display_name: "Name is missing or over 80 characters.",
  invalid_email: "Email isn't a valid address.",
  duplicate_email: "Email appears more than once in the file.",
  invalid_roster_name: "Roster name is over 40 characters.",
  duplicate_payment_ref: "Payment reference appears more than once in the file.",
  invalid_payment_ref: "Payment reference isn't valid.",
};

const IMPORT_CODE_ERRORS: Record<string, string> = {
  member_erased: "A member with one of these emails was erased, so nothing was imported.",
  payment_ref_taken:
    "A payment reference is already used by another member, so nothing was imported.",
};

const IMPORT_ABORTED = "Nothing was imported because another row has a problem.";

const failAll = (rows: readonly PlanRow[], message: string): RowOutcome[] =>
  rows.map((r) => ({ line: r.line, result: "failed", message }));

function importBody(rows: readonly PlanRow[]): { rows: Record<string, unknown>[] } {
  return {
    rows: rows.map((r) => ({
      displayName: r.displayName,
      email: r.email,
      ...(r.rosterName ? { rosterName: r.rosterName } : {}),
      ...(r.paymentRef ? { paymentRef: r.paymentRef } : {}),
      openingBalanceSek: 0,
    })),
  };
}

function importFailure(error: unknown, sent: readonly PlanRow[]): RowOutcome[] {
  if (isUnauthorized(error)) return failAll(sent, SESSION_EXPIRED);
  if (error instanceof ApiError) {
    const body = error.body as { error?: unknown; errors?: unknown } | null;
    if (body?.error === "invalid_import_rows" && Array.isArray(body.errors)) {
      const byRow = new Map<number, string>();
      for (const e of body.errors as { row?: unknown; error?: unknown }[]) {
        if (typeof e.row !== "number" || byRow.has(e.row)) continue;
        const text = typeof e.error === "string" ? IMPORT_FIELD_ERRORS[e.error] : undefined;
        byRow.set(e.row, text ?? "This row isn't valid.");
      }
      return sent.map((r, i) => ({
        line: r.line,
        result: "failed",
        message: byRow.get(i) ?? IMPORT_ABORTED,
      }));
    }
    const code = typeof body?.error === "string" ? IMPORT_CODE_ERRORS[body.error] : undefined;
    if (code) return failAll(sent, code);
  }
  return failAll(sent, describeError(error));
}

/**
 * One POST for all new members, with an opening balance of 0. Rows already in the club are not
 * sent. The key comes from the body, so submitting the same file again replays instead of re-importing.
 */
export async function runImport(plan: Plan): Promise<RowOutcome[]> {
  const sent = plan.rows.filter((r) => r.status === "ready" || r.status === "warning");
  const existing = new Map<number, RowOutcome>(
    plan.rows
      .filter((r) => r.status === "existing")
      .map((r) => [r.line, { line: r.line, result: "skipped", message: "Already a member" }]),
  );
  const merge = (outcomes: readonly RowOutcome[]): RowOutcome[] => {
    const sentByLine = new Map(outcomes.map((o) => [o.line, o]));
    return plan.rows.flatMap((r) => {
      const outcome = existing.get(r.line) ?? sentByLine.get(r.line);
      return outcome ? [outcome] : [];
    });
  };
  if (sent.length === 0) return merge([]);

  const body = importBody(sent);
  const flag = { replayed: false };
  try {
    const key = `bulk-import:${await sha256Hex(JSON.stringify(body))}`;
    const response = await apiFetch<ImportResponse>("/admin/members/import", {
      method: "POST",
      body,
      idempotencyKey: key,
      redirectOnUnauthorized: false,
      onResponse: (r) => {
        flag.replayed = r.headers.get("Idempotent-Replayed") === "true";
      },
    });
    const actions = new Map((response.results ?? []).map((r) => [r.row, r.memberAction]));
    return merge(
      sent.map((r, i): RowOutcome => {
        if (flag.replayed) return { line: r.line, result: "skipped", message: "Already imported" };
        if (actions.get(i) === "existing") {
          return { line: r.line, result: "skipped", message: "Already a member" };
        }
        return { line: r.line, result: "done", message: "Imported" };
      }),
    );
  } catch (error) {
    return merge(importFailure(error, sent));
  }
}

// ---------------------------------------------------------------------------------------------
// Charges

/**
 * One manual charge per row, in order, so a failure on one row never blocks the others.
 * Stops early on a 401 or when `signal` aborts; the rows it didn't reach come back as failed
 * so the caller can offer a retry (the keys make re-running safe).
 */
export async function runCharges(
  plan: Plan,
  onProgress: (p: RunProgress) => void,
  signal?: AbortSignal,
): Promise<RowOutcome[]> {
  const rows = plan.rows.filter((r) => r.status === "ready" || r.status === "warning");
  const total = rows.length;
  const outcomes: RowOutcome[] = [];
  const stopAt = (from: number, message: string) => {
    for (const r of rows.slice(from)) outcomes.push({ line: r.line, result: "failed", message });
  };

  onProgress({ done: 0, total });
  for (const [i, row] of rows.entries()) {
    if (signal?.aborted) {
      stopAt(i, "Stopped before this row was charged.");
      break;
    }
    const memberId = row.memberId ?? "";
    const amountSek = row.amountSek ?? 0;
    const note = row.note ?? "";
    const flag = { replayed: false };
    try {
      const response = await apiFetch<{ entryId: string; balanceSek: number }>(
        "/admin/adjustments",
        {
          method: "POST",
          body: { type: "charge", memberId, amountSek, note },
          idempotencyKey: await chargeKey(memberId, amountSek, note),
          redirectOnUnauthorized: false,
          ...(signal ? { signal } : {}),
          onResponse: (r) => {
            flag.replayed = r.headers.get("Idempotent-Replayed") === "true";
          },
        },
      );
      outcomes.push({
        line: row.line,
        result: flag.replayed ? "skipped" : "done",
        message: flag.replayed ? "Already charged" : "Charged",
        balanceSek: response.balanceSek,
      });
    } catch (error) {
      if (isUnauthorized(error)) {
        stopAt(i, SESSION_EXPIRED);
        break;
      }
      if (isAbort(error)) {
        stopAt(i, "Stopped while saving this row. Run the same file again to check it.");
        break;
      }
      outcomes.push({ line: row.line, result: "failed", message: describeError(error) });
    }
    onProgress({ done: i + 1, total });
  }
  return outcomes;
}
