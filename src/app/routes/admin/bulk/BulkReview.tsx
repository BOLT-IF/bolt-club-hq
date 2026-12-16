import { useMemo, useState } from "react";

import { Button } from "../../../components/ui";
import type { Plan, PlanRow } from "./plan";
import { BulkTable, type TableRow } from "./BulkTable";
import { FilePickerButton } from "./BulkUpload";
import { FileIcon, FilterPills, SummaryTiles, formatKr, plural, type Tile } from "./bulkUi";

type ReviewFilter = "all" | "ready" | "other" | "error";

/** Distinct members a charge plan will touch (one member can have several charges with different notes). */
export function chargedMemberCount(plan: Plan): number {
  return new Set(
    plan.rows
      .filter((r) => r.status === "ready" || r.status === "warning")
      .map((r) => r.memberId ?? r.email),
  ).size;
}

export function confirmLabel(plan: Plan): string {
  if (plan.mode === "import") {
    return plan.counts.ready > 0
      ? `Import ${plural(plan.counts.ready, "Member", "Members")}`
      : "Import Members";
  }
  return plan.totalSek > 0 ? `Charge ${formatKr(plan.totalSek)}` : "Charge Members";
}

function statusLine(plan: Plan): { text: string; tone: "danger" | "ready" | "muted" } {
  const { counts } = plan;
  if (counts.error > 0) {
    return {
      text: `${plural(counts.error, "row needs", "rows need")} fixing before you can continue.`,
      tone: "danger",
    };
  }
  if (plan.mode === "import") {
    if (counts.ready === 0) {
      return {
        text: "Everyone in this file is already a member. Nothing to import.",
        tone: "muted",
      };
    }
    return {
      text: `Ready to import ${plural(counts.ready, "new member", "new members")}.`,
      tone: "ready",
    };
  }
  const members = chargedMemberCount(plan);
  if (members === 0) return { text: "Nothing to charge in this file.", tone: "muted" };
  return {
    text: `Ready to charge ${plural(members, "member", "members")} ${formatKr(plan.totalSek)} in total.`,
    tone: "ready",
  };
}

function reviewRow(row: PlanRow): TableRow {
  switch (row.status) {
    case "ready":
      return { row, chip: { tone: "success", label: "Ready" }, messages: [], messageTone: "muted" };
    case "existing":
      // The chip already says it; repeating "Already a member" under the row is noise.
      return {
        row,
        chip: { tone: "neutral", label: "Already a Member" },
        messages: [],
        messageTone: "muted",
      };
    case "warning":
      return {
        row,
        chip: { tone: "warning", label: row.memberStatus === "pending" ? "Pending" : "Inactive" },
        messages: row.messages,
        messageTone: "warning",
      };
    case "error":
      return {
        row,
        chip: { tone: "danger", label: "Error" },
        messages: row.messages,
        messageTone: "danger",
      };
  }
}

function matches(row: PlanRow, filter: ReviewFilter): boolean {
  if (filter === "all") return true;
  if (filter === "ready") return row.status === "ready";
  if (filter === "error") return row.status === "error";
  return row.status === "existing" || row.status === "warning";
}

/** Step 2: what the file will do, with every problem listed, before anything is written. */
export function BulkReview({
  plan,
  sourceName,
  onReplaceFile,
  onCancel,
  onConfirm,
}: {
  readonly plan: Plan;
  readonly sourceName: string;
  readonly onReplaceFile: (file: File) => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const { counts } = plan;
  const isImport = plan.mode === "import";
  const [filter, setFilter] = useState<ReviewFilter>(counts.error > 0 ? "error" : "all");
  const rows = useMemo(
    () => plan.rows.filter((r) => matches(r, filter)).map(reviewRow),
    [plan.rows, filter],
  );
  const status = statusLine(plan);

  const tiles: Tile[] = isImport
    ? [
        { label: "Rows", value: String(counts.total) },
        { label: "New Members", value: String(counts.ready) },
        { label: "Already Members", value: String(counts.existing) },
      ]
    : [
        { label: "Rows", value: String(counts.total) },
        { label: "Members to Charge", value: String(chargedMemberCount(plan)) },
        { label: "Total", value: formatKr(plan.totalSek) },
      ];
  tiles.push({
    label: "Errors",
    value: String(counts.error),
    tone: counts.error > 0 ? "danger" : "success",
  });

  const otherCount = isImport ? counts.existing : counts.warning;

  return (
    <section className="bcq-card bcq-bulk-review" aria-labelledby="bulk-review-title">
      <h2 id="bulk-review-title" className="bcq-visually-hidden">
        Review
      </h2>
      <div className="bcq-bulk-filechip">
        <span className="bcq-icon-badge bcq-icon-badge--slate" aria-hidden="true">
          <FileIcon />
        </span>
        <span className="bcq-bulk-filechip__text">
          <span className="bcq-bulk-filechip__name">{sourceName}</span>
          <span className="bcq-bulk-filechip__meta">{plural(counts.total, "row", "rows")}</span>
        </span>
        <FilePickerButton label="Choose Another File" onFile={onReplaceFile} />
      </div>

      <SummaryTiles label="Summary" tiles={tiles} />

      <FilterPills
        name="bulk-review-filter"
        value={filter}
        onChange={setFilter}
        options={[
          { value: "all", label: "All", count: counts.total },
          { value: "ready", label: "Ready", count: counts.ready },
          { value: "other", label: isImport ? "Already Members" : "Warnings", count: otherCount },
          { value: "error", label: "Errors", count: counts.error },
        ]}
      />

      <BulkTable
        mode={plan.mode}
        caption={isImport ? "Members in the file" : "Charges in the file"}
        rows={rows}
        emptyText="No rows match this filter"
      />

      <div className="bcq-bulk-actionbar" role="region" aria-label="Review actions">
        <p className={`bcq-bulk-actionbar__status bcq-bulk-actionbar__status--${status.tone}`}>
          {status.text}
        </p>
        <div className="bcq-bulk-actionbar__buttons">
          <Button variant="tonal" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!plan.canConfirm} onClick={onConfirm}>
            {confirmLabel(plan)}
          </Button>
        </div>
      </div>
    </section>
  );
}
