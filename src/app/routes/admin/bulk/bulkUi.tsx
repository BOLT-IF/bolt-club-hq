import type { ReactNode } from "react";

import { cx } from "../../../lib/cx";

/** "4 560 kr": Swedish digit grouping, whole kronor. */
const krFmt = new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 0 });
export function formatKr(amountSek: number): string {
  return `${krFmt.format(amountSek)} kr`;
}

/** "1 row", "3 rows". */
export function plural(n: number, one: string, many: string): string {
  return `${krFmt.format(n)} ${n === 1 ? one : many}`;
}

function Svg({
  size = 18,
  children,
}: {
  readonly size?: number | undefined;
  readonly children: ReactNode;
}) {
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
      {children}
    </svg>
  );
}

export function UploadIcon({ size }: { readonly size?: number | undefined }) {
  return (
    <Svg size={size}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </Svg>
  );
}

export function DownloadIcon() {
  return (
    <Svg>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </Svg>
  );
}

export function FileIcon() {
  return (
    <Svg>
      <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="8" y1="13" x2="16" y2="13" />
      <line x1="8" y1="17" x2="13" y2="17" />
    </Svg>
  );
}

export function UsersPlusIcon() {
  return (
    <Svg>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <line x1="19" y1="8" x2="19" y2="14" />
      <line x1="22" y1="11" x2="16" y2="11" />
    </Svg>
  );
}

export function CoinsIcon() {
  return (
    <Svg>
      <circle cx="8" cy="8" r="6" />
      <path d="M18.09 10.37A6 6 0 1 1 10.34 18" />
      <path d="M7 6h1v4" />
      <path d="m16.71 13.88.7.71-2.82 2.82" />
    </Svg>
  );
}

export function CheckIcon({ size }: { readonly size?: number | undefined }) {
  return (
    <Svg size={size}>
      <path d="M20 6 9 17l-5-5" />
    </Svg>
  );
}

export function AlertIcon({ size }: { readonly size?: number | undefined }) {
  return (
    <Svg size={size}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </Svg>
  );
}

export function LockIcon() {
  return (
    <Svg>
      <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </Svg>
  );
}

export function MonitorIcon() {
  return (
    <Svg>
      <rect width="20" height="14" x="2" y="3" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </Svg>
  );
}

export function PasteIcon() {
  return (
    <Svg>
      <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    </Svg>
  );
}

export function StopIcon() {
  return (
    <Svg>
      <rect width="14" height="14" x="5" y="5" rx="2" />
    </Svg>
  );
}

export interface Tile {
  readonly label: string;
  readonly value: string;
  readonly tone?: "danger" | "success";
}

/** Four-across summary tiles with tabular numbers. */
export function SummaryTiles({
  tiles,
  label,
}: {
  readonly tiles: readonly Tile[];
  readonly label: string;
}) {
  return (
    <dl className="bcq-bulk-tiles" aria-label={label}>
      {tiles.map((tile) => (
        <div
          key={tile.label}
          className={cx("bcq-bulk-tile", tile.tone && `bcq-bulk-tile--${tile.tone}`)}
        >
          <dt className="bcq-bulk-tile__label">{tile.label}</dt>
          <dd className="bcq-bulk-tile__value">{tile.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface FilterOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly count: number;
}

/** House filter pills (radio group styled like Club Fees). Options with count 0 stay visible but quiet. */
export function FilterPills<T extends string>({
  name,
  options,
  value,
  onChange,
}: {
  readonly name: string;
  readonly options: readonly FilterOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
}) {
  return (
    <fieldset className="bcq-bulk-filters">
      <legend className="bcq-visually-hidden">Show</legend>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <label key={option.value} className={cx("bcq-bulk-filter", active && "is-active")}>
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={active}
              onChange={() => {
                onChange(option.value);
              }}
            />
            <span>{`${option.label} (${String(option.count)})`}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

/** Row cap before a "Show all" button, so a 500-row file stays snappy. */
export const VISIBLE_ROW_CAP = 100;
