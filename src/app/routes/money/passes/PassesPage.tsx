import "./passes.css";
import { useCallback, useEffect, useState } from "react";

import { newIdempotencyKey } from "../../../api/client";
import {
  BottomSheet,
  Button,
  CheckCircleIcon,
  DisclosureSection,
  EmptyState,
  ErrorState,
  Skeleton,
  SpotsBar,
  StatusChip,
  TicketIcon,
  useToast,
} from "../../../components/ui";
import { cx } from "../../../lib/cx";
import { useFeatureFlag, useFeatureFlagsLoaded } from "../../../lib/flags";
import {
  describePassError,
  fetchPassOffers,
  isCurrentPass,
  isFinalPassRefusal,
  purchasePass,
  type ListedMemberPass,
  type PassOffer,
  type PassesOverview,
} from "./passesApi";

const WEEKDAYS = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const dateFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Europe/Stockholm",
});

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly data: PassesOverview };

function formatLabel(format: string): string {
  return format.length > 0 ? format.charAt(0).toUpperCase() + format.slice(1) : format;
}

function pluralSessions(count: number): string {
  return count === 1 ? "session" : "sessions";
}

function formatSchedule(offer: PassOffer): string {
  const day = WEEKDAYS[offer.weekday] ?? "";
  return [day ? `${day} ${offer.startTime}` : offer.startTime, offer.location]
    .filter(Boolean)
    .join(" · ");
}

function formatCardTitle(title: string): string {
  return title.replace(/ ([-\u2013\u2014]) /g, "\u00A0$1 ");
}

function OfferCard({
  offer,
  onSelect,
}: {
  readonly offer: PassOffer;
  readonly onSelect: (offer: PassOffer) => void;
}) {
  const schedule = formatSchedule(offer);
  const prorated = offer.priceSek < offer.passPrice;
  const soldOut = offer.seatsRemaining <= 0;
  const showRegularStrike =
    !soldOut &&
    !prorated &&
    offer.discounted &&
    offer.regularPassPrice !== undefined &&
    offer.regularPassPrice > offer.priceSek;
  const metaLine = soldOut
    ? [offer.termName, formatLabel(offer.format), schedule].filter(Boolean).join(" · ")
    : [offer.termName, schedule].filter(Boolean).join(" · ");

  return (
    <li className={cx("bcq-pass-card", soldOut && "bcq-pass-card--sold-out")}>
      <div className="bcq-pass-card__header">
        <div className="bcq-pass-card__head">
          <h3 className="bcq-pass-card__title">{formatCardTitle(offer.seriesName)}</h3>
          <div className="bcq-event__chips">
            {offer.accessMode === "restricted" ? (
              <StatusChip tone="info">Invite-Only</StatusChip>
            ) : null}
            <StatusChip tone="neutral">
              {soldOut ? "Sold Out" : formatLabel(offer.format)}
            </StatusChip>
          </div>
        </div>
        <p className="bcq-pass-card__meta">{metaLine}</p>
      </div>
      <div className="bcq-pass-card__price-row">
        <span className="bcq-pass-card__price">{offer.priceSek} kr</span>
        {showRegularStrike ? (
          <s className="bcq-pass-card__strike">
            <span className="bcq-visually-hidden">Regular price </span>
            {offer.regularPassPrice} kr
          </s>
        ) : null}
        {!soldOut && offer.discounted ? (
          <StatusChip tone="info">Returning Member Rate</StatusChip>
        ) : null}
        <span className="bcq-pass-card__price-note">
          {soldOut
            ? `${String(offer.remainingEvents)} of ${String(offer.totalEvents)} ${pluralSessions(offer.totalEvents)} left`
            : prorated
              ? `Prorated from ${String(offer.passPrice)} kr · ${String(offer.remainingEvents)} of ${String(offer.totalEvents)} ${pluralSessions(offer.totalEvents)} left`
              : `${String(offer.remainingEvents)} ${pluralSessions(offer.remainingEvents)}`}
        </span>
      </div>
      <SpotsBar taken={offer.passesSold} total={offer.passCap} label="Pass Seats" muted={soldOut} />
      {soldOut ? null : (
        <>
          <p className="bcq-pass-terms">{offer.termsNotice}</p>
          <Button
            block
            onClick={() => {
              onSelect(offer);
            }}
          >
            Buy Pass
          </Button>
        </>
      )}
    </li>
  );
}

function OwnedPassCard({
  pass,
  offer,
}: {
  readonly pass: ListedMemberPass;
  readonly offer?: PassOffer | undefined;
}) {
  const isRevoked = pass.status === "revoked";
  const isTermClosed = pass.termStatus === "closed";
  const isActiveWithOffer = isCurrentPass(pass) && offer !== undefined;
  const schedule = offer ? formatSchedule(offer) : "";
  const purchasedDate = dateFmt.format(new Date(pass.purchasedAt));

  return (
    <li className="bcq-pass-card">
      <div className="bcq-pass-card__header">
        <div className="bcq-pass-card__head">
          <h3 className="bcq-pass-card__title">{formatCardTitle(pass.seriesName)}</h3>
          <StatusChip tone={isRevoked ? "danger" : isTermClosed ? "neutral" : "success"}>
            {isRevoked ? "Revoked" : isTermClosed ? "Term Closed" : "Active"}
          </StatusChip>
        </div>
        <p className="bcq-pass-card__meta">
          {isActiveWithOffer && schedule ? `${pass.termName} · ${schedule}` : pass.termName}
        </p>
      </div>
      {isActiveWithOffer ? (
        <>
          <p className="bcq-pass-card__remaining">
            {offer.remainingEvents} of {offer.totalEvents} {pluralSessions(offer.totalEvents)} left
          </p>
          <p className="bcq-pass-card__receipt">
            {pass.eventsCovered === offer.totalEvents
              ? `Paid ${String(pass.priceCharged)} kr · Purchased ${purchasedDate}`
              : `Paid ${String(pass.priceCharged)} kr · Covered ${String(pass.eventsCovered)} ${pluralSessions(pass.eventsCovered)} · Purchased ${purchasedDate}`}
          </p>
        </>
      ) : (
        <p className="bcq-pass-card__receipt">
          Paid {pass.priceCharged} kr · Up to {pass.eventsCovered}{" "}
          {pluralSessions(pass.eventsCovered)} · Purchased {purchasedDate}
          {pass.revokedAt ? ` · Revoked ${dateFmt.format(new Date(pass.revokedAt))}` : ""}
        </p>
      )}
    </li>
  );
}

function BuyPassSheet({
  offer,
  onClose,
  onPurchased,
}: {
  readonly offer: PassOffer;
  readonly onClose: () => void;
  readonly onPurchased: (upgradedRsvps: number) => Promise<void>;
}) {
  const [key, setKey] = useState(newIdempotencyKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const schedule = formatSchedule(offer);
  const metaLine = [offer.termName, schedule].filter(Boolean).join(" · ");

  async function confirm() {
    setError(null);
    setBusy(true);
    try {
      const res = await purchasePass(offer.seriesId, key);
      await onPurchased(res.upgradedRsvps);
    } catch (failure) {
      setError(describePassError(failure));
      if (isFinalPassRefusal(failure)) setKey(newIdempotencyKey());
      setBusy(false);
    }
  }

  return (
    <BottomSheet
      open
      title="Buy Pass"
      onClose={onClose}
      footer={
        <div className="bcq-confirm__actions">
          <Button variant="tonal" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              void confirm();
            }}
          >
            {busy ? "Buying…" : "Confirm Purchase"}
          </Button>
        </div>
      }
    >
      <div className="bcq-pass-sheet">
        <div className="bcq-pass-sheet__card">
          <div className="bcq-pass-sheet__card-row">
            <span className="bcq-pass-sheet__series">{offer.seriesName}</span>
            <span className="bcq-pass-sheet__price">{offer.priceSek} kr</span>
          </div>
          <p className="bcq-pass-card__meta">{metaLine}</p>
          {offer.accessMode === "restricted" || offer.discounted ? (
            <div className="bcq-event__chips">
              {offer.accessMode === "restricted" ? (
                <StatusChip tone="info">Invite-Only</StatusChip>
              ) : null}
              {offer.discounted ? <StatusChip tone="info">Returning Member Rate</StatusChip> : null}
            </div>
          ) : null}
        </div>
        <p className="bcq-pass-sheet__summary">This amount will be added to your club balance.</p>
        <p className="bcq-pass-terms">{offer.termsNotice}</p>
        {error ? (
          <p className="bcq-field__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </BottomSheet>
  );
}

/** Member passes screen (PLAN §6.5, §12): prorated pass offers, terms notice, owned passes. */
export function PassesPage() {
  const flagsLoaded = useFeatureFlagsLoaded();
  const moneyOn = useFeatureFlag("money");
  const toast = useToast();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [buying, setBuying] = useState<PassOffer | null>(null);

  const load = useCallback((signal?: AbortSignal, isCancelled: () => boolean = () => false) => {
    return fetchPassOffers(signal)
      .then((data) => {
        if (!isCancelled()) setState({ kind: "ready", data });
      })
      .catch(() => {
        if (!signal?.aborted && !isCancelled()) setState({ kind: "error" });
      });
  }, []);

  useEffect(() => {
    if (!moneyOn) return;
    let cancelled = false;
    const controller = new AbortController();
    void load(controller.signal, () => cancelled);
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [moneyOn, load]);

  if (!flagsLoaded) {
    return <Skeleton label="Loading passes" />;
  }
  if (!moneyOn) {
    return (
      <EmptyState title="Money" icon={<TicketIcon />}>
        Money is not switched on yet
      </EmptyState>
    );
  }
  if (state.kind === "loading") return <Skeleton label="Loading passes" />;
  if (state.kind === "error") {
    return (
      <ErrorState
        title="Couldn't Load Passes"
        onRetry={() => {
          setState({ kind: "loading" });
          void load();
        }}
      >
        Check your connection and try again.
      </ErrorState>
    );
  }

  const { offers, passes } = state.data;
  const offersBySeriesId = new Map(offers.map((o) => [o.seriesId, o]));
  const activePasses = passes.filter(isCurrentPass);
  const pastPasses = passes.filter((p) => p.status === "active" && p.termStatus === "closed");
  const revokedPasses = passes.filter((p) => p.status === "revoked");
  const unownedOffers = offers.filter((offer) => !offer.alreadyOwned);
  const availableOffers = [
    ...unownedOffers.filter((offer) => offer.seatsRemaining > 0),
    ...unownedOffers.filter((offer) => offer.seatsRemaining <= 0),
  ];

  return (
    <section className="bcq-passes" aria-labelledby="passes-title">
      <h1 id="passes-title" className="bcq-page__title">
        Passes
      </h1>

      {activePasses.length > 0 ? (
        <section className="bcq-passes__section" aria-labelledby="passes-owned-heading">
          <h2 id="passes-owned-heading" className="bcq-section-subheader">
            Your Passes
          </h2>
          <ul className="bcq-passes__list" aria-label="Your passes">
            {activePasses.map((p) => (
              <OwnedPassCard key={p.id} pass={p} offer={offersBySeriesId.get(p.seriesId)} />
            ))}
          </ul>
        </section>
      ) : null}

      <section className="bcq-passes__section" aria-labelledby="passes-offers-heading">
        <h2 id="passes-offers-heading" className="bcq-section-subheader">
          Available Passes
        </h2>
        {offers.length === 0 ? (
          <EmptyState title="No Passes on Sale" icon={<TicketIcon />}>
            No series are open for passes right now
          </EmptyState>
        ) : availableOffers.length === 0 ? (
          <EmptyState title="All Passes Held" tone="success" icon={<CheckCircleIcon />}>
            You hold a pass for every open series
          </EmptyState>
        ) : (
          <ul className="bcq-passes__list" aria-label="Available passes">
            {availableOffers.map((offer) => (
              <OfferCard key={offer.seriesId} offer={offer} onSelect={setBuying} />
            ))}
          </ul>
        )}
      </section>

      {pastPasses.length > 0 ? (
        <DisclosureSection label={`Past Passes (${String(pastPasses.length)})`}>
          <ul className="bcq-passes__list" aria-label="Past passes">
            {pastPasses.map((p) => (
              <OwnedPassCard key={p.id} pass={p} />
            ))}
          </ul>
        </DisclosureSection>
      ) : null}

      {revokedPasses.length > 0 ? (
        <DisclosureSection label={`Revoked Passes (${String(revokedPasses.length)})`}>
          <ul className="bcq-passes__list" aria-label="Revoked passes">
            {revokedPasses.map((p) => (
              <OwnedPassCard key={p.id} pass={p} />
            ))}
          </ul>
        </DisclosureSection>
      ) : null}

      {buying ? (
        <BuyPassSheet
          offer={buying}
          onClose={() => {
            setBuying(null);
          }}
          onPurchased={async (upgradedRsvps) => {
            const extra =
              upgradedRsvps > 0
                ? ` ${String(upgradedRsvps)} open RSVP${upgradedRsvps === 1 ? "" : "s"} confirmed.`
                : "";
            toast.show(`Pass purchased.${extra}`, "success");
            setBuying(null);
            await load();
          }}
        />
      ) : null}
    </section>
  );
}
