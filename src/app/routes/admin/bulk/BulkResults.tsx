import { useMemo, useState } from "react";

import { SIGN_IN_PATH } from "../../../api/client";
import { Button, type StatusTone } from "../../../components/ui";
import { cx } from "../../../lib/cx";
import { navigate } from "../../../lib/navigate";
import type { Plan, PlanRow } from "./plan";
import type { RowOutcome, RunProgress } from "./run";
import { BulkTable, type TableRow } from "./BulkTable";
import {
  AlertIcon,
  CheckIcon,
  FilterPills,
  LockIcon,
  StopIcon,
  SummaryTiles,
  formatKr,
  plural,
} from "./bulkUi";

export const SESSION_EXPIRED = "Your session expired. Sign in and run the same file again.";

type ResultFilter = "all" | "done" | "skipped" | "failed";

/** Outcome messages from run.ts are sentence case; chips are Title Case. */
const SKIPPED_CHIP: Record<string, string> = {
  "Already charged": "Already Charged",
  "Already a member": "Already a Member",
  "Already imported": "Already Imported",
};

export interface ResultCounts {
  readonly done: number;
  readonly skipped: number;
  readonly failed: number;
}

export function countOutcomes(outcomes: readonly RowOutcome[]): ResultCounts {
  return {
    done: outcomes.filter((o) => o.result === "done").length,
    skipped: outcomes.filter((o) => o.result === "skipped").length,
    failed: outcomes.filter((o) => o.result === "failed").length,
  };
}

/** Plain-language summary used for the header and the completion toast. */
export function resultHeadline(plan: Plan, counts: ResultCounts): string {
  const isImport = plan.mode === "import";
  const verb = isImport ? "Imported" : "Charged";
  if (counts.failed > 0) {
    if (counts.done === 0) return isImport ? "Nothing Imported" : "Nothing Charged";
    return `${String(counts.done)} ${verb}, ${String(counts.failed)} Failed`;
  }
  if (counts.done === 0) return isImport ? "No New Members" : "Nothing New to Charge";
  return `${plural(counts.done, "Member", "Members")} ${verb}`;
}

function explainer(plan: Plan, counts: ResultCounts, sessionExpired: boolean): string {
  if (sessionExpired) return SESSION_EXPIRED;
  const isImport = plan.mode === "import";
  if (counts.failed > 0) {
    if (isImport) {
      return "The import is all or nothing, so no one was added. Fix the rows marked Failed and run it again.";
    }
    return "The other rows went through. Retry the failed rows — rows already charged are never charged twice.";
  }
  if (isImport) {
    return counts.done > 0
      ? "They can sign in with these emails and will land on their accounts, with nothing owed."
      : "Everyone in this file was already a member. Nothing was changed.";
  }
  return counts.done > 0
    ? "Each charge is on the member's ledger with its note. Members see it when they sign in."
    : "Every row in this file was charged before. Running the same file again never charges twice.";
}

function resultRow(row: PlanRow, outcome: RowOutcome, isImport: boolean): TableRow {
  if (outcome.result === "done") {
    return {
      row,
      chip: { tone: "success", label: isImport ? "Imported" : "Charged" },
      messages: [],
      messageTone: "muted",
    };
  }
  if (outcome.result === "skipped") {
    return {
      row,
      chip: { tone: "neutral", label: SKIPPED_CHIP[outcome.message] ?? "Skipped" },
      messages: [],
      messageTone: "muted",
    };
  }
  return {
    row,
    chip: { tone: "danger" satisfies StatusTone, label: "Failed" },
    messages: [outcome.message],
    messageTone: "danger",
  };
}

/** Step 3 while writing: determinate for charges, indeterminate for the single import request. */
export function BulkProgress({
  plan,
  progress,
  stopping,
  onStop,
}: {
  readonly plan: Plan;
  readonly progress: RunProgress | null;
  readonly stopping: boolean;
  readonly onStop: () => void;
}) {
  const isImport = plan.mode === "import";
  const total = progress?.total ?? 0;
  const done = progress?.done ?? 0;
  const label = isImport
    ? `Importing ${plural(
        plan.rows.filter((r) => r.status === "ready").length,
        "member",
        "members",
      )}…`
    : stopping
      ? `Stopping after the current row… ${String(done)} of ${String(total)} done`
      : `Charging ${String(Math.min(done + 1, Math.max(total, 1)))} of ${String(total)}…`;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;

  return (
    <section className="bcq-card bcq-bulk-progress" aria-labelledby="bulk-progress-title">
      <div className="bcq-bulk-progress__head">
        <h2 id="bulk-progress-title" className="bcq-bulk-card__title" aria-live="polite">
          {label}
        </h2>
        {isImport ? null : (
          <Button variant="tonal" disabled={stopping} onClick={onStop}>
            <StopIcon />
            Stop
          </Button>
        )}
      </div>
      {isImport ? (
        <div
          className="bcq-bulk-bar bcq-bulk-bar--indeterminate"
          role="progressbar"
          aria-label="Import progress"
        >
          <span className="bcq-bulk-bar__fill" />
        </div>
      ) : (
        <div
          className="bcq-bulk-bar"
          role="progressbar"
          aria-label="Charges sent"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={done}
          aria-valuetext={`${String(done)} of ${String(total)}`}
        >
          <span className="bcq-bulk-bar__fill" style={{ width: `${String(percent)}%` }} />
        </div>
      )}
      <p className="bcq-bulk-progress__note">
        {isImport
          ? "This takes a few seconds. Keep this page open."
          : "Keep this page open. Stopping keeps the rows already charged."}
      </p>
    </section>
  );
}

/** Step 3 when finished: headline, tiles, the per-row outcome table and what to do next. */
export function BulkResults({
  plan,
  outcomes,
  onRetry,
  onStartOver,
}: {
  readonly plan: Plan;
  readonly outcomes: readonly RowOutcome[];
  readonly onRetry: () => void;
  readonly onStartOver: () => void;
}) {
  const isImport = plan.mode === "import";
  const counts = countOutcomes(outcomes);
  const sessionExpired = outcomes.some(
    (o) => o.result === "failed" && o.message === SESSION_EXPIRED,
  );
  const [filter, setFilter] = useState<ResultFilter>(counts.failed > 0 ? "failed" : "all");
  const rowsByLine = useMemo(() => new Map(plan.rows.map((r) => [r.line, r])), [plan.rows]);
  const rows = useMemo(
    () =>
      outcomes.flatMap((outcome) => {
        const row = rowsByLine.get(outcome.line);
        if (!row || (filter !== "all" && outcome.result !== filter)) return [];
        return [resultRow(row, outcome, isImport)];
      }),
    [outcomes, rowsByLine, filter, isImport],
  );
  const ok = counts.failed === 0;
  const doneSek = isImport
    ? 0
    : outcomes
        .filter((o) => o.result === "done")
        .reduce((sum, o) => sum + (rowsByLine.get(o.line)?.amountSek ?? 0), 0);
  const nextPath = isImport ? "/admin/members" : "/admin/money";

  return (
    <div className="bcq-bulk-results">
      <section className="bcq-card bcq-bulk-result-head" aria-labelledby="bulk-result-title">
        <span
          className={cx("bcq-bulk-result-head__icon", ok ? "is-ok" : "is-warn")}
          aria-hidden="true"
        >
          {sessionExpired ? <LockIcon /> : ok ? <CheckIcon size={20} /> : <AlertIcon size={20} />}
        </span>
        <div className="bcq-bulk-result-head__text">
          <h2 id="bulk-result-title" className="bcq-bulk-result-head__title">
            {resultHeadline(plan, counts)}
          </h2>
          <p className="bcq-bulk-result-head__body">{explainer(plan, counts, sessionExpired)}</p>
        </div>
      </section>

      <section className="bcq-card bcq-bulk-review" aria-label="Results by row">
        <SummaryTiles
          label="Results"
          tiles={[
            {
              label: isImport ? "Imported" : "Charged",
              value: isImport ? String(counts.done) : formatKr(doneSek),
            },
            {
              label: isImport ? "Already Members" : "Already Charged",
              value: String(counts.skipped),
            },
            {
              label: "Failed",
              value: String(counts.failed),
              tone: counts.failed > 0 ? "danger" : "success",
            },
          ]}
        />
        <FilterPills
          name="bulk-result-filter"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "All", count: outcomes.length },
            { value: "done", label: isImport ? "Imported" : "Charged", count: counts.done },
            {
              value: "skipped",
              label: isImport ? "Already Members" : "Already Charged",
              count: counts.skipped,
            },
            { value: "failed", label: "Failed", count: counts.failed },
          ]}
        />
        <BulkTable
          mode={plan.mode}
          caption="Result for each row"
          statusHeader="Result"
          rows={rows}
          emptyText="No rows match this filter"
        />
        <div className="bcq-bulk-actionbar" role="region" aria-label="Next steps">
          <Button variant="tonal" onClick={onStartOver}>
            Start Over
          </Button>
          <div className="bcq-bulk-actionbar__buttons">
            {/* One primary: fix what failed first; otherwise go see the result. */}
            <a
              className={cx("bcq-btn", counts.failed > 0 ? "bcq-btn--tonal" : "bcq-btn--primary")}
              href={nextPath}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                event.preventDefault();
                navigate(nextPath);
              }}
            >
              {isImport ? "View Members" : "View Balances"}
            </a>
            {sessionExpired ? (
              <Button
                variant="primary"
                onClick={() => {
                  window.location.assign(
                    `${SIGN_IN_PATH}?return_to=${encodeURIComponent("/admin/bulk")}`,
                  );
                }}
              >
                Sign In
              </Button>
            ) : counts.failed > 0 ? (
              <Button variant="primary" onClick={onRetry}>
                Retry Failed
              </Button>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );
}
