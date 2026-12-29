import { Button, EmptyState, StatusChip, type StatusTone } from "../../../components/ui";
import { cx } from "../../../lib/cx";
import { navigate } from "../../../lib/navigate";
import {
  AreaGate,
  CalendarIcon,
  FORMAT_LABEL,
  Loaded,
  STATUS_LABEL,
  WEEKDAYS,
  useLoad,
  type SeriesRow,
  type TermStatus,
} from "./shared";
import "./terms.css";

function PlayersIcon({ size = 16 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

function termStatusTone(status: TermStatus): StatusTone {
  if (status === "active") return "success";
  if (status === "open_for_passes") return "sky";
  return "neutral";
}

export function MySeriesPage() {
  return (
    <AreaGate>
      <MySeriesBody />
    </AreaGate>
  );
}

function MySeriesBody() {
  const load = useLoad<{ series: SeriesRow[] }>("/series");

  return (
    <section className="bcq-page bcq-stack" aria-labelledby="my-series-title">
      <div>
        <h1 id="my-series-title" className="bcq-page__title">
          My Series
        </h1>
        <p className="bcq-card__meta" style={{ marginTop: "0.25rem" }}>
          Series you manage as captain
        </p>
      </div>

      <Loaded load={load}>
        {({ series }) =>
          series.length === 0 ? (
            <EmptyState title="No Assigned Series" icon={<CalendarIcon size={18} />}>
              Series you captain will appear here
            </EmptyState>
          ) : (
            <ul className="bcq-list" aria-label="Assigned Series">
              {series.map((s) => {
                const invitedPath = `/series/${encodeURIComponent(s.id)}/invited`;
                const schedulePath = `/admin/terms/series/${encodeURIComponent(s.id)}/schedule`;
                return (
                  <li key={s.id} className="bcq-card">
                    <div className="bcq-card__row">
                      <h2 className="bcq-card__title">{s.name}</h2>
                      <div className="bcq-invited-row__chips">
                        {s.accessMode === "restricted" ? (
                          <StatusChip tone="info">Invite-Only</StatusChip>
                        ) : null}
                        {s.termStatus ? (
                          <StatusChip tone={termStatusTone(s.termStatus)}>
                            {STATUS_LABEL[s.termStatus]}
                          </StatusChip>
                        ) : null}
                      </div>
                    </div>
                    <p className="bcq-card__meta">
                      {s.termName ? `${s.termName} · ` : ""}
                      {FORMAT_LABEL[s.format] ?? s.format} · {WEEKDAYS[s.weekday - 1]} {s.startTime}
                    </p>
                    <div
                      className={cx(
                        "bcq-my-series-actions",
                        s.accessMode === "restricted" && "bcq-my-series-actions--two",
                      )}
                    >
                      {s.accessMode === "restricted" ? (
                        <a
                          className="bcq-btn bcq-btn--tonal"
                          href={invitedPath}
                          onClick={(e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                            e.preventDefault();
                            navigate(invitedPath);
                          }}
                        >
                          <PlayersIcon size={16} />
                          <span>Invited Players</span>
                        </a>
                      ) : null}
                      <Button
                        type="button"
                        variant="tonal"
                        onClick={() => {
                          navigate(schedulePath);
                        }}
                      >
                        <CalendarIcon size={16} />
                        <span>Schedule</span>
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )
        }
      </Loaded>
    </section>
  );
}
