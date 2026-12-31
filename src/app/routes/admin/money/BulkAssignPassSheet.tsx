import { useEffect, useId, useRef, useState } from "react";

import type {
  AssignablePass,
  BulkPassAssignmentResult,
  PassAssignmentCandidate,
  PassAssignmentReview,
} from "../../../../domain/pass-assignment";
import { ApiError, apiFetch, newIdempotencyKey } from "../../../api/client";
import { formatKr } from "../../../components/receipts/format";
import {
  BottomSheet,
  Button,
  EmptyState,
  ErrorState,
  Skeleton,
  StatusChip,
} from "../../../components/ui";
import { cx } from "../../../lib/cx";
import { useLoad } from "../terms/shared";
import { describeError, isFinalRefusal } from "./moneyApi";

const endpoint = "/admin/passes/assignable";

function quantity(count: number, singular: string, plural: string): string {
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

function memberPrice(row: PassAssignmentCandidate): string {
  const price = `${formatKr(row.passPriceSek)} pass${row.discounted ? " (returning rate)" : ""}`;
  return row.clubFeeSek > 0 ? `${price} · Club fee ${formatKr(row.clubFeeSek)}` : price;
}

function PassReview({
  pass,
  members,
}: {
  readonly pass: AssignablePass;
  readonly members: readonly PassAssignmentCandidate[];
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const total = members.reduce((sum, row) => sum + row.passPriceSek + row.clubFeeSek, 0);
  return (
    <div className="bcq-form">
      <div>
        <h3 ref={heading} tabIndex={-1} className="bcq-bulk-pass-heading">
          Review Assignment
        </h3>
        <p className="bcq-pass-option__meta">
          {pass.seriesName} · {pass.termName} ·{" "}
          {quantity(pass.remainingEvents, "session", "sessions")}
        </p>
      </div>
      {pass.accessMode === "restricted" ? (
        <p className="bcq-field__hint">
          Each pass grants access to this invite-only series while it is active.
        </p>
      ) : null}
      <ul className="bcq-list" aria-label="Selected members and charges">
        {members.map((row) => (
          <li key={row.memberId} className="bcq-pass-option bcq-bulk-pass-review-row">
            <div className="bcq-pass-option__body">
              <div className="bcq-pass-option__head">
                <span className="bcq-pass-option__title">{row.displayName}</span>
                <span className="bcq-pass-option__price">
                  {formatKr(row.passPriceSek + row.clubFeeSek)}
                </span>
              </div>
              <span className="bcq-pass-option__meta">{memberPrice(row)}</span>
            </div>
          </li>
        ))}
      </ul>
      <div className="bcq-bulk-pass-total">
        <span>Total Added to Balances</span>
        <strong>{formatKr(total)}</strong>
      </div>
    </div>
  );
}

export function BulkAssignPassSheet({
  onClose,
  onAssigned,
}: {
  readonly onClose: () => void;
  readonly onAssigned: () => void;
}) {
  const [seriesId, setSeriesId] = useState("");
  const [query, setQuery] = useState("");
  const [chosenIds, setChosenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewing, setReviewing] = useState(false);
  const [result, setResult] = useState<BulkPassAssignmentResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  const selectId = useId();
  const searchId = useId();
  const offers = useLoad<{ offers: AssignablePass[] }>(endpoint);
  const review = useLoad<PassAssignmentReview>(
    seriesId ? `${endpoint}/${encodeURIComponent(seriesId)}` : null,
  );
  const data = review.loading ? null : review.data;
  const members = data?.members ?? [];
  const selected = members.filter((row) => row.reason === null && chosenIds.has(row.memberId));
  const unavailableCount = chosenIds.size - selected.length;
  const seats = data?.seatsRemaining ?? 0;
  const queryText = query.trim().toLowerCase();
  const visible = members.filter((row) =>
    `${row.displayName} ${row.paymentRef}`.toLowerCase().includes(queryText),
  );
  const unselectedVisible = visible.filter(
    (row) => row.reason === null && !chosenIds.has(row.memberId),
  );
  const canReview = data !== null && selected.length > 0 && selected.length <= seats;

  function choosePass(id: string) {
    setSeriesId(id);
    setQuery("");
    setChosenIds(new Set());
    setError(null);
  }

  function selectMembers(ids: readonly string[], checked: boolean) {
    setChosenIds((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function assign() {
    if (!data || !canReview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await apiFetch<BulkPassAssignmentResult>("/admin/passes/bulk", {
        method: "POST",
        idempotencyKey: (key.current ??= newIdempotencyKey()),
        body: {
          seriesId: data.seriesId,
          eventsCovered: data.remainingEvents,
          assignments: selected.map(({ memberId, passPriceSek, clubFeeSek }) => ({
            memberId,
            passPriceSek,
            clubFeeSek,
          })),
        },
      });
      setResult(response);
      onAssigned();
    } catch (failure) {
      if (
        failure instanceof ApiError &&
        (failure.body as { error?: unknown } | null)?.error === "pass_assignment_stale"
      ) {
        setError(
          "No passes were assigned. Review the latest prices, seats, and member eligibility.",
        );
        setReviewing(false);
        key.current = null;
        review.reload();
      } else {
        setError(describeError(failure));
        if (isFinalRefusal(failure)) key.current = null;
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet
      open
      title="Assign Passes"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        result ? (
          <div className="bcq-bulk-pass-actions">
            <Button variant="tonal" onClick={onClose}>
              Done
            </Button>
            <Button
              onClick={() => {
                setResult(null);
                setReviewing(false);
                choosePass("");
                offers.reload();
              }}
            >
              Assign Another Pass
            </Button>
          </div>
        ) : reviewing ? (
          <div className="bcq-bulk-pass-actions">
            <Button
              variant="tonal"
              disabled={busy}
              onClick={() => {
                setReviewing(false);
                setError(null);
              }}
            >
              Back
            </Button>
            <Button disabled={busy || !canReview} onClick={() => void assign()}>
              {busy ? "Assigning…" : `Assign ${quantity(selected.length, "Pass", "Passes")}`}
            </Button>
          </div>
        ) : (
          <div className="bcq-bulk-pass-actions">
            <span aria-live="polite">
              {quantity(selected.length, "Member", "Members")} Selected
            </span>
            <Button
              disabled={!canReview}
              onClick={() => {
                setError(null);
                key.current = null;
                setReviewing(true);
              }}
            >
              {selected.length
                ? `Review ${quantity(selected.length, "Pass", "Passes")}`
                : "Review Assignment"}
            </Button>
          </div>
        )
      }
    >
      {error ? (
        <p className="bcq-field__error" role="alert">
          {error}
        </p>
      ) : null}
      {result ? (
        <EmptyState
          title={`${quantity(result.assigned, "Pass", "Passes")} Assigned`}
          tone="success"
        >
          {formatKr(result.totalChargedSek)} added to member balances
        </EmptyState>
      ) : reviewing && data ? (
        <PassReview pass={data} members={selected} />
      ) : (
        <div className="bcq-form">
          {offers.loading ? (
            <Skeleton label="Loading pass offers" />
          ) : offers.error ? (
            <ErrorState title="Couldn't Load Pass Offers" onRetry={offers.reload} />
          ) : !offers.data?.offers.length ? (
            <EmptyState title="No Passes Available">
              No series are open for pass assignment
            </EmptyState>
          ) : (
            <div className="bcq-field">
              <label htmlFor={selectId} className="bcq-field__label">
                Pass
              </label>
              <select
                id={selectId}
                value={seriesId}
                className="bcq-input"
                onChange={(e) => {
                  choosePass(e.target.value);
                }}
              >
                <option value="">Choose a pass…</option>
                {offers.data.offers.map((offer) => (
                  <option
                    key={offer.seriesId}
                    value={offer.seriesId}
                    disabled={offer.seatsRemaining === 0 && offer.seriesId !== seriesId}
                  >
                    {offer.seriesName} · {offer.termName}
                    {offer.seatsRemaining === 0 ? " · Sold Out" : ""}
                  </option>
                ))}
              </select>
            </div>
          )}
          {review.loading ? (
            <Skeleton label="Loading members" />
          ) : review.error ? (
            <ErrorState title="Couldn't Load Members" onRetry={review.reload} />
          ) : data ? (
            <>
              <p className="bcq-pass-option__meta bcq-bulk-pass-capacity">
                {quantity(seats, "Seat", "Seats")} Left ·{" "}
                {quantity(data.remainingEvents, "Session", "Sessions")}
                {data.accessMode === "restricted" ? (
                  <StatusChip tone="info">Invite-Only</StatusChip>
                ) : null}
              </p>
              {unavailableCount > 0 ? (
                <p className="bcq-field__hint">
                  {quantity(
                    unavailableCount,
                    "previously selected member is",
                    "previously selected members are",
                  )}{" "}
                  no longer eligible.
                </p>
              ) : null}
              {selected.length > seats ? (
                <p className="bcq-field__error" role="status">
                  Remove {quantity(selected.length - seats, "member", "members")} to fit the seats
                  left.
                </p>
              ) : null}
              {seats === 0 && selected.length === 0 ? (
                <p className="bcq-field__hint">No seats are available for this pass.</p>
              ) : null}
              <div className="bcq-field">
                <label htmlFor={searchId} className="bcq-field__label">
                  Search Members
                </label>
                <input
                  id={searchId}
                  type="search"
                  className="bcq-input"
                  value={query}
                  placeholder="Name or payment reference"
                  onChange={(e) => {
                    setQuery(e.target.value);
                  }}
                />
              </div>
              <div className="bcq-bulk-pass-member-actions">
                <Button
                  variant="tonal"
                  disabled={
                    unselectedVisible.length === 0 ||
                    selected.length + unselectedVisible.length > seats
                  }
                  onClick={() => {
                    selectMembers(
                      unselectedVisible.map((row) => row.memberId),
                      true,
                    );
                  }}
                >
                  {queryText ? "Select Results" : "Select All"}
                </Button>
                {chosenIds.size > 0 ? (
                  <Button
                    variant="tonal"
                    onClick={() => {
                      setChosenIds(new Set());
                    }}
                  >
                    Clear Selection
                  </Button>
                ) : null}
              </div>
              <fieldset className="bcq-pass-options">
                <legend className="bcq-field__label">Members</legend>
                {visible.length === 0 ? (
                  <p className="bcq-field__hint">No matching members</p>
                ) : null}
                {visible.map((row) => {
                  const checked = row.reason === null && chosenIds.has(row.memberId);
                  const disabled = row.reason !== null || (!checked && selected.length >= seats);
                  return (
                    <label
                      className={cx(
                        "bcq-pass-option",
                        checked && "bcq-pass-option--selected",
                        disabled && "bcq-pass-option--disabled",
                      )}
                      key={row.memberId}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={(e) => {
                          selectMembers([row.memberId], e.target.checked);
                        }}
                      />
                      <span className="bcq-pass-option__body">
                        <span className="bcq-pass-option__head">
                          <span className="bcq-pass-option__title">{row.displayName}</span>
                          <span className="bcq-pass-option__meta">{row.paymentRef}</span>
                        </span>
                        {row.reason ? (
                          <span>
                            <StatusChip>
                              {row.reason === "already_has_pass"
                                ? "Already Holds Pass"
                                : "Requires Another Admin"}
                            </StatusChip>
                          </span>
                        ) : (
                          <span className="bcq-pass-option__meta">{memberPrice(row)}</span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </fieldset>
            </>
          ) : null}
        </div>
      )}
    </BottomSheet>
  );
}
