import { Fragment, useState, type ReactNode } from "react";

import { Button, StatusChip, type StatusTone } from "../../../components/ui";
import type { BulkMode, PlanRow } from "./plan";
import { VISIBLE_ROW_CAP, formatKr } from "./bulkUi";

export interface TableRow {
  readonly row: PlanRow;
  readonly chip: { readonly tone: StatusTone; readonly label: string };
  /** Shown under the row, full width. */
  readonly messages: readonly string[];
  readonly messageTone: "danger" | "warning" | "muted";
}

function Muted({ children }: { readonly children: ReactNode }) {
  return <span className="bcq-bulk-table__muted">{children}</span>;
}

/** Real <table> of CSV rows: import or charge columns, a status chip, and messages spanning the row. */
export function BulkTable({
  mode,
  caption,
  rows,
  emptyText,
  statusHeader = "Status",
}: {
  readonly statusHeader?: string;
  readonly mode: BulkMode;
  readonly caption: string;
  readonly rows: readonly TableRow[];
  readonly emptyText: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? rows : rows.slice(0, VISIBLE_ROW_CAP);
  const columnCount = mode === "import" ? 6 : 5;

  return (
    <div className="bcq-bulk-table-wrap">
      <table className={`bcq-bulk-table bcq-bulk-table--${mode}`}>
        <caption className="bcq-visually-hidden">{caption}</caption>
        <thead>
          {mode === "import" ? (
            <tr>
              <th scope="col" className="bcq-bulk-table__line">
                Line
              </th>
              <th scope="col">Name</th>
              <th scope="col">Email</th>
              <th scope="col">Roster Name</th>
              <th scope="col">Payment Ref</th>
              <th scope="col" className="bcq-bulk-table__status">
                {statusHeader}
              </th>
            </tr>
          ) : (
            <tr>
              <th scope="col" className="bcq-bulk-table__line">
                Line
              </th>
              <th scope="col">Member</th>
              <th scope="col" className="bcq-bulk-table__amount">
                Amount
              </th>
              <th scope="col">Note</th>
              <th scope="col" className="bcq-bulk-table__status">
                {statusHeader}
              </th>
            </tr>
          )}
        </thead>
        <tbody>
          {visible.length === 0 ? (
            <tr>
              <td colSpan={columnCount} className="bcq-bulk-table__empty">
                {emptyText}
              </td>
            </tr>
          ) : null}
          {visible.map(({ row, chip, messages, messageTone }) => {
            const hasMessages = messages.length > 0;
            const rowClass = hasMessages
              ? "bcq-bulk-table__row has-messages"
              : "bcq-bulk-table__row";
            return (
              <Fragment key={row.line}>
                <tr className={rowClass}>
                  <td className="bcq-bulk-table__line">{row.line}</td>
                  {mode === "import" ? (
                    <>
                      <td className="bcq-bulk-table__name">
                        {row.displayName || <Muted>No name</Muted>}
                      </td>
                      <td className="bcq-bulk-table__email">
                        {row.email || <Muted>No email</Muted>}
                      </td>
                      {/* Existing members keep their own values, so "First name"/"Generated" would mislead. */}
                      <td>
                        {row.rosterName ?? (
                          <Muted>{row.status === "existing" ? "—" : "First name"}</Muted>
                        )}
                      </td>
                      <td>
                        {row.paymentRef ? (
                          <code className="bcq-mono-code">{row.paymentRef}</code>
                        ) : (
                          <Muted>{row.status === "existing" ? "—" : "Generated"}</Muted>
                        )}
                      </td>
                    </>
                  ) : (
                    <>
                      <td className="bcq-bulk-table__member">
                        <span className="bcq-bulk-table__name">
                          {row.displayName || <Muted>Unknown member</Muted>}
                        </span>
                        <span className="bcq-bulk-table__sub">{row.email || "No email"}</span>
                      </td>
                      <td className="bcq-bulk-table__amount">
                        {row.amountSek !== undefined ? formatKr(row.amountSek) : <Muted>—</Muted>}
                      </td>
                      <td className="bcq-bulk-table__note">
                        {row.note ? row.note : <Muted>No note</Muted>}
                      </td>
                    </>
                  )}
                  <td className="bcq-bulk-table__status">
                    <StatusChip tone={chip.tone}>{chip.label}</StatusChip>
                  </td>
                </tr>
                {hasMessages ? (
                  <tr className="bcq-bulk-table__msg-row">
                    <td />
                    <td colSpan={columnCount - 1}>
                      <ul className={`bcq-bulk-table__msgs bcq-bulk-table__msgs--${messageTone}`}>
                        {messages.map((message) => (
                          <li key={message}>{message}</li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {!showAll && rows.length > VISIBLE_ROW_CAP ? (
        <div className="bcq-bulk-table__more">
          <Button
            variant="tonal"
            onClick={() => {
              setShowAll(true);
            }}
          >
            {`Show All ${String(rows.length)} Rows`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
