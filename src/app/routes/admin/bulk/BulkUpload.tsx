import { useId, useState, type ChangeEvent, type DragEvent } from "react";

import { Button, StatusChip } from "../../../components/ui";
import { cx } from "../../../lib/cx";
import { CHARGE_COLUMNS, IMPORT_COLUMNS, templateCsv, type BulkMode } from "./plan";
import { AlertIcon, DownloadIcon, PasteIcon, UploadIcon } from "./bulkUi";

/** A CSV with 500 rows is a few dozen KB; anything this big is the wrong file. */
const MAX_FILE_BYTES = 1_000_000;

export interface UploadProblem {
  /** Shown in red, one per line. */
  readonly messages: readonly string[];
  /** Shown muted under the messages, e.g. "Allowed columns: …". */
  readonly hint?: string;
}

export const TEMPLATE_NAME: Record<BulkMode, string> = {
  import: "bolt-import-members-template.csv",
  charges: "bolt-add-charges-template.csv",
};

const MODE_RULE: Record<BulkMode, string> = {
  import: "Existing members are left unchanged.",
  charges: "Members are matched by email.",
};

function templateHref(mode: BulkMode): string {
  // BOM so Excel opens the file as UTF-8 (the parser accepts it).
  return `data:text/csv;charset=utf-8,${encodeURIComponent(`\uFEFF${templateCsv(mode)}`)}`;
}

function DownloadTemplate({ mode }: { readonly mode: BulkMode }) {
  return (
    <a className="bcq-btn bcq-btn--tonal" href={templateHref(mode)} download={TEMPLATE_NAME[mode]}>
      <DownloadIcon />
      <span>Download Template</span>
    </a>
  );
}

/** Reads a picked or dropped file as text, refusing spreadsheets and oversized files with a fix. */
export function readCsvFile(file: File): Promise<string> {
  const name = file.name.toLowerCase();
  if (/\.(xlsx|xls|numbers|ods)$/.test(name) || file.type.includes("spreadsheet")) {
    return Promise.reject(
      new Error(
        "This is a spreadsheet file, not a CSV. Save it as CSV (in Excel: File › Save As › CSV UTF-8) and upload that.",
      ),
    );
  }
  if (file.size > MAX_FILE_BYTES) {
    return Promise.reject(
      new Error("This file is over 1 MB. The limit is 500 rows, so split it into smaller files."),
    );
  }
  return file.text().catch(() => {
    throw new Error("Couldn't read this file. Try saving it again as CSV.");
  });
}

/** Label-wrapped, visually hidden file input styled as a tonal button. Keyboard reachable. */
export function FilePickerButton({
  label,
  onFile,
  disabled = false,
}: {
  readonly label: string;
  readonly onFile: (file: File) => void;
  readonly disabled?: boolean;
}) {
  return (
    <label className={cx("bcq-btn bcq-btn--tonal bcq-bulk-picker", disabled && "is-disabled")}>
      <input
        type="file"
        accept=".csv,text/csv"
        className="bcq-visually-hidden"
        disabled={disabled}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) onFile(file);
        }}
      />
      <UploadIcon />
      <span>{label}</span>
    </label>
  );
}

function ProblemCard({
  problem,
  mode,
}: {
  readonly problem: UploadProblem;
  readonly mode: BulkMode;
}) {
  return (
    <div className="bcq-bulk-problem" role="alert">
      <span className="bcq-bulk-problem__icon" aria-hidden="true">
        <AlertIcon />
      </span>
      <div className="bcq-bulk-problem__body">
        <h3 className="bcq-bulk-problem__title">This File Can&apos;t Be Used Yet</h3>
        <ul className="bcq-bulk-problem__list">
          {problem.messages.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
        {problem.hint ? <p className="bcq-bulk-problem__hint">{problem.hint}</p> : null}
        <p className="bcq-bulk-problem__fix">
          Fix the file and upload it again, or start from the template.
        </p>
        <DownloadTemplate mode={mode} />
      </div>
    </div>
  );
}

function FormatCard({ mode }: { readonly mode: BulkMode }) {
  const columns = mode === "import" ? IMPORT_COLUMNS : CHARGE_COLUMNS;
  const modeName = mode === "import" ? "Import Members" : "Add Charges";
  return (
    <section className="bcq-card bcq-bulk-format" aria-labelledby="bulk-format-title">
      <h2 id="bulk-format-title" className="bcq-bulk-card__title">
        CSV Format
      </h2>
      <table className="bcq-bulk-format__table">
        <caption className="bcq-visually-hidden">{`CSV columns for ${modeName}`}</caption>
        <thead>
          <tr>
            <th scope="col">Column</th>
            <th scope="col">What to Put</th>
          </tr>
        </thead>
        <tbody>
          {columns.map((column) => (
            <tr key={column.key}>
              <th scope="row" className="bcq-bulk-format__col">
                <code className="bcq-bulk-format__key">{column.key}</code>
                <StatusChip tone={column.required ? "warning" : "neutral"}>
                  {column.required ? "Required" : "Optional"}
                </StatusChip>
              </th>
              <td className="bcq-bulk-format__help">
                <span>{column.help}</span>
                <span className="bcq-bulk-format__example">
                  e.g. <code>{column.example}</code>
                </span>
                {column.aliases ? (
                  <span className="bcq-bulk-format__aliases">
                    Also accepted:{" "}
                    {column.aliases.map((alias, i) => (
                      <span key={alias}>
                        {i > 0 ? ", " : null}
                        <code>{alias}</code>
                      </span>
                    ))}
                  </span>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="bcq-bulk-format__rules">
        <li>Header row first. Column order doesn&apos;t matter.</li>
        <li>Comma or semicolon separated — Excel&apos;s Save as CSV works.</li>
        <li>{MODE_RULE[mode]}</li>
        <li>Up to 500 rows per file.</li>
      </ul>
      <DownloadTemplate mode={mode} />
    </section>
  );
}

/** Step 1: drop zone or pasted text on the left, the CSV spec on the right. */
export function BulkUpload({
  mode,
  problem,
  busy,
  onText,
  onReadError,
}: {
  readonly mode: BulkMode;
  readonly problem: UploadProblem | null;
  readonly busy: boolean;
  readonly onText: (text: string, sourceName: string) => void;
  readonly onReadError: (message: string) => void;
}) {
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const [dragging, setDragging] = useState(false);
  const textareaId = useId();
  const placeholder = templateCsv(mode).split("\n").slice(0, 2).join("\n");

  const handleFile = (file: File) => {
    readCsvFile(file).then(
      (text) => {
        onText(text, file.name);
      },
      (error: unknown) => {
        onReadError(error instanceof Error ? error.message : "Couldn't read this file.");
      },
    );
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file && !busy) handleFile(file);
  };

  return (
    <div className="bcq-bulk-upload-grid">
      <section className="bcq-card bcq-bulk-upload" aria-labelledby="bulk-upload-title">
        <h2 id="bulk-upload-title" className="bcq-bulk-card__title">
          Upload CSV
        </h2>
        {pasting ? (
          <div className="bcq-bulk-paste">
            <label className="bcq-bulk-paste__label" htmlFor={textareaId}>
              CSV Text
            </label>
            <textarea
              id={textareaId}
              className="bcq-bulk-paste__input"
              rows={10}
              spellCheck={false}
              autoComplete="off"
              placeholder={placeholder}
              value={pasted}
              onChange={(event) => {
                setPasted(event.target.value);
              }}
            />
            <div className="bcq-bulk-paste__actions">
              <Button
                variant="ghost"
                onClick={() => {
                  setPasting(false);
                }}
              >
                <UploadIcon />
                Upload a File Instead
              </Button>
              <Button
                variant="primary"
                disabled={busy || pasted.trim() === ""}
                onClick={() => {
                  onText(pasted, "Pasted CSV");
                }}
              >
                Review
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div
              className={cx("bcq-bulk-drop", dragging && "is-dragging")}
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => {
                setDragging(false);
              }}
              onDrop={onDrop}
            >
              <span className="bcq-bulk-drop__icon" aria-hidden="true">
                <UploadIcon size={22} />
              </span>
              <p className="bcq-bulk-drop__title">Drop a CSV file here</p>
              <p className="bcq-bulk-drop__or">or</p>
              <FilePickerButton label="Choose File" onFile={handleFile} disabled={busy} />
            </div>
            <Button
              variant="ghost"
              className="bcq-bulk-upload__alt"
              onClick={() => {
                setPasting(true);
              }}
            >
              <PasteIcon />
              Paste CSV Instead
            </Button>
          </>
        )}
        {busy ? (
          <p className="bcq-bulk-upload__busy" role="status">
            Checking the file against your members…
          </p>
        ) : null}
        {problem ? <ProblemCard problem={problem} mode={mode} /> : null}
      </section>
      <FormatCard mode={mode} />
    </div>
  );
}
