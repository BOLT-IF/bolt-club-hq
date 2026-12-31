import { useEffect, useRef, useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../../../api/client";
import {
  BottomSheet,
  Button,
  ConfirmDialog,
  EmptyState,
  StatusChip,
  useToast,
} from "../../../../components/ui";
import { cx } from "../../../../lib/cx";
import { useBackTarget } from "../../../../shell/AppShell";
import { useRouteParams } from "../../../registry";
import {
  AreaGate,
  CheckMarkIcon,
  Loaded,
  TextField,
  WEEKDAYS,
  errorMessage,
  toWhole,
  useLoad,
} from "../shared";
import "../terms.css";

/** Club time zone (PLAN A1). Display only; the server does all date maths. */
const ZONE = "Europe/Stockholm";
const MAX_TITLE_LEN = 120;
const MAX_LOCATION_LEN = 200;
const MAX_ADHOC_FEE = 100_000;

function LockIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

interface OccurrenceEvent {
  id: string;
  title?: string;
  startsAt: string;
  location: string | null;
  capacity: number;
  maxGuestsPerMember: number;
  adhocFee?: number;
  status: "scheduled" | "closed" | "cancelled" | "completed";
}

interface Occurrence {
  date: string;
  skipped: boolean;
  event: OccurrenceEvent | null;
  canSkipDraftEvent?: boolean;
}

interface Listing {
  series: {
    id: string;
    termId: string;
    name: string;
    weekday: number;
    startTime: string;
    adhocFee?: number;
    skipDates: string[];
    skipDatesLocked: boolean;
  };
  occurrences: Occurrence[];
  canEditAdminFields?: boolean;
}

const STATUS: Record<OccurrenceEvent["status"], string> = {
  scheduled: "Scheduled",
  closed: "Closed",
  cancelled: "Cancelled",
  completed: "Completed",
};

const dayLabel = (date: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(new Date(`${date}T00:00:00Z`));

const localTime = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));

const formatFee = (fee: number) => (fee === 0 ? "Free" : `${String(fee)} kr`);

const codeOf = (error: unknown) =>
  error instanceof ApiError ? (error.body as Record<string, unknown> | null) : null;

export function SchedulePage() {
  return (
    <AreaGate>
      <Schedule />
    </AreaGate>
  );
}

function Schedule() {
  const { id = "" } = useRouteParams();
  const base = `/series/${encodeURIComponent(id)}`;
  const load = useLoad<Listing>(`${base}/occurrences`);

  return (
    <section className="bcq-page bcq-stack">
      <Loaded load={load}>
        {(data) => (
          <ScheduleBody key={JSON.stringify(data)} base={base} data={data} reload={load.reload} />
        )}
      </Loaded>
    </section>
  );
}

function setsEqual(a: ReadonlySet<string>, b: readonly string[]): boolean {
  if (a.size !== b.length) return false;
  return b.every((item) => a.has(item));
}

function OccurrenceMeta({
  event,
  seriesAdhocFee,
}: {
  readonly event: OccurrenceEvent;
  readonly seriesAdhocFee: number | undefined;
}) {
  const isCustomFee =
    seriesAdhocFee !== undefined &&
    event.adhocFee !== undefined &&
    event.adhocFee !== seriesAdhocFee;

  return (
    <span className="bcq-card__meta">
      {`${event.location ?? "No location"} · ${String(event.capacity)} spots`}
      {event.adhocFee !== undefined ? (
        <>
          {" · "}
          {isCustomFee ? (
            <span className="bcq-occ-fee--custom">{formatFee(event.adhocFee)}</span>
          ) : (
            formatFee(event.adhocFee)
          )}
        </>
      ) : null}
    </span>
  );
}

function ScheduleBody({
  base,
  data,
  reload,
}: {
  readonly base: string;
  readonly data: Listing;
  readonly reload: () => void;
}) {
  const toast = useToast();
  const { series, occurrences } = data;
  const canEditAdminFields = data.canEditAdminFields === true;
  const [skip, setSkip] = useState<ReadonlySet<string>>(() => new Set(series.skipDates));
  const [lockBlocked, setLockBlocked] = useState(false);
  const [confirmDraftSkip, setConfirmDraftSkip] = useState(false);
  const draftSkipKey = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<OccurrenceEvent | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [batchOpen, setBatchOpen] = useState(false);

  useBackTarget(
    canEditAdminFields
      ? { label: series.name, fallback: `/admin/terms/series/${series.id}` }
      : { label: "My Series", fallback: "/my-series" },
  );

  const hasSkipChanges = !setsEqual(skip, series.skipDates);
  const occurrenceCount = occurrences.filter((occurrence) => !occurrence.skipped).length;
  const draftRemovals = occurrences.flatMap(({ date, event, canSkipDraftEvent }) =>
    canSkipDraftEvent && event && skip.has(date) && !series.skipDates.includes(date)
      ? [{ date, id: event.id }]
      : [],
  );
  const scheduledEvents = occurrences.flatMap((o) =>
    o.event?.status === "scheduled" && !skip.has(o.date) ? [o.event] : [],
  );
  const canBatchSelect = canEditAdminFields && scheduledEvents.length >= 2;
  const allSelected = scheduledEvents.length > 0 && selectedIds.size === scheduledEvents.length;
  const selectedEvents = scheduledEvents.filter((e) => selectedIds.has(e.id));

  function toggleSelected(eventId: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  }

  function exitSelectMode() {
    setBatchOpen(false);
    setSelectMode(false);
    setSelectedIds(new Set());
  }

  async function generate() {
    setBusy(true);
    try {
      const res = await apiFetch<{ created: number }>(`${base}/generate-events`, {
        method: "POST",
      });
      toast.show(
        res.created === 1 ? "1 event created" : `${String(res.created)} events created`,
        "success",
      );
      reload();
    } catch (error) {
      toast.show(errorMessage(error), "danger");
    } finally {
      setBusy(false);
    }
  }

  function toggleSkip(date: string, checked: boolean) {
    draftSkipKey.current = null;
    setSkip((current) => {
      const next = new Set(current);
      if (checked) next.add(date);
      else next.delete(date);
      return next;
    });
  }

  async function saveSkips(overrideLock: boolean) {
    setBusy(true);
    try {
      const removeDraftEventIds = draftRemovals.map(({ id }) => id);
      const draftOptions =
        removeDraftEventIds.length > 0
          ? { idempotencyKey: (draftSkipKey.current ??= newIdempotencyKey()) }
          : {};
      await apiFetch(`${base}/skip-dates`, {
        method: "PUT",
        body: {
          skipDates: [...skip].sort(),
          ...(overrideLock ? { overrideLock: true } : {}),
          ...(removeDraftEventIds.length > 0 ? { removeDraftEventIds } : {}),
        },
        ...draftOptions,
      });
      setConfirmDraftSkip(false);
      setLockBlocked(false);
      toast.show("Skip-dates saved", "success");
      reload();
    } catch (error) {
      const body = codeOf(error);
      if (body?.error === "skip_dates_locked") {
        setConfirmDraftSkip(false);
        setLockBlocked(true);
      } else if (
        body?.error === "draft_occurrence_term_open" ||
        body?.error === "draft_occurrence_changed"
      ) {
        toast.show("The schedule changed. Review the current dates and try again.", "danger");
        reload();
      } else if (body?.error === "draft_occurrence_in_use") {
        setConfirmDraftSkip(false);
        toast.show(
          "A selected occurrence has bookings or payment history. Clear its skip switch to save your other changes.",
          "danger",
        );
      } else if (body?.error === "skip_date_has_event") {
        setConfirmDraftSkip(false);
        toast.show("A date with an event can't be skipped. Review the schedule.", "danger");
      } else toast.show(errorMessage(error), "danger");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div>
        <h1 className="bcq-page__title">{series.name} Schedule</h1>
        <p className="bcq-card__meta" style={{ marginTop: "0.3rem" }}>
          {`Every ${WEEKDAYS[series.weekday - 1] ?? ""} at ${series.startTime} (Stockholm time)`}
        </p>
      </div>

      <div>
        <Button block disabled={busy} onClick={() => void generate()}>
          Generate Events
        </Button>
        <p className="bcq-card__meta" style={{ marginTop: "0.45rem" }}>
          Creates missing nights only. Edited and cancelled nights stay unchanged.
        </p>
      </div>

      {series.skipDatesLocked ? (
        <p className="bcq-terms-info-banner">
          <span className="bcq-terms-info-banner__icon" aria-hidden="true">
            <LockIcon />
          </span>
          <span>
            Skip-dates are locked because passes are on sale. Changing them requires an override.
          </span>
        </p>
      ) : null}

      <div className="bcq-terms-sec-head">
        <h2 className="bcq-terms-sec-label">Occurrences ({occurrenceCount})</h2>
        {canBatchSelect ? (
          selectMode ? (
            <div className="bcq-occ-sec-actions">
              <Button
                type="button"
                variant="tonal"
                className="bcq-btn--compact"
                disabled={busy}
                onClick={() => {
                  setSelectedIds(
                    allSelected ? new Set() : new Set(scheduledEvents.map((e) => e.id)),
                  );
                }}
              >
                {allSelected ? "Clear" : "Select All"}
              </Button>
              <Button
                type="button"
                variant="tonal"
                className="bcq-btn--compact"
                disabled={busy}
                onClick={exitSelectMode}
              >
                Done
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="tonal"
              className="bcq-btn--compact"
              disabled={busy}
              onClick={() => {
                setSelectMode(true);
                setSelectedIds(new Set());
              }}
            >
              Select
            </Button>
          )
        ) : null}
      </div>

      {occurrences.length === 0 ? (
        <EmptyState title="No Dates">This term has no dates for this weekday</EmptyState>
      ) : (
        <ul
          className={cx(
            "bcq-list",
            selectMode && selectedEvents.length > 0 && "bcq-occ-list--selecting",
          )}
        >
          {occurrences.map((o) => {
            const event = o.event;
            const customTitle = event?.title && event.title !== series.name ? event.title : null;
            const pendingDraftSkip = o.canSkipDraftEvent && skip.has(o.date);
            const selectable = selectMode && event?.status === "scheduled" && !skip.has(o.date);

            if (selectable) {
              const isSelected = selectedIds.has(event.id);
              return (
                <li key={o.date}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isSelected}
                    className={cx("bcq-card bcq-occ-select-card", isSelected && "is-selected")}
                    onClick={() => {
                      toggleSelected(event.id);
                    }}
                  >
                    <span className="bcq-occ-select-card__check" aria-hidden="true">
                      {isSelected ? <CheckMarkIcon /> : null}
                    </span>
                    <span className="bcq-occ-select-card__body">
                      <span className="bcq-card__row">
                        <span className="bcq-card__title bcq-terms-input--tabular">
                          {`${dayLabel(o.date)} · ${localTime(event.startsAt)}`}
                        </span>
                        <StatusChip tone="success">{STATUS[event.status]}</StatusChip>
                      </span>
                      {customTitle ? <span className="bcq-occ-title">{customTitle}</span> : null}
                      <OccurrenceMeta event={event} seriesAdhocFee={series.adhocFee} />
                    </span>
                  </button>
                </li>
              );
            }

            return (
              <li key={o.date} className={cx("bcq-card", selectMode && "bcq-occ-card--muted")}>
                <div className="bcq-card__row">
                  <span className="bcq-card__title bcq-terms-input--tabular">
                    {dayLabel(o.date)}
                    {event ? ` · ${localTime(event.startsAt)}` : ""}
                  </span>
                  {pendingDraftSkip ? (
                    <StatusChip tone="warning">Skip Pending</StatusChip>
                  ) : event ? (
                    <StatusChip tone={event.status === "cancelled" ? "danger" : "success"}>
                      {STATUS[event.status]}
                    </StatusChip>
                  ) : o.skipped ? (
                    <StatusChip tone="warning">Skipped</StatusChip>
                  ) : (
                    <StatusChip>Not Generated</StatusChip>
                  )}
                </div>
                {customTitle ? <p className="bcq-occ-title">{customTitle}</p> : null}
                {event ? (
                  <div className="bcq-card__row">
                    <OccurrenceMeta event={event} seriesAdhocFee={series.adhocFee} />
                    {!selectMode && !pendingDraftSkip && event.status === "scheduled" ? (
                      <Button
                        variant="tonal"
                        className="bcq-btn--compact bcq-occ-edit-btn"
                        aria-label={`Edit ${dayLabel(o.date)}`}
                        onClick={() => {
                          setEditing(event);
                        }}
                      >
                        Edit
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {canEditAdminFields && (!event || o.canSkipDraftEvent) ? (
                  <div className="bcq-occ-switch-row">
                    <span className="bcq-occ-switch-row__label">Skip This Date</span>
                    <input
                      type="checkbox"
                      role="switch"
                      className="bcq-switch"
                      disabled={busy || selectMode}
                      checked={skip.has(o.date)}
                      aria-label={`Skip ${dayLabel(o.date)}`}
                      onChange={(e) => {
                        toggleSkip(o.date, e.target.checked);
                      }}
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {canEditAdminFields && !selectMode && (!series.skipDatesLocked || hasSkipChanges) ? (
        <Button
          variant="tonal"
          disabled={busy || !hasSkipChanges}
          onClick={() => {
            if (draftRemovals.length > 0) setConfirmDraftSkip(true);
            else void saveSkips(false);
          }}
        >
          Save Skip-Dates
        </Button>
      ) : null}

      {selectMode && selectedEvents.length > 0 ? (
        <div className="bcq-occ-sticky-bar" role="region" aria-label="Selected occurrences">
          <div className="bcq-occ-sticky-bar__inner">
            <span className="bcq-occ-sticky-bar__count">
              {`${String(selectedEvents.length)} ${selectedEvents.length === 1 ? "Night Selected" : "Nights Selected"}`}
            </span>
            <Button
              type="button"
              className="bcq-btn--compact"
              disabled={busy}
              onClick={() => {
                setBatchOpen(true);
              }}
            >
              Edit Selected
            </Button>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirmDraftSkip}
        title={
          draftRemovals.length === 1 ? "Remove Draft Occurrence?" : "Remove Draft Occurrences?"
        }
        description={`Remove the generated ${draftRemovals.length === 1 ? "occurrence" : "occurrences"} on ${draftRemovals.map(({ date }) => dayLabel(date)).join(", ")} and save ${draftRemovals.length === 1 ? "this date" : "these dates"} as skipped.`}
        confirmLabel={busy ? "Saving…" : "Remove and Skip"}
        destructive
        disabled={busy}
        onConfirm={() => void saveSkips(false)}
        onCancel={() => {
          setConfirmDraftSkip(false);
        }}
      />

      <ConfirmDialog
        open={lockBlocked}
        title="Override Locked Skip-Dates?"
        description="Passes are already on sale for this series. Buyers were told how many nights they get, so change skip-dates only if you must."
        confirmLabel={busy ? "Saving…" : "Save Anyway"}
        destructive
        onConfirm={() => void saveSkips(true)}
        onCancel={() => {
          if (!busy) setLockBlocked(false);
        }}
      />

      <EditSheet
        base={base}
        event={editing}
        seriesName={series.name}
        seriesAdhocFee={series.adhocFee}
        canEditAdminFields={canEditAdminFields}
        onClose={() => {
          setEditing(null);
        }}
        onSaved={() => {
          setEditing(null);
          toast.show("Occurrence saved", "success");
          reload();
        }}
      />

      <BatchEditSheet
        open={batchOpen}
        base={base}
        seriesName={series.name}
        events={selectedEvents}
        onClose={() => {
          setBatchOpen(false);
        }}
        onDone={() => {
          exitSelectMode();
          reload();
        }}
      />
    </>
  );
}

function EditSheet({
  base,
  event,
  seriesName,
  seriesAdhocFee,
  canEditAdminFields,
  onClose,
  onSaved,
}: {
  readonly base: string;
  readonly event: OccurrenceEvent | null;
  readonly seriesName: string;
  readonly seriesAdhocFee: number | undefined;
  readonly canEditAdminFields: boolean;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  return event ? (
    <EditForm
      key={event.id}
      base={base}
      event={event}
      seriesName={seriesName}
      seriesAdhocFee={seriesAdhocFee}
      canEditAdminFields={canEditAdminFields}
      onClose={onClose}
      onSaved={onSaved}
    />
  ) : null;
}

function EditForm({
  base,
  event,
  seriesName,
  seriesAdhocFee,
  canEditAdminFields,
  onClose,
  onSaved,
}: {
  readonly base: string;
  readonly event: OccurrenceEvent;
  readonly seriesName: string;
  readonly seriesAdhocFee: number | undefined;
  readonly canEditAdminFields: boolean;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const toast = useToast();
  const formRef = useRef<HTMLFormElement>(null);
  const initial = {
    title: event.title ?? seriesName,
    location: event.location ?? "",
    startTime: localTime(event.startsAt),
    adhocFee: String(event.adhocFee ?? seriesAdhocFee ?? 0),
    capacity: String(event.capacity),
    guests: String(event.maxGuestsPerMember),
  };
  const [form, setForm] = useState(initial);
  const [blocked, setBlocked] = useState<{
    changes: Record<string, unknown>;
    passCap: number;
    passesSold: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const isDirty = canEditAdminFields
    ? form.title !== initial.title ||
      form.location !== initial.location ||
      form.startTime !== initial.startTime ||
      form.adhocFee !== initial.adhocFee ||
      form.capacity !== initial.capacity ||
      form.guests !== initial.guests
    : form.location !== initial.location || form.guests !== initial.guests;

  function changes():
    | { readonly ok: true; readonly body: Record<string, unknown> }
    | { readonly ok: false; readonly error: string } {
    const out: Record<string, unknown> = {};
    if (canEditAdminFields) {
      const trimmedTitle = form.title.trim();
      if (trimmedTitle.length < 1 || trimmedTitle.length > MAX_TITLE_LEN) {
        return { ok: false, error: "Title must be 1 to 120 characters." };
      }
      if (trimmedTitle !== initial.title.trim()) {
        out.title = trimmedTitle;
      }
      if (form.startTime !== initial.startTime) {
        out.startTime = form.startTime;
      }
      if (form.adhocFee !== initial.adhocFee) {
        const fee = toWhole(form.adhocFee);
        if (fee === null || fee > MAX_ADHOC_FEE) {
          return { ok: false, error: "Drop-in fee must be a whole number up to 100 000 kr." };
        }
        out.adhocFee = fee;
      }
      if (form.capacity !== initial.capacity) {
        const cap = toWhole(form.capacity);
        if (cap === null) {
          return { ok: false, error: "Capacity and guests must be whole numbers." };
        }
        out.capacity = cap;
      }
    }
    if (form.location !== initial.location) {
      const trimmedLocation = form.location.trim();
      if (trimmedLocation.length > MAX_LOCATION_LEN) {
        return { ok: false, error: "Location must be 200 characters or fewer." };
      }
      out.location = trimmedLocation || null;
    }
    if (form.guests !== initial.guests) {
      const guests = toWhole(form.guests);
      if (guests === null) {
        return { ok: false, error: "Capacity and guests must be whole numbers." };
      }
      out.maxGuestsPerMember = guests;
    }
    return { ok: true, body: out };
  }

  async function save(body: Record<string, unknown>) {
    setBusy(true);
    try {
      await apiFetch(`${base}/occurrences/${encodeURIComponent(event.id)}`, {
        method: "PATCH",
        body,
      });
      setBlocked(null);
      onSaved();
    } catch (error) {
      const err = codeOf(error);
      if (err?.error === "cap_below_passes_sold") {
        setBlocked({
          changes: body,
          passCap: Number(err.passCap),
          passesSold: Number(err.passesSold),
        });
      } else if (err?.error === "commitment_protected") {
        toast.show("Existing bookings protect this night’s fee and RSVP deadline.", "danger");
      } else if (err?.error === "event_closed") {
        toast.show("RSVPs for this night have closed, so it can't be edited here.", "danger");
      } else toast.show(errorMessage(error), "danger");
    } finally {
      setBusy(false);
    }
  }

  function runSubmit() {
    const result = changes();
    if (!result.ok) {
      toast.show(result.error, "danger");
      return;
    }
    if (formRef.current?.reportValidity() === false) return;
    if (Object.keys(result.body).length === 0) return;
    setBlocked(null);
    void save(result.body);
  }

  const set = (key: keyof typeof form) => (value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
  };

  return (
    <>
      <BottomSheet
        open
        title="Edit Occurrence"
        onClose={() => {
          if (!busy) onClose();
        }}
        footer={
          <div className="bcq-terms-sheet-footer">
            <Button
              type="button"
              variant="tonal"
              disabled={busy}
              onClick={() => {
                if (!busy) onClose();
              }}
            >
              Cancel
            </Button>
            <Button type="button" disabled={busy || !isDirty} onClick={runSubmit}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </div>
        }
      >
        <form
          ref={formRef}
          className="bcq-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && isDirty) runSubmit();
          }}
        >
          {canEditAdminFields ? (
            <>
              <TextField
                label="Title"
                value={form.title}
                onChange={set("title")}
                maxLength={MAX_TITLE_LEN}
                required
              />
              <TextField
                label="Location"
                value={form.location}
                onChange={set("location")}
                maxLength={MAX_LOCATION_LEN}
              />
              <div className="bcq-terms-grid-2">
                <TextField
                  label="Start Time"
                  type="time"
                  value={form.startTime}
                  onChange={set("startTime")}
                />
                <TextField
                  label="Drop-In Fee (kr)"
                  type="number"
                  value={form.adhocFee}
                  onChange={set("adhocFee")}
                />
              </div>
              <p className="bcq-terms-field__hint bcq-occ-grid-hint">
                Start time is in Stockholm time. The RSVP close time moves with it.
              </p>
              <div className="bcq-terms-grid-2">
                <TextField
                  label="Capacity"
                  type="number"
                  value={form.capacity}
                  onChange={set("capacity")}
                />
                <TextField
                  label="Guests Per Member"
                  type="number"
                  value={form.guests}
                  onChange={set("guests")}
                />
              </div>
            </>
          ) : (
            <>
              <TextField
                label="Location"
                value={form.location}
                onChange={set("location")}
                maxLength={MAX_LOCATION_LEN}
              />
              <TextField
                label="Guests Per Member"
                type="number"
                value={form.guests}
                onChange={set("guests")}
              />
            </>
          )}
        </form>
      </BottomSheet>

      <ConfirmDialog
        open={blocked !== null}
        title="Override Pass Cap?"
        description={
          blocked
            ? `That puts the pass cap at ${String(blocked.passCap)}, below the ${String(blocked.passesSold)} passes already sold.`
            : ""
        }
        confirmLabel={busy ? "Saving…" : "Save Anyway"}
        destructive
        onConfirm={() => {
          if (blocked && !busy) {
            void save({ ...blocked.changes, overrideCapBelowSold: true });
          }
        }}
        onCancel={() => {
          if (!busy) setBlocked(null);
        }}
      />
    </>
  );
}

function BatchEditSheet({
  open,
  base,
  seriesName,
  events,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly base: string;
  readonly seriesName: string;
  readonly events: readonly OccurrenceEvent[];
  readonly onClose: () => void;
  readonly onDone: () => void;
}) {
  return open && events.length > 0 ? (
    <BatchEditForm
      base={base}
      seriesName={seriesName}
      events={events}
      onClose={onClose}
      onDone={onDone}
    />
  ) : null;
}

function BatchEditForm({
  base,
  seriesName,
  events,
  onClose,
  onDone,
}: {
  readonly base: string;
  readonly seriesName: string;
  readonly events: readonly OccurrenceEvent[];
  readonly onClose: () => void;
  readonly onDone: () => void;
}) {
  const toast = useToast();
  const mountedRef = useRef(true);
  const [title, setTitle] = useState("");
  const [adhocFee, setAdhocFee] = useState("");
  const [location, setLocation] = useState("");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const saving = progress !== null;
  const count = events.length;
  const nightWord = count === 1 ? "Night" : "Nights";
  const hasInput = title.trim() !== "" || adhocFee.trim() !== "" || location.trim() !== "";

  async function runBatch() {
    const body: Record<string, unknown> = {};
    const trimmedTitle = title.trim();
    if (trimmedTitle !== "") {
      if (trimmedTitle.length > MAX_TITLE_LEN) {
        toast.show("Title must be 1 to 120 characters.", "danger");
        return;
      }
      body.title = trimmedTitle;
    }
    if (adhocFee.trim() !== "") {
      const fee = toWhole(adhocFee);
      if (fee === null || fee > MAX_ADHOC_FEE) {
        toast.show("Drop-in fee must be a whole number up to 100 000 kr.", "danger");
        return;
      }
      body.adhocFee = fee;
    }
    const trimmedLocation = location.trim();
    if (trimmedLocation !== "") {
      if (trimmedLocation.length > MAX_LOCATION_LEN) {
        toast.show("Location must be 200 characters or fewer.", "danger");
        return;
      }
      body.location = trimmedLocation;
    }
    if (Object.keys(body).length === 0) return;

    const total = events.length;
    setProgress({ done: 0, total });
    let succeeded = 0;
    let failed = 0;
    let protectedCount = 0;

    for (let i = 0; i < total; i += 1) {
      const target = events[i];
      if (!target) continue;
      try {
        await apiFetch(`${base}/occurrences/${encodeURIComponent(target.id)}`, {
          method: "PATCH",
          body,
        });
        succeeded += 1;
      } catch (error) {
        failed += 1;
        if (codeOf(error)?.error === "commitment_protected") protectedCount += 1;
      }
      if (!mountedRef.current) return;
      setProgress({ done: i + 1, total });
    }

    if (!mountedRef.current) return;
    setProgress(null);
    if (failed === 0) {
      toast.show(
        succeeded === 1 ? "Updated 1 night" : `Updated ${String(succeeded)} nights`,
        "success",
      );
    } else {
      toast.show(
        `Updated ${String(succeeded)} of ${String(total)} nights; ${String(failed)} couldn't be updated${protectedCount > 0 ? `. Existing bookings protect ${String(protectedCount)} of those nights.` : ""}`,
        "danger",
      );
    }
    onDone();
  }

  return (
    <BottomSheet
      open
      title={`Edit ${String(count)} ${nightWord}`}
      onClose={() => {
        if (!saving) onClose();
      }}
      footer={
        <div className="bcq-terms-sheet-footer">
          <Button
            type="button"
            variant="tonal"
            disabled={saving}
            onClick={() => {
              if (!saving) onClose();
            }}
          >
            Cancel
          </Button>
          <Button type="button" disabled={saving || !hasInput} onClick={() => void runBatch()}>
            {progress
              ? `Updating ${String(progress.done)}/${String(progress.total)}…`
              : `Update ${String(count)} ${nightWord}`}
          </Button>
        </div>
      }
    >
      <form
        className="bcq-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!saving && hasInput) void runBatch();
        }}
      >
        <p className="bcq-occ-batch-note">
          Leave a field blank to keep each night&apos;s current value.
        </p>
        <TextField
          label="Title"
          value={title}
          onChange={setTitle}
          maxLength={MAX_TITLE_LEN}
          placeholder={`Keep current (e.g. ${seriesName})`}
          disabled={saving}
        />
        <div className="bcq-terms-grid-2">
          <TextField
            label="Drop-In Fee (kr)"
            type="number"
            value={adhocFee}
            onChange={setAdhocFee}
            placeholder="Keep current"
            disabled={saving}
          />
          <TextField
            label="Location"
            value={location}
            onChange={setLocation}
            maxLength={MAX_LOCATION_LEN}
            placeholder="Keep current"
            disabled={saving}
          />
        </div>
      </form>
    </BottomSheet>
  );
}
