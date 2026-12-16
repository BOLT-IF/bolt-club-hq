/** A problem with the file as a whole (not one row). The message is shown to the admin as is. */
export class CsvError extends Error {}

export interface CsvRow {
  /** 1-based line in the file where the row starts, for error messages. */
  readonly line: number;
  readonly values: Readonly<Record<string, string>>;
}

/** "Display Name" -> "displayname". Used to match headers to canonical column keys. */
export function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[\s_-]+/g, "");
}

/**
 * RFC 4180 CSV with a header row. Accepts `;` too (Swedish Excel), a BOM, CRLF and blank lines.
 * Cells are trimmed; short rows are padded with "". Headers are returned as written.
 */
export function parseCsv(text: string): { headers: string[]; rows: CsvRow[] } {
  const src = text.replace(/^\uFEFF/, "");
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const delim = firstLine.includes(";") && !firstLine.includes(",") ? ";" : ",";

  const raw: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  const endRow = () => {
    cells.push(cell);
    raw.push({ line: rowLine, cells });
    cells = [];
    cell = "";
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src.charAt(i);
    if (quoted) {
      if (ch === '"' && src.charAt(i + 1) === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        if (ch === "\n") line++;
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delim) {
      cells.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src.charAt(i + 1) === "\n") i++;
      line++;
      endRow();
      rowLine = line;
    } else {
      cell += ch;
    }
  }
  if (quoted) {
    throw new CsvError(`Line ${String(rowLine)}: a quote was opened but never closed.`);
  }
  if (cell !== "" || cells.length > 0) endRow();

  const nonBlank = raw.filter((r) => r.cells.some((c) => c.trim() !== ""));
  const header = nonBlank.at(0);
  if (!header) throw new CsvError("The file is empty.");
  const headers = header.cells.map((h) => h.trim());
  const rows = nonBlank.slice(1).map(({ line: at, cells: cs }) => {
    if (cs.length > headers.length) {
      throw new CsvError(`Line ${String(at)} has more cells than the header has columns.`);
    }
    return {
      line: at,
      values: Object.fromEntries(headers.map((h, i) => [h, (cs.at(i) ?? "").trim()])),
    };
  });
  return { headers, rows };
}
