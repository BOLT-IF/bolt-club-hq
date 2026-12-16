import { CsvError, normalizeHeader, parseCsv, type CsvRow } from "./csv";

export type BulkMode = "import" | "charges";

export interface ColumnSpec {
  key: string;
  label: string;
  required: boolean;
  help: string;
  example: string;
  aliases?: string[];
}

export const MAX_ROWS = 500;

// Limits mirror src/worker/importer/validate.ts and src/worker/ledger/admin-routes.ts.
const DISPLAY_NAME_MAX = 80;
const ROSTER_NAME_MAX = 40;
const EMAIL_MAX = 254;
const NOTE_MAX = 500;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PAYMENT_REF_RE = /^[A-Z0-9][A-Z0-9-]{2,39}$/;
const AMOUNT_RE = /^\d{1,9}$/;

export const IMPORT_COLUMNS: readonly ColumnSpec[] = [
  {
    key: "displayName",
    label: "Display Name",
    required: true,
    help: "Full name, 1–80 characters",
    example: "Anna Berg",
  },
  {
    key: "email",
    label: "Email",
    required: true,
    help: "The address they will sign in with. Must be unique in the file.",
    example: "anna@example.se",
  },
  {
    key: "rosterName",
    label: "Roster Name",
    required: false,
    help: "Short name on court rosters, up to 40 characters. Blank = first word of the name.",
    example: "Anna",
  },
  {
    key: "paymentRef",
    label: "Payment Reference",
    required: false,
    help: "Bank transfer reference: 3–40 of A–Z, 0–9, -. Blank = generated.",
    example: "BC-ANNA",
  },
];

export const CHARGE_COLUMNS: readonly ColumnSpec[] = [
  {
    key: "email",
    label: "Email",
    required: true,
    help: "Email of an existing member (case doesn't matter)",
    example: "anna@example.se",
  },
  {
    key: "amountSek",
    label: "Amount (kr)",
    required: true,
    help: 'Whole kronor above 0. No decimals, spaces or "kr".',
    example: "450",
    aliases: ["amount", "amountKr", "kr"],
  },
  {
    key: "note",
    label: "Note",
    required: true,
    help: "Why — the member sees this on their ledger. Up to 500 characters.",
    example: "Fall 2026 court fees",
  },
];

const columnsFor = (mode: BulkMode): readonly ColumnSpec[] =>
  mode === "import" ? IMPORT_COLUMNS : CHARGE_COLUMNS;

const TEMPLATE_ROWS: Record<BulkMode, readonly string[]> = {
  import: ["Anna Berg,anna@example.se,Anna,BC-ANNA", "Erik Lindqvist,erik@example.se,,"],
  charges: ["anna@example.se,450,Fall 2026 court fees", "erik@example.se,450,Fall 2026 court fees"],
};

/** Header plus two example rows, comma separated, ready to download. */
export function templateCsv(mode: BulkMode): string {
  const header = columnsFor(mode)
    .map((c) => c.key)
    .join(",");
  return `${[header, ...TEMPLATE_ROWS[mode]].join("\n")}\n`;
}

export interface AdminMember {
  id: string;
  email: string | null;
  displayName: string;
  status: "pending" | "active" | "inactive" | "erased";
}

export type RowStatus = "ready" | "existing" | "warning" | "error";

export interface PlanRow {
  line: number;
  status: RowStatus;
  messages: string[];
  displayName: string;
  email: string;
  rosterName?: string | null;
  paymentRef?: string | null;
  amountSek?: number;
  note?: string;
  memberId?: string;
  memberStatus?: AdminMember["status"];
}

export interface Plan {
  mode: BulkMode;
  fileErrors: string[];
  rows: PlanRow[];
  counts: { total: number; ready: number; existing: number; warning: number; error: number };
  totalSek: number;
  canConfirm: boolean;
}

function buildResult(mode: BulkMode, fileErrors: string[], rows: PlanRow[]): Plan {
  const count = (s: RowStatus) => rows.filter((r) => r.status === s).length;
  const counts = {
    total: rows.length,
    ready: count("ready"),
    existing: count("existing"),
    warning: count("warning"),
    error: count("error"),
  };
  const totalSek =
    mode === "charges"
      ? rows
          .filter((r) => r.status === "ready" || r.status === "warning")
          .reduce((sum, r) => sum + (r.amountSek ?? 0), 0)
      : 0;
  return {
    mode,
    fileErrors,
    rows,
    counts,
    totalSek,
    canConfirm: fileErrors.length === 0 && counts.error === 0 && counts.ready + counts.warning > 0,
  };
}

const fileFailure = (mode: BulkMode, ...errors: string[]): Plan => buildResult(mode, errors, []);

const list = (items: readonly string[]): string => items.join(", ");

/** Maps each CSV header to a canonical column key, or reports what is wrong with the header row. */
function mapHeaders(
  mode: BulkMode,
  headers: readonly string[],
): { ok: true; byHeader: Map<string, string> } | { ok: false; errors: string[] } {
  const specs = columnsFor(mode);
  const lookup = new Map<string, string>();
  for (const spec of specs) {
    for (const name of [spec.key, ...(spec.aliases ?? [])])
      lookup.set(normalizeHeader(name), spec.key);
  }

  const byHeader = new Map<string, string>();
  const unknown: string[] = [];
  const seen = new Set<string>();
  const repeated: string[] = [];
  for (const header of headers) {
    const key = lookup.get(normalizeHeader(header));
    if (key === undefined) {
      unknown.push(header === "" ? "(blank)" : header);
      continue;
    }
    if (seen.has(key)) repeated.push(key);
    seen.add(key);
    byHeader.set(header, key);
  }
  const missing = specs.filter((s) => s.required && !seen.has(s.key)).map((s) => s.key);

  const errors: string[] = [];
  if (unknown.length > 0) {
    errors.push(`Unknown ${unknown.length === 1 ? "column" : "columns"}: ${list(unknown)}.`);
  }
  if (missing.length > 0) {
    errors.push(
      `Missing required ${missing.length === 1 ? "column" : "columns"}: ${list(missing)}.`,
    );
  }
  for (const key of new Set(repeated)) errors.push(`The column ${key} appears more than once.`);
  if (errors.length > 0) {
    const allowed = specs.map((s) => s.key);
    const required = specs.filter((s) => s.required).map((s) => s.key);
    errors.push(`Allowed columns: ${list(allowed)} (required: ${list(required)}).`);
    return { ok: false, errors };
  }
  return { ok: true, byHeader };
}

/** Re-keys a parsed row by canonical column key. Missing optional columns read as "". */
function canonicalValues(
  row: CsvRow,
  byHeader: ReadonlyMap<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [header, key] of byHeader) out[key] = row.values[header] ?? "";
  return out;
}

function finish(row: PlanRow, messages: string[], warning = false): PlanRow {
  const status: RowStatus = messages.length > 0 ? "error" : warning ? "warning" : "ready";
  return { ...row, status, messages };
}

function importRows(
  rows: readonly Record<string, string>[],
  lines: readonly number[],
  byEmail: ReadonlyMap<string, AdminMember>,
): PlanRow[] {
  const seenEmails = new Map<string, number>();
  const seenRefs = new Map<string, number>();
  return rows.map((v, i) => {
    const line = lines[i] ?? 0;
    const messages: string[] = [];
    const displayName = v.displayName ?? "";
    const email = (v.email ?? "").toLowerCase();
    const roster = v.rosterName ?? "";
    const paymentRef = (v.paymentRef ?? "").toUpperCase();

    if (displayName === "") messages.push("Name is missing.");
    else if (displayName.length > DISPLAY_NAME_MAX) {
      messages.push(`Name is over ${String(DISPLAY_NAME_MAX)} characters.`);
    }

    let member: AdminMember | undefined;
    if (email === "") messages.push("Email is missing.");
    else if (email.length > EMAIL_MAX || !EMAIL_RE.test(email)) {
      messages.push("Email isn't a valid address.");
    } else {
      const earlier = seenEmails.get(email);
      if (earlier !== undefined) {
        messages.push(`Email already appears on line ${String(earlier)}.`);
      } else seenEmails.set(email, line);
      member = byEmail.get(email);
      if (member?.status === "erased") messages.push("This email belongs to an erased member.");
    }

    if (roster.length > ROSTER_NAME_MAX) {
      messages.push(`Roster name is over ${String(ROSTER_NAME_MAX)} characters.`);
    }

    if (paymentRef !== "") {
      if (!PAYMENT_REF_RE.test(paymentRef)) {
        messages.push(
          "Payment reference must be 3–40 characters: A–Z, 0–9 and -, starting with a letter or number.",
        );
      } else {
        const earlier = seenRefs.get(paymentRef);
        if (earlier !== undefined) {
          messages.push(`Payment reference already appears on line ${String(earlier)}.`);
        } else seenRefs.set(paymentRef, line);
      }
    }

    const base: PlanRow = {
      line,
      status: "ready",
      messages: [],
      displayName,
      email,
      rosterName: roster === "" ? null : roster,
      paymentRef: paymentRef === "" ? null : paymentRef,
    };
    if (messages.length === 0 && member) {
      return { ...base, status: "existing", messages: ["Already a member. Left unchanged."] };
    }
    return finish(base, messages);
  });
}

function chargeRows(
  rows: readonly Record<string, string>[],
  lines: readonly number[],
  byEmail: ReadonlyMap<string, AdminMember>,
  meId: string,
): PlanRow[] {
  const seen = new Map<string, number>();
  return rows.map((v, i) => {
    const line = lines[i] ?? 0;
    const messages: string[] = [];
    const email = (v.email ?? "").toLowerCase();
    const amountText = v.amountSek ?? "";
    const note = v.note ?? "";
    const amountSek = AMOUNT_RE.test(amountText) ? Number(amountText) : 0;

    let member: AdminMember | undefined;
    if (email === "") messages.push("Email is missing.");
    else {
      member = byEmail.get(email);
      if (!member) messages.push("No member has this email.");
      else if (member.status === "erased") {
        messages.push("This member has been erased and can't be charged.");
      } else if (member.id === meId) messages.push("Another admin must charge you.");
    }

    if (amountSek <= 0) {
      messages.push('Amount must be whole kronor above 0, with no decimals, spaces or "kr".');
    }

    if (note === "") messages.push("Note is missing.");
    else if (note.length > NOTE_MAX) messages.push(`Note is over ${String(NOTE_MAX)} characters.`);

    if (email !== "" && amountSek > 0) {
      const id = `${email}|${String(amountSek)}|${note}`;
      const earlier = seen.get(id);
      if (earlier !== undefined) {
        messages.push(`Duplicate of line ${String(earlier)} (same email, amount and note).`);
      } else seen.set(id, line);
    }

    let warning = false;
    if (messages.length === 0 && member) {
      if (member.status === "inactive") {
        messages.push("This member is inactive. The charge is still allowed.");
        warning = true;
      } else if (member.status === "pending") {
        messages.push(
          "This member is pending and hasn't signed in yet. The charge is still allowed.",
        );
        warning = true;
      }
    }

    const base: PlanRow = {
      line,
      status: "ready",
      messages: [],
      displayName: member?.displayName ?? "",
      email,
      note,
      ...(amountSek > 0 ? { amountSek } : {}),
      ...(member ? { memberId: member.id, memberStatus: member.status } : {}),
    };
    if (warning) return { ...base, status: "warning", messages };
    return finish(base, messages);
  });
}

/**
 * Turns CSV text into a reviewable plan. Nothing here writes anything; the server re-validates
 * on submit. Row problems become `error` rows; file-level problems go to `fileErrors` with no rows.
 */
export function buildPlan(
  mode: BulkMode,
  csvText: string,
  members: readonly AdminMember[],
  meId: string,
): Plan {
  let parsed: ReturnType<typeof parseCsv>;
  try {
    parsed = parseCsv(csvText);
  } catch (error) {
    if (error instanceof CsvError) return fileFailure(mode, error.message);
    throw error;
  }

  const mapped = mapHeaders(mode, parsed.headers);
  if (!mapped.ok) return fileFailure(mode, ...mapped.errors);
  if (parsed.rows.length === 0) return fileFailure(mode, "The file has no rows below the header.");
  if (parsed.rows.length > MAX_ROWS) {
    return fileFailure(
      mode,
      `The file has ${String(parsed.rows.length)} rows. The limit is ${String(MAX_ROWS)}, so split it into smaller files.`,
    );
  }

  const byEmail = new Map<string, AdminMember>();
  for (const m of members) {
    if (m.email !== null && m.email !== "") byEmail.set(m.email.toLowerCase(), m);
  }
  const values = parsed.rows.map((r) => canonicalValues(r, mapped.byHeader));
  const lines = parsed.rows.map((r) => r.line);
  const rows =
    mode === "import"
      ? importRows(values, lines, byEmail)
      : chargeRows(values, lines, byEmail, meId);
  return buildResult(mode, [], rows);
}
