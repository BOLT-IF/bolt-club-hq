import { useCallback, useEffect, useRef, useState, type JSX, type KeyboardEvent } from "react";

import { apiFetch } from "../../../api/client";
import { ConfirmDialog, CopyButton, EmptyState, useToast } from "../../../components/ui";
import { cx } from "../../../lib/cx";
import { buildPlan, type AdminMember, type BulkMode, type Plan } from "./plan";
import { runCharges, runImport, type RowOutcome, type RunProgress } from "./run";
import { BulkProgress, BulkResults, countOutcomes, resultHeadline } from "./BulkResults";
import { BulkReview, chargedMemberCount } from "./BulkReview";
import { BulkUpload, readCsvFile, type UploadProblem } from "./BulkUpload";
import { CheckIcon, CoinsIcon, MonitorIcon, UsersPlusIcon, formatKr, plural } from "./bulkUi";
import { useWideScreen } from "../../../lib/useWideScreen";
import "./bulk.css";

type Step = "upload" | "review" | "running" | "done";

const MODES: ReadonlyArray<{ value: BulkMode; label: string; icon: () => JSX.Element }> = [
  { value: "import", label: "Import Members", icon: UsersPlusIcon },
  { value: "charges", label: "Add Charges", icon: CoinsIcon },
];

const LOAD_FAILED =
  "Couldn't load your members to check the file. Check your connection and try again.";

/** fileErrors from buildPlan end with an "Allowed columns: …" hint when the header row is wrong. */
function toProblem(fileErrors: readonly string[]): UploadProblem {
  const last = fileErrors.at(-1) ?? "";
  if (fileErrors.length > 1 && last.startsWith("Allowed columns")) {
    return { messages: fileErrors.slice(0, -1), hint: last };
  }
  return { messages: fileErrors };
}

async function loadMembers(): Promise<{ members: AdminMember[]; meId: string }> {
  const [me, list] = await Promise.all([
    apiFetch<{ id: string }>("/me"),
    apiFetch<{ members: AdminMember[] }>("/admin/members"),
  ]);
  return { members: list.members, meId: me.id };
}

function StepIndicator({ step }: { readonly step: Step }) {
  const current = step === "upload" ? 0 : step === "review" ? 1 : 2;
  const finished = step === "done";
  return (
    <ol className="bcq-bulk-steps" aria-label="Progress">
      {["Upload", "Review", "Done"].map((label, index) => {
        const done = index < current || (finished && index === current);
        const isCurrent = index === current;
        return (
          <li
            key={label}
            className={cx("bcq-bulk-step", isCurrent && "is-current", done && "is-done")}
            aria-current={isCurrent ? "step" : undefined}
          >
            <span className="bcq-bulk-step__dot" aria-hidden="true">
              {done ? <CheckIcon size={12} /> : index + 1}
            </span>
            <span className="bcq-bulk-step__label">{label}</span>
            {done && !isCurrent ? <span className="bcq-visually-hidden"> (done)</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

function confirmCopy(plan: Plan): { title: string; description: string; label: string } {
  if (plan.mode === "import") {
    const existing = plan.counts.existing;
    const rest =
      existing > 0
        ? ` ${plural(existing, "existing member is", "existing members are")} left unchanged.`
        : "";
    return {
      title: `Import ${plural(plan.counts.ready, "Member", "Members")}?`,
      description: `They can sign in with these emails and will land on their accounts.${rest}`,
      label: "Import",
    };
  }
  return {
    title: `Charge ${plural(chargedMemberCount(plan), "Member", "Members")}?`,
    description: `${formatKr(plan.totalSek)} in total. Each charge appears on the member's ledger with its note. Running the same file again won't charge twice.`,
    label: "Charge Members",
  };
}

/** Admin bulk import and charges from a CSV: upload, review, confirm, results. Desktop only by design. */
export function BulkPage() {
  const wide = useWideScreen();
  const toast = useToast();
  const [mode, setMode] = useState<BulkMode>("import");
  const [step, setStep] = useState<Step>("upload");
  const [problem, setProblem] = useState<UploadProblem | null>(null);
  const [checking, setChecking] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [sourceName, setSourceName] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [pendingMode, setPendingMode] = useState<BulkMode | null>(null);
  const [progress, setProgress] = useState<RunProgress | null>(null);
  const [outcomes, setOutcomes] = useState<RowOutcome[]>([]);
  const [stopping, setStopping] = useState(false);
  const [runningPlan, setRunningPlan] = useState<Plan | null>(null);
  const [reviewId, setReviewId] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  // Stop finishes the row in flight: the abort fires from onProgress, which runs between rows.
  const stopRequested = useRef(false);
  // Bumped on every reset so a late file read or member fetch can't overwrite a newer state.
  const generation = useRef(0);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (step !== "running") return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, [step]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const reset = useCallback((nextMode: BulkMode) => {
    generation.current += 1;
    setMode(nextMode);
    setStep("upload");
    setProblem(null);
    setChecking(false);
    setPlan(null);
    setOutcomes([]);
    setProgress(null);
    setConfirming(false);
  }, []);

  const review = useCallback(
    (text: string, name: string) => {
      const gen = generation.current;
      setChecking(true);
      setProblem(null);
      // Fresh member list every time, so a file reviewed after an import sees the new members.
      loadMembers().then(
        ({ members, meId }) => {
          if (gen !== generation.current) return;
          setChecking(false);
          const next = buildPlan(mode, text, members, meId);
          if (next.fileErrors.length > 0) {
            setProblem(toProblem(next.fileErrors));
            setPlan(null);
            setStep("upload");
            return;
          }
          setPlan(next);
          setSourceName(name);
          setReviewId((id) => id + 1);
          setStep("review");
        },
        () => {
          if (gen !== generation.current) return;
          setChecking(false);
          setProblem({ messages: [LOAD_FAILED] });
          setStep("upload");
        },
      );
    },
    [mode],
  );

  const replaceFile = (file: File) => {
    readCsvFile(file).then(
      (text) => {
        review(text, file.name);
      },
      (error: unknown) => {
        setProblem({
          messages: [error instanceof Error ? error.message : "Couldn't read this file."],
        });
        setPlan(null);
        setStep("upload");
      },
    );
  };

  const run = async (target: Plan, previous: readonly RowOutcome[]) => {
    setStep("running");
    setRunningPlan(target);
    setStopping(false);
    setProgress(null);
    stopRequested.current = false;
    const controller = new AbortController();
    abortRef.current = controller;
    const onProgress = (p: RunProgress) => {
      setProgress(p);
      if (stopRequested.current) controller.abort();
    };
    const fresh =
      target.mode === "import"
        ? await runImport(target)
        : await runCharges(target, onProgress, controller.signal);
    abortRef.current = null;
    const byLine = new Map(fresh.map((o) => [o.line, o]));
    const merged = previous.length === 0 ? fresh : previous.map((o) => byLine.get(o.line) ?? o);
    setOutcomes(merged);
    setStep("done");
    const counts = countOutcomes(merged);
    toast.show(resultHeadline(target, counts), counts.failed > 0 ? "danger" : "success");
  };

  const startRun = () => {
    if (!plan) return;
    setConfirming(false);
    void run(plan, []);
  };

  const retryFailed = () => {
    if (!plan) return;
    const failed = new Set(outcomes.filter((o) => o.result === "failed").map((o) => o.line));
    void run({ ...plan, rows: plan.rows.filter((r) => failed.has(r.line)) }, outcomes);
  };

  const requestMode = (next: BulkMode) => {
    if (next === mode || step === "running") return;
    if (step === "review") {
      setPendingMode(next);
      return;
    }
    reset(next);
  };

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const nextIndex = (index + (event.key === "ArrowRight" ? 1 : MODES.length - 1)) % MODES.length;
    const next = MODES[nextIndex];
    if (!next) return;
    tabRefs.current[nextIndex]?.focus();
    requestMode(next.value);
  };

  const header = (
    <header className="bcq-bulk-head">
      <h1 id="admin-bulk-title" className="bcq-page__title">
        Bulk Actions
      </h1>
      <p className="bcq-bulk-head__subtitle">
        Add many members or charges at once from a spreadsheet.
      </p>
    </header>
  );

  if (!wide) {
    return (
      <section
        className="bcq-page bcq-bulk-page bcq-bulk-page--narrow"
        aria-labelledby="admin-bulk-title"
      >
        {header}
        <EmptyState
          title="Open on a Computer"
          icon={<MonitorIcon />}
          action={
            <CopyButton
              value={`${window.location.origin}/admin/bulk`}
              label="Copy Link"
              ariaLabel="Copy Link to Bulk Actions"
            />
          }
        >
          Bulk actions work with spreadsheets, so they need a bigger screen. Open this page on a
          laptop or tablet.
        </EmptyState>
      </section>
    );
  }

  const copy = plan ? confirmCopy(plan) : null;
  const pendingLabel = MODES.find((m) => m.value === pendingMode)?.label ?? "";

  return (
    <section className="bcq-page bcq-bulk-page" aria-labelledby="admin-bulk-title">
      {header}

      <div className="bcq-bulk-controls">
        <div className="bcq-bulk-modes" role="tablist" aria-label="Bulk action">
          {MODES.map((m, index) => {
            const Icon = m.icon;
            const selected = m.value === mode;
            return (
              <button
                key={m.value}
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                id={`bulk-tab-${m.value}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="bulk-panel"
                tabIndex={selected ? 0 : -1}
                disabled={step === "running"}
                className={cx("bcq-bulk-mode", selected && "is-active")}
                onClick={() => {
                  requestMode(m.value);
                }}
                onKeyDown={(event) => {
                  onTabKey(event, index);
                }}
              >
                <Icon />
                <span>{m.label}</span>
              </button>
            );
          })}
        </div>
        <StepIndicator step={step} />
      </div>

      <div
        id="bulk-panel"
        role="tabpanel"
        aria-labelledby={`bulk-tab-${mode}`}
        className="bcq-bulk-panel"
      >
        {step === "upload" ? (
          <BulkUpload
            key={mode}
            mode={mode}
            problem={problem}
            busy={checking}
            onText={review}
            onReadError={(message) => {
              setProblem({ messages: [message] });
            }}
          />
        ) : null}
        {step === "review" && plan ? (
          <BulkReview
            key={reviewId}
            plan={plan}
            sourceName={sourceName}
            onReplaceFile={replaceFile}
            onCancel={() => {
              reset(mode);
            }}
            onConfirm={() => {
              setConfirming(true);
            }}
          />
        ) : null}
        {step === "running" && runningPlan ? (
          <BulkProgress
            plan={runningPlan}
            progress={progress}
            stopping={stopping}
            onStop={() => {
              setStopping(true);
              stopRequested.current = true;
            }}
          />
        ) : null}
        {step === "done" && plan ? (
          <BulkResults
            key={outcomes.map((o) => o.result).join("")}
            plan={plan}
            outcomes={outcomes}
            onRetry={retryFailed}
            onStartOver={() => {
              reset(mode);
            }}
          />
        ) : null}
      </div>

      {copy ? (
        <ConfirmDialog
          open={confirming}
          title={copy.title}
          description={copy.description}
          confirmLabel={copy.label}
          onConfirm={startRun}
          onCancel={() => {
            setConfirming(false);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={pendingMode !== null}
        title={`Switch to ${pendingLabel}?`}
        description="The file you loaded will be cleared. Nothing has been saved yet."
        confirmLabel="Switch"
        onConfirm={() => {
          if (pendingMode) reset(pendingMode);
          setPendingMode(null);
        }}
        onCancel={() => {
          setPendingMode(null);
        }}
      />
    </section>
  );
}
