import { useRef, useState, type KeyboardEvent } from "react";

import { BottomSheet, Button } from "../../../components/ui";
import { cx } from "../../../lib/cx";
import {
  FORMATS,
  FORMAT_LABEL,
  SelectField,
  TextField,
  WEEKDAYS,
  toWhole,
  type SeriesAccessMode,
  type SeriesRow,
} from "./shared";

export type SeriesValues = Pick<
  SeriesRow,
  | "name"
  | "format"
  | "weekday"
  | "startTime"
  | "durationMin"
  | "location"
  | "capacity"
  | "passPrice"
  | "adhocFee"
  | "maxGuestsDefault"
  | "rsvpCloseOffsetMin"
  | "autoPromoteCutoffMin"
>;

interface FormState {
  name: string;
  format: string;
  weekday: string;
  startTime: string;
  durationMin: string;
  location: string;
  capacity: string;
  passPrice: string;
  discountedPassPrice: string;
  adhocFee: string;
  maxGuestsDefault: string;
  rsvpCloseOffsetMin: string;
  autoPromoteCutoffMin: string;
  accessMode: SeriesAccessMode;
}

const EMPTY: FormState = {
  name: "",
  format: "Open",
  weekday: "1",
  startTime: "",
  durationMin: "",
  location: "",
  capacity: "",
  passPrice: "",
  discountedPassPrice: "",
  adhocFee: "",
  maxGuestsDefault: "1",
  rsvpCloseOffsetMin: "1440",
  autoPromoteCutoffMin: "",
  accessMode: "open",
};

function fromSeries(s: SeriesRow): FormState {
  return {
    name: s.name,
    format: s.format,
    weekday: String(s.weekday),
    startTime: s.startTime,
    durationMin: String(s.durationMin),
    location: s.location ?? "",
    capacity: String(s.capacity),
    passPrice: String(s.passPrice),
    discountedPassPrice: s.discountedPassPrice === null ? "" : String(s.discountedPassPrice),
    adhocFee: String(s.adhocFee),
    maxGuestsDefault: String(s.maxGuestsDefault),
    rsvpCloseOffsetMin: String(s.rsvpCloseOffsetMin),
    autoPromoteCutoffMin: s.autoPromoteCutoffMin === null ? "" : String(s.autoPromoteCutoffMin),
    accessMode: s.accessMode ?? "open",
  };
}

/** The fields whose value differs from `base`, as an API body (whole kronor, whole minutes). */
function diff(form: FormState, base: FormState): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  const numeric = [
    "weekday",
    "durationMin",
    "capacity",
    "passPrice",
    "adhocFee",
    "maxGuestsDefault",
    "rsvpCloseOffsetMin",
  ] as const;
  for (const key of ["name", "format", "startTime", "accessMode"] as const) {
    if (form[key] !== base[key]) out[key] = form[key].trim();
  }
  if (form.location !== base.location) out.location = form.location.trim() || null;
  for (const key of numeric) {
    if (form[key] === base[key]) continue;
    const n = toWhole(form[key]);
    if (n === null) return null;
    out[key] = n;
  }
  for (const key of ["discountedPassPrice", "autoPromoteCutoffMin"] as const) {
    if (form[key] === base[key]) continue;
    const trimmed = form[key].trim();
    if (trimmed === "") {
      out[key] = null;
    } else {
      const n = toWhole(trimmed);
      if (n === null) return null;
      out[key] = n;
    }
  }
  return out;
}

export function SeriesFormSheet({
  open,
  title,
  initial,
  submitLabel,
  canEditAdminFields = true,
  eligibleCandidates,
  onClose,
  onSubmit,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly initial?: SeriesRow;
  readonly submitLabel: string;
  readonly canEditAdminFields?: boolean;
  readonly eligibleCandidates?: ReadonlyArray<{
    readonly id: string;
    readonly displayName: string;
  }>;
  /** Receives only the changed fields (all of them when creating). Throw to keep the sheet open. */
  readonly onSubmit: (changes: Record<string, unknown>) => Promise<void>;
  readonly onClose: () => void;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const openModeRef = useRef<HTMLButtonElement>(null);
  const restrictedModeRef = useRef<HTMLButtonElement>(null);
  const base = initial ? fromSeries(initial) : EMPTY;
  const [form, setForm] = useState<FormState>(base);
  const [guestsTouched, setGuestsTouched] = useState(false);
  const [pickedEligible, setPickedEligible] = useState<ReadonlySet<string>>(() => new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const set = (key: keyof FormState) => (value: string) => {
    if (key === "maxGuestsDefault") setGuestsTouched(true);
    setForm((f) => ({ ...f, [key]: value }));
  };

  const setAccessMode = (nextMode: SeriesAccessMode) => {
    setForm((f) => ({
      ...f,
      accessMode: nextMode,
      ...(!initial && !guestsTouched
        ? { maxGuestsDefault: nextMode === "restricted" ? "0" : "1" }
        : {}),
    }));
  };

  const onAccessModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "ArrowUp" &&
      event.key !== "ArrowDown"
    ) {
      return;
    }
    event.preventDefault();
    const nextMode: SeriesAccessMode = form.accessMode === "open" ? "restricted" : "open";
    setAccessMode(nextMode);
    (nextMode === "open" ? openModeRef : restrictedModeRef).current?.focus();
  };

  const guestLimits = initial?.upcomingGuestLimits;
  const showGuestLimitDisclosure =
    Boolean(initial) &&
    initial?.accessMode !== "restricted" &&
    form.accessMode === "restricted" &&
    (guestLimits?.eventsWithGuests ?? 0) > 0;

  async function runSubmit() {
    if (formRef.current?.reportValidity() === false) return;
    const changes = diff(form, base);
    if (changes === null) {
      setProblem("Prices, capacity, and times must be whole numbers.");
      return;
    }
    const effectivePassPrice = toWhole(form.passPrice);
    const effectiveDiscount =
      form.discountedPassPrice.trim() === "" ? null : toWhole(form.discountedPassPrice);
    if (
      effectivePassPrice !== null &&
      effectiveDiscount !== null &&
      effectiveDiscount > effectivePassPrice
    ) {
      setProblem("Discounted pass price cannot exceed the regular pass price.");
      return;
    }
    if (initial && Object.keys(changes).length === 0) {
      setProblem("Nothing to save yet.");
      return;
    }
    setProblem(null);
    setBusy(true);
    try {
      const payload =
        !initial && pickedEligible.size > 0
          ? { ...changes, discountEligibleIds: [...pickedEligible] }
          : changes;
      await onSubmit(payload);
      if (!initial) {
        setForm(EMPTY);
        setGuestsTouched(false);
        setPickedEligible(new Set());
      }
      onClose();
    } catch {
      // Errors are toasted by the caller; keep the sheet open.
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet
      open={open}
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <div className="bcq-terms-sheet-footer">
          <Button type="button" disabled={busy} onClick={() => void runSubmit()}>
            {submitLabel}
          </Button>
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
        </div>
      }
    >
      <form
        ref={formRef}
        className="bcq-form"
        onSubmit={(e) => {
          e.preventDefault();
          void runSubmit();
        }}
        noValidate={false}
      >
        {canEditAdminFields ? (
          <div className="bcq-terms-field">
            <span id="series-access-mode-label" className="bcq-terms-field__label">
              Access Mode
            </span>
            <div
              className="bcq-terms-segmented"
              role="radiogroup"
              aria-labelledby="series-access-mode-label"
            >
              <button
                ref={openModeRef}
                type="button"
                role="radio"
                aria-checked={form.accessMode === "open"}
                tabIndex={form.accessMode === "open" ? 0 : -1}
                className="bcq-terms-segmented__btn"
                onClick={() => {
                  setAccessMode("open");
                }}
                onKeyDown={onAccessModeKeyDown}
              >
                Open
              </button>
              <button
                ref={restrictedModeRef}
                type="button"
                role="radio"
                aria-checked={form.accessMode === "restricted"}
                tabIndex={form.accessMode === "restricted" ? 0 : -1}
                className="bcq-terms-segmented__btn"
                onClick={() => {
                  setAccessMode("restricted");
                }}
                onKeyDown={onAccessModeKeyDown}
              >
                Invite-Only
              </button>
            </div>
            <span className="bcq-terms-field__hint">
              {form.accessMode === "restricted"
                ? "Only invited players, active pass holders, and assigned captains can see dates or buy a pass."
                : "Any active club member can view dates, RSVP, and buy a pass."}
            </span>
            {showGuestLimitDisclosure && guestLimits ? (
              <p role="status" className="bcq-terms-info-banner">
                {guestLimits.eventsWithGuests} upcoming{" "}
                {guestLimits.eventsWithGuests === 1 ? "session" : "sessions"} currently{" "}
                {guestLimits.eventsWithGuests === 1 ? "allows" : "allow"} up to{" "}
                {guestLimits.maxGuestLimit} {guestLimits.maxGuestLimit === 1 ? "guest" : "guests"}{" "}
                per member. Existing sessions keep their current guest limits and booked guests.
              </p>
            ) : null}
          </div>
        ) : null}
        {canEditAdminFields ? (
          <>
            <TextField
              label="Name"
              placeholder="e.g. Sunday Social MD"
              value={form.name}
              onChange={set("name")}
              required
            />
            <div className="bcq-terms-grid-2">
              <SelectField
                label="Format"
                value={form.format}
                onChange={set("format")}
                options={FORMATS.map((f) => ({ value: f, label: FORMAT_LABEL[f] ?? f }))}
              />
              <SelectField
                label="Weekday"
                value={form.weekday}
                onChange={set("weekday")}
                options={WEEKDAYS.map((label, i) => ({ value: String(i + 1), label }))}
              />
            </div>
            <div className="bcq-terms-grid-2">
              <TextField
                label="Start Time"
                type="time"
                value={form.startTime}
                onChange={set("startTime")}
                required
              />
              <TextField
                label="Duration (Minutes)"
                type="number"
                placeholder="90"
                value={form.durationMin}
                onChange={set("durationMin")}
                required
              />
            </div>
          </>
        ) : null}
        <TextField
          label="Location"
          placeholder="e.g. Sollentuna Rackethall"
          value={form.location}
          onChange={set("location")}
        />
        {canEditAdminFields ? (
          <>
            <div className="bcq-terms-grid-2">
              <TextField
                label="Capacity"
                type="number"
                placeholder="20"
                value={form.capacity}
                onChange={set("capacity")}
                required
              />
              <TextField
                label="Pass Price (kr)"
                type="number"
                placeholder="1350"
                value={form.passPrice}
                onChange={set("passPrice")}
                required
              />
            </div>
            <div className="bcq-terms-grid-2">
              <TextField
                label="Discounted Price (kr, Optional)"
                type="number"
                placeholder="Optional"
                value={form.discountedPassPrice}
                onChange={set("discountedPassPrice")}
              />
              <TextField
                label="Drop-In Fee (kr)"
                type="number"
                placeholder="85"
                value={form.adhocFee}
                onChange={set("adhocFee")}
                required
              />
            </div>
          </>
        ) : null}
        <div className="bcq-terms-grid-2">
          <TextField
            label="Guests Per Member"
            type="number"
            placeholder="1"
            value={form.maxGuestsDefault}
            onChange={set("maxGuestsDefault")}
          />
          <TextField
            label="RSVP Closes (Minutes Before Start)"
            type="number"
            placeholder="1440"
            value={form.rsvpCloseOffsetMin}
            onChange={set("rsvpCloseOffsetMin")}
          />
        </div>
        <TextField
          label="Auto-Promote Cutoff (Minutes Before Start)"
          type="number"
          placeholder="Club default"
          value={form.autoPromoteCutoffMin}
          onChange={set("autoPromoteCutoffMin")}
        />

        {!initial && eligibleCandidates && eligibleCandidates.length > 0 ? (
          <div className="bcq-terms-field">
            <span id="add-series-eligible-label" className="bcq-terms-field__label">
              Eligible for Discounted Rate (Optional)
            </span>
            <div
              className="bcq-eligible-chips"
              role="group"
              aria-labelledby="add-series-eligible-label"
            >
              {eligibleCandidates.map((m) => {
                const selected = pickedEligible.has(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={selected}
                    className={cx("bcq-eligible-chip", selected && "is-selected")}
                    onClick={() => {
                      setPickedEligible((current) => {
                        const next = new Set(current);
                        if (next.has(m.id)) next.delete(m.id);
                        else next.add(m.id);
                        return next;
                      });
                    }}
                  >
                    {m.displayName}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {problem ? (
          <p role="status" className="bcq-terms-field__hint">
            {problem}
          </p>
        ) : null}
      </form>
    </BottomSheet>
  );
}
