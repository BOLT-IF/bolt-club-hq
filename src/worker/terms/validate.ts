import { SERIES_ACCESS_MODES, type SeriesAccessMode } from "../../../db/schema";
import { inferClubYear, isClubYear, resolveTermMembershipPeriod } from "../../domain/club-fee";
import { TERM_STATUSES, type TermStatus } from "./rules";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

type Fields = Record<string, unknown>;
type Field<T> = (value: unknown) => T | undefined;

function asObject(input: unknown): Fields | null {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Fields)
    : null;
}

const text: Field<string> = (v) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= 200 ? v.trim() : undefined;

const nullableText: Field<string | null> = (v) => (v === null ? null : text(v));

const wholeNumber =
  (min: number, max = 10_000_000): Field<number> =>
  (v) =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;

const nullableWholeNumber =
  (min: number, max = 10_000_000): Field<number | null> =>
  (v) =>
    v === null ? null : wholeNumber(min, max)(v);

const memberIdArray: Field<string[]> = (v) =>
  Array.isArray(v) &&
  v.length <= 500 &&
  v.every((id) => typeof id === "string" && id.trim().length > 0)
    ? [...new Set((v as string[]).map((id) => id.trim()))]
    : undefined;

/** A real calendar date, YYYY-MM-DD. */
const isoDate: Field<string> = (v) => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? undefined : v;
};

const clockTime: Field<string> = (v) =>
  typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : undefined;

const FORMATS = [
  "Men's Doubles",
  "Mixed Doubles",
  "Women's Doubles",
  "Singles",
  "Training",
  "Open",
] as const;
export type SeriesFormat = (typeof FORMATS)[number];
const format: Field<SeriesFormat> = (v) => FORMATS.find((f) => f === v);

const termStatus: Field<TermStatus> = (v) => TERM_STATUSES.find((s) => s === v);
const accessModeField: Field<SeriesAccessMode> = (v) => SERIES_ACCESS_MODES.find((m) => m === v);

/** Reads `specs` from `input`. Unknown keys are errors; `required` keys must be present. */
function read(
  input: unknown,
  specs: Record<string, Field<unknown>>,
  required: readonly string[],
  defaults: Fields = {},
): Parsed<Fields> {
  const obj = asObject(input);
  if (!obj) return fail("expected a JSON object");
  const out: Fields = { ...defaults };
  for (const key of Object.keys(obj)) {
    const spec = specs[key];
    if (!spec) return fail(`unknown field: ${key}`);
    const value = spec(obj[key]);
    if (value === undefined) return fail(`invalid ${key}`);
    out[key] = value;
  }
  for (const key of required) if (!(key in out)) return fail(`missing ${key}`);
  return { ok: true, value: out };
}

export const START_RANGE_ERROR = "Choose a start date from 2000-07-01 through 2101-06-30.";

function validateDates(v: Fields): string | null {
  const { startsOn, endsOn } = v as { startsOn?: string; endsOn?: string };
  if (startsOn && !isClubYear(inferClubYear(startsOn))) return START_RANGE_ERROR;
  return startsOn !== undefined && endsOn !== undefined && startsOn >= endsOn
    ? "startsOn must be before endsOn"
    : null;
}

const TERM_FIELDS = { name: text, startsOn: isoDate, endsOn: isoDate };

// Cached versions of the PWA post both derived values until the user reloads.
function readNewTerm(input: unknown, required: readonly string[]): Parsed<Fields> {
  const obj = asObject(input);
  if (!obj || !("season" in obj || "clubYear" in obj)) return read(input, TERM_FIELDS, required);
  const { season, clubYear, ...fields } = obj;
  const result = read(fields, TERM_FIELDS, required);
  if (!result.ok) return result;
  const period = resolveTermMembershipPeriod({ startsOn: result.value.startsOn as string });
  return season === period.season && clubYear === period.clubYear
    ? result
    : fail("The fee period must match the start date. Reload the app and try again.");
}

export interface TermCreate {
  name: string;
  startsOn: string;
  endsOn: string;
}

export function parseTermCreate(input: unknown): Parsed<TermCreate> {
  const r = readNewTerm(input, ["name", "startsOn", "endsOn"]);
  if (!r.ok) return r;
  const order = validateDates(r.value);
  return order ? fail(order) : { ok: true, value: r.value as unknown as TermCreate };
}

export interface TermPatch {
  name?: string;
  startsOn?: string;
  endsOn?: string;
  status?: TermStatus;
}

export function parseTermPatch(input: unknown): Parsed<TermPatch> {
  const r = read(input, { ...TERM_FIELDS, status: termStatus }, []);
  if (!r.ok) return r;
  if (Object.keys(r.value).length === 0) return fail("nothing to change");
  const order = validateDates(r.value);
  return order ? fail(order) : { ok: true, value: r.value };
}

export interface CloneInput {
  name?: string;
  startsOn: string;
  endsOn: string;
}

export function parseClone(input: unknown): Parsed<CloneInput> {
  const r = readNewTerm(input, ["startsOn", "endsOn"]);
  if (!r.ok) return r;
  const order = validateDates(r.value);
  return order ? fail(order) : { ok: true, value: r.value as unknown as CloneInput };
}

const SERIES_SPECS = {
  name: text,
  format,
  level: nullableText,
  weekday: wholeNumber(1, 7),
  startTime: clockTime,
  durationMin: wholeNumber(1, 24 * 60),
  location: nullableText,
  capacity: wholeNumber(1, 1000),
  passPrice: wholeNumber(0),
  discountedPassPrice: nullableWholeNumber(0),
  adhocFee: wholeNumber(0),
  maxGuestsDefault: wholeNumber(0, 20),
  rsvpCloseOffsetMin: wholeNumber(0, 60 * 24 * 30),
  autoPromoteCutoffMin: nullableWholeNumber(0, 10080),
  accessMode: accessModeField,
} satisfies Record<string, Field<unknown>>;

export interface SeriesCreate {
  termId: string;
  name: string;
  format: SeriesFormat;
  level?: string | null;
  weekday: number;
  startTime: string;
  durationMin: number;
  location?: string | null;
  capacity: number;
  passPrice: number;
  discountedPassPrice?: number | null;
  adhocFee: number;
  maxGuestsDefault: number;
  rsvpCloseOffsetMin: number;
  autoPromoteCutoffMin?: number | null;
  accessMode: SeriesAccessMode;
  discountEligibleIds?: string[];
}

export function parseSeriesCreate(input: unknown): Parsed<SeriesCreate> {
  const r = read(
    input,
    { termId: text, ...SERIES_SPECS, discountEligibleIds: memberIdArray },
    [
      "termId",
      "name",
      "format",
      "weekday",
      "startTime",
      "durationMin",
      "capacity",
      "passPrice",
      "adhocFee",
    ],
    // PLAN §2: open series default to 1 guest per member, restricted series to 0. RSVP closes 24h before start.
    { accessMode: "open", rsvpCloseOffsetMin: 1440 },
  );
  if (!r.ok) return r;
  if (r.value.maxGuestsDefault === undefined) {
    r.value.maxGuestsDefault = r.value.accessMode === "restricted" ? 0 : 1;
  }
  return { ok: true, value: r.value as unknown as SeriesCreate };
}

export type SeriesPatchField = keyof typeof SERIES_SPECS;

export interface SeriesPatch {
  name?: string;
  format?: SeriesFormat;
  level?: string | null;
  weekday?: number;
  startTime?: string;
  durationMin?: number;
  location?: string | null;
  capacity?: number;
  passPrice?: number;
  discountedPassPrice?: number | null;
  adhocFee?: number;
  maxGuestsDefault?: number;
  rsvpCloseOffsetMin?: number;
  autoPromoteCutoffMin?: number | null;
  accessMode?: SeriesAccessMode;
  /** Admin only: allow a capacity that puts the pass cap below passes sold (PLAN §6.6). */
  overrideCapBelowSold?: boolean;
}

const bool: Field<boolean> = (v) => (typeof v === "boolean" ? v : undefined);

export function parseSeriesPatch(input: unknown): Parsed<SeriesPatch> {
  const r = read(input, { ...SERIES_SPECS, overrideCapBelowSold: bool }, []);
  if (!r.ok) return r;
  return Object.keys(r.value).length === 0
    ? fail("nothing to change")
    : { ok: true, value: r.value };
}

/** A captain runs the series day to day; money, capacity and identity stay with admins. */
export const CAPTAIN_EDITABLE_FIELDS: readonly SeriesPatchField[] = [
  "location",
  "maxGuestsDefault",
  "rsvpCloseOffsetMin",
  "autoPromoteCutoffMin",
];

export function parseMemberIds(input: unknown, max = 500): Parsed<string[]> {
  const obj = asObject(input);
  const ids = obj?.memberIds;
  if (!Array.isArray(ids) || ids.length > max || !ids.every((id) => typeof id === "string" && id)) {
    return fail("memberIds must be a list of member ids");
  }
  return { ok: true, value: [...new Set(ids as string[])] };
}

export const parseCaptainIds = (input: unknown) => parseMemberIds(input, 50);

export interface InvitationPatch {
  add: string[];
  remove: string[];
}

export function parseInvitationPatch(input: unknown): Parsed<InvitationPatch> {
  const r = read(input, { add: memberIdArray, remove: memberIdArray }, []);
  if (!r.ok) return r;
  const add = (r.value.add as string[] | undefined) ?? [];
  const remove = (r.value.remove as string[] | undefined) ?? [];
  if (add.length === 0 && remove.length === 0) {
    return fail("add or remove must be non-empty");
  }
  const addSet = new Set(add);
  if (remove.some((id) => addSet.has(id))) {
    return fail("add and remove cannot overlap");
  }
  return { ok: true, value: { add, remove } };
}
