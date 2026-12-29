import { useState } from "react";

import { apiFetch } from "../../../api/client";
import {
  BottomSheet,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Skeleton,
  StatusChip,
  useToast,
} from "../../../components/ui";
import { cx } from "../../../lib/cx";
import { CheckMarkIcon, errorMessage, PlusIcon, SearchIcon, useLoad } from "./shared";
import "./terms.css";

export interface InvitedMemberRow {
  readonly memberId: string;
  readonly displayName: string;
  readonly status: "pending" | "active" | "inactive" | "erased";
  readonly createdAt: string;
  readonly hasActivePass: boolean;
  readonly upcomingBookingCount: number;
}

export interface SeriesInvitationsResponse {
  readonly series: {
    readonly id: string;
    readonly name: string;
    readonly termId: string;
    readonly accessMode: "open" | "restricted";
    readonly isClosed: boolean;
  };
  readonly invited: readonly InvitedMemberRow[];
  readonly automaticAccess: {
    readonly passHolders: ReadonlyArray<{
      readonly memberId: string;
      readonly displayName: string;
      readonly alsoInvited: boolean;
    }>;
    readonly captains: ReadonlyArray<{
      readonly memberId: string;
      readonly displayName: string;
    }>;
  };
  readonly candidates: ReadonlyArray<{
    readonly id: string;
    readonly displayName: string;
  }>;
}

function removalConsequenceText(row: InvitedMemberRow): string {
  const passes = row.hasActivePass;
  const bookings = row.upcomingBookingCount;
  if (passes && bookings > 0) {
    return `Removing ${row.displayName} ends their series invitation. Their active pass and ${String(bookings)} upcoming ${bookings === 1 ? "booking" : "bookings"} remain valid.`;
  }
  if (passes) {
    return `Removing ${row.displayName} ends their series invitation. Their active pass remains valid and keeps their access until it ends or is revoked.`;
  }
  if (bookings > 0) {
    return `Removing ${row.displayName} ends their series invitation. Their ${String(bookings)} upcoming ${bookings === 1 ? "booking" : "bookings"} remain valid for those dates only.`;
  }
  return `Removing ${row.displayName} ends their access to this series unless they hold an active pass or captain role.`;
}

function memberStatusLabel(status: InvitedMemberRow["status"]): string {
  if (status === "inactive") return "Inactive";
  if (status === "erased") return "Erased";
  if (status === "pending") return "Pending";
  return "Active";
}

export function InvitedPlayersPanel({
  seriesId,
  inSheet = false,
  showHeader = true,
  onClose,
  onChanged,
}: {
  readonly seriesId: string;
  readonly inSheet?: boolean;
  readonly showHeader?: boolean;
  readonly onClose?: (() => void) | undefined;
  readonly onChanged?: (() => void) | undefined;
}) {
  const toast = useToast();
  const path = `/series/${encodeURIComponent(seriesId)}/invitations`;
  const load = useLoad<SeriesInvitationsResponse>(path);
  const [prevSeriesId, setPrevSeriesId] = useState(seriesId);
  const [overrideData, setOverrideData] = useState<SeriesInvitationsResponse | null>(null);
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingRemove, setPendingRemove] = useState<InvitedMemberRow | null>(null);
  const [busy, setBusy] = useState(false);

  if (prevSeriesId !== seriesId) {
    setPrevSeriesId(seriesId);
    setOverrideData(null);
    setAdding(false);
    setSearch("");
    setPicked(new Set());
    setPendingRemove(null);
  }

  const data = overrideData ?? load.data;

  async function patchInvitations(
    patch: { add?: string[]; remove?: string[] },
    successMsg: string,
  ) {
    setBusy(true);
    try {
      const updated = await apiFetch<SeriesInvitationsResponse>(path, {
        method: "PATCH",
        body: patch,
      });
      setOverrideData(updated);
      setAdding(false);
      setPicked(new Set());
      setSearch("");
      setPendingRemove(null);
      toast.show(successMsg, "success");
      onChanged?.();
    } catch (error) {
      toast.show(errorMessage(error), "danger");
    } finally {
      setBusy(false);
    }
  }

  const addingFooter = (
    <div className="bcq-terms-sheet-footer">
      <Button
        type="button"
        variant="tonal"
        disabled={busy}
        onClick={() => {
          setAdding(false);
          setPicked(new Set());
          setSearch("");
        }}
      >
        Back
      </Button>
      <Button
        type="button"
        variant="primary"
        disabled={busy || picked.size === 0}
        onClick={() => {
          void patchInvitations(
            { add: [...picked] },
            picked.size === 1 ? "Player invited" : "Players invited",
          );
        }}
      >
        {busy ? "Adding…" : `Add Selected (${String(picked.size)})`}
      </Button>
    </div>
  );

  const showAddingFooter =
    adding &&
    !load.forbidden &&
    !load.error &&
    !load.loading &&
    data !== null &&
    !(inSheet && pendingRemove);

  const wrap = (content: React.ReactNode) =>
    inSheet ? (
      <BottomSheet
        open
        title="Invited Players"
        onClose={() => {
          if (!busy) onClose?.();
        }}
        footer={showAddingFooter ? addingFooter : undefined}
      >
        {content}
      </BottomSheet>
    ) : (
      content
    );

  if (load.forbidden && !data) {
    return wrap(
      <ErrorState title="Access Denied">
        You don&apos;t have permission to manage invited players for this series.
      </ErrorState>,
    );
  }
  if (load.error && !data) {
    return wrap(
      <ErrorState onRetry={load.reload}>We couldn&apos;t load invited players.</ErrorState>,
    );
  }
  if (load.loading && !data) {
    return wrap(<Skeleton label="Loading invited players" />);
  }
  if (!data) return wrap(null);

  if (inSheet && pendingRemove) {
    return wrap(
      <div className="bcq-form">
        <h3 className="bcq-card__title">Remove {pendingRemove.displayName}?</h3>
        <p className="bcq-confirm__text">{removalConsequenceText(pendingRemove)}</p>
        <div className="bcq-confirm__actions">
          <Button
            type="button"
            variant="tonal"
            disabled={busy}
            onClick={() => {
              setPendingRemove(null);
            }}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive-solid"
            disabled={busy}
            onClick={() => {
              void patchInvitations({ remove: [pendingRemove.memberId] }, "Invitation removed");
            }}
          >
            {busy ? "Removing…" : "Remove"}
          </Button>
        </div>
      </div>,
    );
  }

  if (adding) {
    const q = search.trim().toLowerCase();
    const filtered = data.candidates.filter(
      (m) => q === "" || m.displayName.toLowerCase().includes(q),
    );
    return wrap(
      <div className="bcq-form">
        <p className="bcq-terms-field__hint">
          Adding someone lets them book this series and buy a pass. No message is sent.
        </p>
        <div className="bcq-search">
          <span className="bcq-search__icon" aria-hidden="true">
            <SearchIcon size={16} />
          </span>
          <input
            type="search"
            className="bcq-search__input"
            aria-label="Search members to invite"
            placeholder="Search active members..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        </div>
        {filtered.length === 0 ? (
          <EmptyState title="No Matching Members">
            {q ? "Try another name" : "Every active member is already invited"}
          </EmptyState>
        ) : (
          <div className="bcq-member-pick-list" role="group" aria-label="Members to invite">
            {filtered.map((m) => {
              const selected = picked.has(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  role="checkbox"
                  aria-checked={selected}
                  disabled={busy}
                  className={cx("bcq-member-pick-row", selected && "is-selected")}
                  onClick={() => {
                    setPicked((current) => {
                      const next = new Set(current);
                      if (next.has(m.id)) next.delete(m.id);
                      else next.add(m.id);
                      return next;
                    });
                  }}
                >
                  <span>{m.displayName}</span>
                  <span className="bcq-member-pick-row__check" aria-hidden="true">
                    {selected ? <CheckMarkIcon /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {!inSheet ? addingFooter : null}
      </div>,
    );
  }

  return wrap(
    <div className="bcq-stack">
      {showHeader ? (
        <div>
          <h1 className="bcq-page__title">Invited Players</h1>
          <p className="bcq-card__meta" style={{ marginTop: "0.25rem" }}>
            {data.series.name}
          </p>
        </div>
      ) : null}

      <p className="bcq-terms-field__hint">
        Adding someone lets them book this series and buy a pass. No message is sent.
      </p>

      {data.series.isClosed ? (
        <p className="bcq-terms-info-banner" role="status">
          This term is closed, so invitations can no longer be changed.
        </p>
      ) : null}

      <div className="bcq-terms-sec-head">
        <h2 className="bcq-terms-sec-label">Invited ({data.invited.length})</h2>
        {!data.series.isClosed ? (
          <Button
            type="button"
            variant="primary"
            className="bcq-btn--compact"
            onClick={() => {
              setAdding(true);
            }}
          >
            <PlusIcon />
            <span>Add Players</span>
          </Button>
        ) : null}
      </div>

      {data.invited.length === 0 ? (
        <EmptyState title="No Invited Players">
          {data.series.isClosed
            ? "No players were invited to this series."
            : "Add active members to grant access to this series"}
        </EmptyState>
      ) : (
        <ul className="bcq-invited-list" aria-label="Invited Players">
          {data.invited.map((row) => (
            <li key={row.memberId} className="bcq-card bcq-invited-row">
              <div className="bcq-invited-row__main">
                <span className="bcq-invited-row__name">{row.displayName}</span>
                <div className="bcq-invited-row__chips">
                  {row.status !== "active" ? (
                    <StatusChip tone="neutral">{memberStatusLabel(row.status)}</StatusChip>
                  ) : null}
                  {row.hasActivePass ? <StatusChip tone="success">Active Pass</StatusChip> : null}
                  {row.upcomingBookingCount > 0 ? (
                    <StatusChip tone="info">
                      <span className="bcq-tabular-nums">{row.upcomingBookingCount} Upcoming</span>
                    </StatusChip>
                  ) : null}
                </div>
              </div>
              {!data.series.isClosed ? (
                <Button
                  type="button"
                  variant="destructive-tonal"
                  className="bcq-btn--compact"
                  disabled={busy}
                  aria-label={`Remove ${row.displayName}`}
                  onClick={() => {
                    setPendingRemove(row);
                  }}
                >
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <div className="bcq-card">
        <h2 className="bcq-card__title">Automatic Access</h2>
        <p className="bcq-terms-field__hint">
          Active pass holders and assigned captains can book automatically without an invitation.
        </p>
        {data.automaticAccess.passHolders.length === 0 &&
        data.automaticAccess.captains.length === 0 ? (
          <p className="bcq-card__meta">No automatic pass or captain access yet.</p>
        ) : (
          <ul className="bcq-auto-access-list" aria-label="Automatic Access">
            {data.automaticAccess.captains.map((cap) => (
              <li key={`cap-${cap.memberId}`} className="bcq-auto-access-row">
                <span className="bcq-auto-access-row__name">{cap.displayName}</span>
                <StatusChip tone="neutral">Captain</StatusChip>
              </li>
            ))}
            {data.automaticAccess.passHolders.map((holder) => (
              <li key={`pass-${holder.memberId}`} className="bcq-auto-access-row">
                <span className="bcq-auto-access-row__name">
                  {holder.displayName}
                  {holder.alsoInvited ? (
                    <span className="bcq-card__meta"> · Also invited</span>
                  ) : null}
                </span>
                <StatusChip tone="success">Active Pass</StatusChip>
              </li>
            ))}
          </ul>
        )}
      </div>

      {!inSheet ? (
        <ConfirmDialog
          open={pendingRemove !== null}
          title={pendingRemove ? `Remove ${pendingRemove.displayName}?` : ""}
          description={pendingRemove ? removalConsequenceText(pendingRemove) : ""}
          confirmLabel={busy ? "Removing…" : "Remove"}
          cancelLabel="Cancel"
          destructive
          disabled={busy}
          onCancel={() => {
            if (!busy) setPendingRemove(null);
          }}
          onConfirm={() => {
            if (pendingRemove && !busy) {
              void patchInvitations({ remove: [pendingRemove.memberId] }, "Invitation removed");
            }
          }}
        />
      ) : null}
    </div>,
  );
}

export function InvitedPlayersSheet({
  open,
  seriesId,
  onClose,
  onChanged,
}: {
  readonly open: boolean;
  readonly seriesId: string;
  readonly onClose: () => void;
  readonly onChanged?: (() => void) | undefined;
}) {
  if (!open) return null;
  return (
    <InvitedPlayersPanel
      key={seriesId}
      seriesId={seriesId}
      inSheet
      showHeader={false}
      onClose={onClose}
      onChanged={onChanged}
    />
  );
}
