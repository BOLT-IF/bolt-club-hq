import { useCallback, useEffect, useRef, useState } from "react";

import { formatKr, periodLabelForUi, StatusPill } from "../../../../components/receipts";
import { ReceiptIcon } from "../../../../components/receipts/icons";
import {
  Button,
  ChevronRightIcon,
  EmptyState,
  ErrorState,
  GroupedList,
  Skeleton,
  useToast,
} from "../../../../components/ui";
import { useFeatureFlag, useFeatureFlagsLoaded } from "../../../../lib/flags";
import { navigate } from "../../../../lib/navigate";
import { useWideScreen } from "../../../../lib/useWideScreen";
import { useBackTarget } from "../../../../shell/AppShell";
import type { AdminReceiptView, ReceiptListItem } from "../../../../../domain/receipts/types";
import { AdminReceiptSheet } from "./AdminReceiptSheet";
import {
  describeAdminReceiptError,
  fetchAdminReceipt,
  fetchAdminReceipts,
  type AdminReceiptFilter,
} from "./receiptsAdminApi";

import "../../../../components/receipts/receipts.css";
import "../money.css";
import "./admin-receipts.css";

const FILTERS: ReadonlyArray<{ readonly value: AdminReceiptFilter; readonly label: string }> = [
  { value: "needs_review", label: "Needs Review" },
  { value: "active", label: "Active" },
  { value: "replaced", label: "Replaced" },
  { value: "voided", label: "Voided" },
  { value: "all", label: "All" },
];

function SearchIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}

function ClearIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

type ListState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly receipts: readonly ReceiptListItem[] };

function matchesClientFilter(item: ReceiptListItem, filter: AdminReceiptFilter): boolean {
  switch (filter) {
    case "needs_review":
      return item.needsReview;
    case "active":
      return item.status === "active";
    case "replaced":
      return item.status === "replaced";
    case "voided":
      return item.status === "voided";
    case "all":
      return true;
  }
}

/** Admin receipts register (§8.2 F). */
export function AdminReceiptsPage() {
  useBackTarget({ label: "Money", fallback: "/admin/money" });
  const flagsLoaded = useFeatureFlagsLoaded();
  const moneyOn = useFeatureFlag("money");
  const receiptsOn = useFeatureFlag("receipts");
  const wide = useWideScreen();
  const toast = useToast();

  const [listState, setListState] = useState<ListState>({ kind: "loading" });
  const [filter, setFilter] = useState<AdminReceiptFilter | null>(null);
  const [needsReviewCount, setNeedsReviewCount] = useState(0);
  const [query, setQuery] = useState("");
  const [openView, setOpenView] = useState<AdminReceiptView | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const initializedRef = useRef(false);

  const loadList = useCallback(
    (activeFilter: AdminReceiptFilter, q: string, signal?: AbortSignal) => {
      fetchAdminReceipts({ status: activeFilter, q }, signal)
        .then((data) => {
          if (signal?.aborted) return;
          setNeedsReviewCount(data.needsReviewCount);
          setListState({ kind: "ready", receipts: data.receipts });
        })
        .catch(() => {
          if (!signal?.aborted) setListState({ kind: "error" });
        });
    },
    [],
  );

  const loadInitial = useCallback((signal?: AbortSignal) => {
    fetchAdminReceipts({ status: "all" }, signal)
      .then((data) => {
        if (signal?.aborted) return;
        const initialFilter: AdminReceiptFilter =
          data.needsReviewCount > 0 ? "needs_review" : "active";
        setNeedsReviewCount(data.needsReviewCount);
        setFilter(initialFilter);
        setListState({
          kind: "ready",
          receipts: data.receipts.filter((item) => matchesClientFilter(item, initialFilter)),
        });
      })
      .catch(() => {
        if (!signal?.aborted) setListState({ kind: "error" });
      });
  }, []);

  // Initial load picks default filter based on club-wide needsReviewCount.
  useEffect(() => {
    if (!moneyOn || !receiptsOn || initializedRef.current) return;
    initializedRef.current = true;
    const controller = new AbortController();
    loadInitial(controller.signal);
    return () => {
      controller.abort();
    };
  }, [moneyOn, receiptsOn, loadInitial]);

  // Skip the first time `filter` flips from null -> initialFilter (already loaded above).
  const lastFetchedRef = useRef<{ filter: AdminReceiptFilter | null; query: string }>({
    filter: null,
    query: "",
  });

  useEffect(() => {
    if (!moneyOn || !receiptsOn || filter === null) return;
    if (lastFetchedRef.current.filter === null && query === "") {
      lastFetchedRef.current = { filter, query };
      return;
    }
    if (lastFetchedRef.current.filter === filter && lastFetchedRef.current.query === query) {
      return;
    }
    const queryChanged = lastFetchedRef.current.query !== query;
    const controller = new AbortController();
    const run = () => {
      lastFetchedRef.current = { filter, query };
      loadList(filter, query, controller.signal);
    };
    if (queryChanged) {
      const timer = setTimeout(run, 200);
      return () => {
        clearTimeout(timer);
        controller.abort();
      };
    }
    run();
    return () => {
      controller.abort();
    };
  }, [moneyOn, receiptsOn, filter, query, loadList]);

  const openReceipt = useCallback(
    async (id: string) => {
      if (openingId === id) return;
      setOpeningId(id);
      try {
        const view = await fetchAdminReceipt(id);
        setOpenView(view);
      } catch (error: unknown) {
        toast.show(describeAdminReceiptError(error), "danger");
      } finally {
        setOpeningId(null);
      }
    },
    [openingId, toast],
  );

  const handleRefresh = useCallback(
    async (nextId?: string) => {
      if (filter !== null) loadList(filter, query);
      if (nextId) {
        try {
          const view = await fetchAdminReceipt(nextId);
          setOpenView(view);
        } catch (error: unknown) {
          toast.show(describeAdminReceiptError(error), "danger");
        }
      }
    },
    [filter, query, loadList, toast],
  );

  if (!flagsLoaded) return <Skeleton label="Loading receipts" />;
  if (!moneyOn || !receiptsOn) {
    return <EmptyState title="Receipts">Receipts are not switched on yet.</EmptyState>;
  }

  return (
    <section className="bcq-page bcq-money-page" aria-labelledby="admin-receipts-title">
      <div className="bcq-admin-rcpt-head">
        <h1 id="admin-receipts-title" className="bcq-page__title">
          Receipts
        </h1>
        {wide ? (
          <Button
            variant="tonal"
            onClick={() => {
              navigate("/admin/money/receipts/bulk");
            }}
          >
            + Bulk
          </Button>
        ) : null}
      </div>

      {!wide ? (
        <ul className="bcq-grouped-card">
          <GroupedList.Row label="Bulk Issue" subtitle="Open on a computer" />
        </ul>
      ) : null}

      <div className="bcq-card bcq-money-search-card">
        <div>
          <label className="bcq-visually-hidden" htmlFor="receipts-search">
            Search Name or Number
          </label>
          <div className="bcq-search">
            <span className="bcq-search__icon" aria-hidden="true">
              <SearchIcon />
            </span>
            <input
              id="receipts-search"
              className="bcq-search__input"
              type="search"
              autoComplete="off"
              placeholder="Search name or number"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
              }}
            />
            {query.length > 0 ? (
              <button
                type="button"
                className="bcq-search__clear"
                aria-label="Clear search"
                onClick={() => {
                  setQuery("");
                }}
              >
                <ClearIcon />
              </button>
            ) : null}
          </div>
        </div>

        <fieldset className="bcq-money-filterset">
          <legend className="bcq-money-filterset__legend">Show</legend>
          <div className="bcq-filter-row">
            {FILTERS.map((f) => {
              const active = filter === f.value;
              const label =
                f.value === "needs_review" ? `${f.label} (${String(needsReviewCount)})` : f.label;
              return (
                <label
                  key={f.value}
                  className={active ? "bcq-money-filter-chip is-active" : "bcq-money-filter-chip"}
                >
                  <input
                    type="radio"
                    name="receipts-filter"
                    value={f.value}
                    checked={active}
                    onChange={() => {
                      setFilter(f.value);
                    }}
                  />
                  <span>{label}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      </div>

      <div className="bcq-rcpt-section">
        <h2 className="bcq-section-subheader">Receipts</h2>
        {listState.kind === "loading" ? (
          <Skeleton label="Loading receipts" />
        ) : listState.kind === "error" ? (
          <ErrorState
            title="Couldn't load receipts"
            onRetry={() => {
              setListState({ kind: "loading" });
              if (filter === null) {
                loadInitial();
              } else {
                loadList(filter, query);
              }
            }}
          >
            Check your connection, or that you are signed in as an admin.
          </ErrorState>
        ) : listState.receipts.length === 0 ? (
          <EmptyState title="No receipts found" icon={<ReceiptIcon />} />
        ) : (
          <ul className="bcq-grouped-card" aria-label="Receipts">
            {listState.receipts.map((item) => {
              const pillStatus =
                item.needsReview && item.status === "active" ? "needs_review" : item.status;
              return (
                <li key={item.id} className="bcq-grouped-item">
                  <button
                    type="button"
                    className="bcq-admin-rcpt-row"
                    onClick={() => {
                      void openReceipt(item.id);
                    }}
                  >
                    <span className="bcq-admin-rcpt-row__main">
                      <span className="bcq-admin-rcpt-row__top">
                        <span
                          className={
                            item.status === "active"
                              ? "bcq-rcpt-num"
                              : "bcq-rcpt-num bcq-rcpt-num--muted"
                          }
                        >
                          {item.number}
                        </span>
                        <StatusPill status={pillStatus} />
                      </span>
                      <span className="bcq-admin-rcpt-row__meta">
                        {`${item.memberName} · ${periodLabelForUi(item.periodLabel)}`}
                      </span>
                    </span>
                    <span className="bcq-admin-rcpt-row__trailing">
                      <span className="bcq-rcpt-money--row">{formatKr(item.totalSek)}</span>
                      <span className="bcq-grouped-row__chevron" aria-hidden="true">
                        <ChevronRightIcon />
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {openView ? (
        <AdminReceiptSheet
          key={openView.id}
          open
          view={openView}
          onClose={() => {
            setOpenView(null);
          }}
          onRefresh={handleRefresh}
          onOpenReceipt={(id) => {
            void openReceipt(id);
          }}
        />
      ) : null}
    </section>
  );
}
