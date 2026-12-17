/**
 * Receipt formatters ported from `kvittoMaker/lib/formatters.ts` (plan §7.3). Behaviour is
 * KvittoMaker's; the code is adapted only for this repo's strict lint/type rules, plus one
 * addition: a snapshot's `issuedOn` (`YYYY-MM-DD`) is formatted as that calendar day
 * directly, so the printed date never shifts with the device's time zone.
 */
const SWEDISH_MONTHS = [
  "januari",
  "februari",
  "mars",
  "april",
  "maj",
  "juni",
  "juli",
  "augusti",
  "september",
  "oktober",
  "november",
  "december",
] as const;

/**
 * Format amount as Swedish currency: "X kr" with space as thousands separator.
 * e.g. 1490 -> "1 490 kr", 160 -> "160 kr"
 */
export function formatCurrency(amount: number): string {
  const rounded = Math.round(amount);
  const parts = rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${parts} kr`;
}

/** Capitalize first letter of a word (e.g. "september" → "September"). */
function capitalizeWord(word: string): string {
  if (!word) return word;
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function monthName(monthIndex: number): string {
  return capitalizeWord(SWEDISH_MONTHS[monthIndex] ?? "");
}

/**
 * Format date as Swedish "DD Month YYYY" (e.g. "06 September 2025").
 * Accepts Date, ISO string, "YYYY-MM-DD", or "DD Month YYYY" string (month normalized to
 * capitalized form).
 */
export function formatDateSwedish(value: Date | string): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    const match = /^(\d{1,2})\s+(\w+)\s+(\d{4})$/.exec(trimmed);
    if (match) {
      const [, day = "", month = "", year = ""] = match;
      const dayPadded = String(parseInt(day, 10)).padStart(2, "0");
      return `${dayPadded} ${capitalizeWord(month)} ${year}`;
    }
    const calendarDay = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (calendarDay) {
      const [, year = "", month = "", day = ""] = calendarDay;
      return `${day} ${monthName(Number(month) - 1)} ${year}`;
    }
  }
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) {
    return value.toString();
  }
  const day = String(d.getDate()).padStart(2, "0");
  const month = monthName(d.getMonth());
  const year = String(d.getFullYear());
  return `${day} ${month} ${year}`;
}
