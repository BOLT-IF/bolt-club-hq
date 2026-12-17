import type { ReceiptStatus } from "../../../domain/receipts/types";
import { StatusChip, type StatusTone } from "../ui";

export type ReceiptPillStatus = ReceiptStatus | "needs_review";

const PILL: Record<ReceiptPillStatus, { readonly label: string; readonly tone: StatusTone }> = {
  active: { label: "Active", tone: "success" },
  replaced: { label: "Replaced", tone: "neutral" },
  voided: { label: "Voided", tone: "danger" },
  needs_review: { label: "Needs Review", tone: "warning" },
};

/** Status as text plus tint (never colour alone). Uses the shared StatusChip tones from PWA_UI_Rules §1. */
export function StatusPill({ status }: { readonly status: ReceiptPillStatus }) {
  const { label, tone } = PILL[status];
  return <StatusChip tone={tone}>{label}</StatusChip>;
}
