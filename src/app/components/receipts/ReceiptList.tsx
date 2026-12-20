import type { ReceiptListItem } from "../../../domain/receipts/types";
import { DisclosureSection, EmptyState } from "../ui";
import { ReceiptIcon } from "./icons";
import { ReceiptRow } from "./ReceiptRow";
import { ReceiptSection } from "./ReceiptSection";

import "./receipts.css";

export interface ReceiptListProps {
  readonly items: readonly ReceiptListItem[];
  readonly onOpen: (id: string) => void;
  readonly onOpenReplacement: (id: string) => void;
  /** Section heading. Defaults to "Your Receipts". */
  readonly heading?: string;
  /** Receipt id currently being fetched (disables row and sets aria-busy). */
  readonly busyId?: string | null;
}

/** Active receipts first, then a closed "Past Receipts (N)" disclosure of status-only rows (§8.1 B.2). */
export function ReceiptList({
  items,
  onOpen,
  onOpenReplacement,
  heading = "Your Receipts",
  busyId = null,
}: ReceiptListProps) {
  const active = items.filter((item) => item.status === "active");
  const past = items.filter((item) => item.status !== "active");
  return (
    <ReceiptSection title={heading}>
      {active.length === 0 ? (
        <EmptyState title="No Receipts Yet" icon={<ReceiptIcon />} />
      ) : (
        <ul className="bcq-grouped-card">
          {active.map((item) => (
            <ReceiptRow
              key={item.id}
              item={item}
              busy={busyId === item.id}
              onOpen={onOpen}
              onOpenReplacement={onOpenReplacement}
            />
          ))}
        </ul>
      )}
      {past.length > 0 ? (
        <DisclosureSection label={`Past Receipts (${String(past.length)})`}>
          <ul className="bcq-grouped-card">
            {past.map((item) => (
              <ReceiptRow
                key={item.id}
                item={item}
                busy={item.status === "replaced" && busyId === item.replacedById}
                onOpen={onOpen}
                onOpenReplacement={onOpenReplacement}
              />
            ))}
          </ul>
        </DisclosureSection>
      ) : null}
    </ReceiptSection>
  );
}
