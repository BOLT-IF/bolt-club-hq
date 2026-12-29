import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { LedgerItem, MyLedger } from "../../api/ledger";
import type { ReceiptPeriodOption } from "../../../domain/receipts/types";
import { ToastProvider } from "../../components/ui";
import { FeatureFlagsProvider } from "../../lib/flags";
import { registeredFrontendRoutes } from "../registry";

const item = (over: Partial<LedgerItem> & { id: string }): LedgerItem => ({
  kind: "charge",
  reason: "adhoc",
  amountSek: 120,
  status: "unpaid",
  allocatedSek: 0,
  outstandingSek: 120,
  note: null,
  createdAt: "2027-01-14T20:00:00.000Z",
  reversesEntryId: null,
  passId: null,
  eventId: "ev1",
  eventTitle: "Thursday XD",
  eventStartsAt: "2027-01-14T18:00:00.000Z",
  guestId: null,
  guestName: null,
  ...over,
});

const owing: MyLedger = {
  balanceSek: 90,
  owedSek: 90,
  creditSek: 0,
  items: [
    item({ id: "c1", status: "paid", allocatedSek: 120, outstandingSek: 0 }),
    item({
      id: "c2",
      reason: "guest",
      status: "partly_paid",
      allocatedSek: 30,
      outstandingSek: 90,
      guestId: "g1",
      guestName: "Sam Guest",
      createdAt: "2027-01-14T20:00:01.000Z",
    }),
    item({
      id: "p1",
      kind: "payment",
      reason: "payment",
      amountSek: -150,
      status: "applied",
      allocatedSek: 150,
      outstandingSek: 0,
      eventId: null,
      eventTitle: null,
      eventStartsAt: null,
      createdAt: "2027-01-15T09:00:00.000Z",
    }),
  ],
};

const settings = {
  clubName: "BOLT IF",
  bank: {
    accountHolder: "BOLT IF",
    bankName: "Swedbank",
    accountNumber: "8327-9 123 456 789-0",
    iban: "SE4550000000058398257466",
    bankgiro: "5050-1055",
  },
  paymentInstructions: "Pay within 14 days.",
  quietHours: null,
  rosterAppUrl: null,
};

const profile = {
  id: "mem_1",
  displayName: "Alex",
  rosterName: null,
  email: "a@x",
  paymentRef: "BOLT-ALEX",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubApi(
  ledger: MyLedger | number,
  opts: {
    settings?: Record<string, unknown> | null;
    profile?: unknown;
    receiptPeriods?: ReceiptPeriodOption[] | number;
  } = {},
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((input: string) => {
    if (input === "/api/v1/me/ledger") {
      return Promise.resolve(
        typeof ledger === "number" ? json({ error: "x" }, ledger) : json(ledger),
      );
    }
    if (input === "/api/v1/settings/public") {
      const response =
        opts.settings === undefined
          ? json(settings)
          : opts.settings === null || Object.keys(opts.settings).length === 0
            ? json(opts.settings, 403)
            : json(opts.settings, 200);
      return Promise.resolve(response);
    }
    if (input === "/api/v1/me/profile") {
      return Promise.resolve(opts.profile === undefined ? json(profile) : json({}, 403));
    }
    if (input === "/api/v1/me/receipts/periods") {
      const periods = opts.receiptPeriods;
      if (typeof periods === "number") return Promise.resolve(json({ error: "boom" }, periods));
      return Promise.resolve(json({ periods: periods ?? [] }));
    }
    return Promise.resolve(json({ error: "unexpected" }, 500));
  });
  configureApiClient({ fetch: fetchMock, onUnauthorized: () => undefined });
  return fetchMock;
}

function renderMoney(flags: Readonly<Record<string, boolean>> = { money: true, receipts: false }) {
  const route = registeredFrontendRoutes().find((r) => r.path === "/money");
  expect(route).toBeDefined();
  const Component = route!.component;
  render(
    <FeatureFlagsProvider flags={flags}>
      <ToastProvider>
        <Component />
      </ToastProvider>
    </FeatureFlagsProvider>,
  );
}

describe("member money screen", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/money");
  });
  afterEach(() => {
    cleanup();
    configureApiClient({});
  });

  it("asks only for the caller's own ledger (no member id is ever sent)", async () => {
    const fetchMock = stubApi(owing);
    renderMoney();
    await screen.findByText("90 kr");
    expect(screen.getByText("Balance Due")).toBeTruthy();
    const urls = fetchMock.mock.calls.map(([url]) => url as string);
    expect(urls).toContain("/api/v1/me/ledger");
    expect(urls.some((u) => u.includes("memberId"))).toBe(false);
  });

  it("shows the balance and every item with its event date, guest name and FIFO status", async () => {
    stubApi(owing);
    renderMoney();
    expect(await screen.findByText("90 kr")).toBeTruthy();
    expect(screen.getByText("Balance Due")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Activity" })).toBeTruthy();

    const list = screen.getByRole("list", { name: "Ledger entries" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    // Newest first.
    expect(within(rows[0]!).getByText("Payment")).toBeTruthy();
    expect(within(rows[0]!).getByText("−150 kr")).toBeTruthy();

    const guestRow = rows[1]!;
    expect(within(guestRow).getByText("Guest Fee")).toBeTruthy();
    expect(within(guestRow).getByText(/Sam Guest/)).toBeTruthy();
    expect(within(guestRow).getByText(/Thursday XD/)).toBeTruthy();
    expect(within(guestRow).getByText(/Thu,? 14 Jan/)).toBeTruthy();
    expect(within(guestRow).getByText("Partly paid, 90 kr left")).toBeTruthy();
    expect(within(guestRow).getByRole("link", { name: "Thursday XD" }).getAttribute("href")).toBe(
      "/history?eventId=ev1",
    );

    expect(within(rows[2]!).getByText("Paid")).toBeTruthy();
  });

  it("links to payment claims and season passes inside More and hides Receipts when flag is off", async () => {
    const fetchMock = stubApi(owing);
    renderMoney({ money: true, receipts: false });
    await screen.findByText("90 kr");
    expect(screen.getByRole("heading", { name: "More" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Payment Claims" }).getAttribute("href")).toBe(
      "/money/claims",
    );
    expect(screen.getByRole("link", { name: "Season Passes" }).getAttribute("href")).toBe(
      "/money/passes",
    );
    expect(screen.queryByRole("link", { name: /Receipts/i })).toBeNull();
    const urls = fetchMock.mock.calls.map(([url]) => url as string);
    expect(urls).not.toContain("/api/v1/me/receipts/periods");
  });

  it("shows 3 rows including Receipts with non-double-counted ready badge when receipts flag is on", async () => {
    const period = (
      kind: ReceiptPeriodOption["ref"]["kind"],
      key: string,
      label: string,
      availableCount: number,
    ): ReceiptPeriodOption => ({
      ref: { kind, key },
      label,
      availableCount,
      availableSek: availableCount * 120,
      alreadyOnReceipts: [],
      excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
    });
    const fetchMock = stubApi(owing, {
      receiptPeriods: [
        period("term", "t1", "Spring 2027", 2),
        period("term", "t2", "Fall 2026", 1),
        period("club_year", "2026", "Club Year 2026/27", 3),
        period("calendar_year", "2027", "2027", 2),
        period("calendar_year", "2026", "2026", 1),
      ],
    });
    renderMoney({ money: true, receipts: true });
    await screen.findByText("90 kr");
    expect(screen.getByRole("heading", { name: "More" })).toBeTruthy();
    const receiptsLink = await screen.findByRole("link", { name: /Receipts/i });
    expect(receiptsLink.getAttribute("href")).toBe("/money/receipts");
    // 2 + 1 = 3 across calendar_year (NOT 9 across all 3 kinds!).
    expect(await within(receiptsLink).findByText("3 Ready")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Payment Claims" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Season Passes" })).toBeTruthy();
    const urls = fetchMock.mock.calls.map(([url]) => url as string);
    expect(urls).toContain("/api/v1/me/receipts/periods");
  });

  it("falls back to max kind sum for Receipts badge when calendar_year is empty", async () => {
    const period = (
      kind: ReceiptPeriodOption["ref"]["kind"],
      key: string,
      label: string,
      availableCount: number,
    ): ReceiptPeriodOption => ({
      ref: { kind, key },
      label,
      availableCount,
      availableSek: availableCount * 120,
      alreadyOnReceipts: [],
      excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
    });
    stubApi(owing, {
      receiptPeriods: [
        period("term", "t1", "Spring 2027", 2),
        period("club_year", "2026", "Club Year 2026/27", 2),
      ],
    });
    renderMoney({ money: true, receipts: true });
    const receiptsLink = await screen.findByRole("link", { name: /Receipts/i });
    expect(await within(receiptsLink).findByText("2 Ready")).toBeTruthy();
  });

  it("still renders /money normally when /me/receipts/periods fails", async () => {
    stubApi(owing, { receiptPeriods: 500 });
    renderMoney({ money: true, receipts: true });
    expect(await screen.findByText("90 kr")).toBeTruthy();
    const receiptsLink = await screen.findByRole("link", { name: "Receipts" });
    expect(receiptsLink.getAttribute("href")).toBe("/money/receipts");
    expect(screen.queryByText(/ready/i)).toBeNull();
  });

  it("displays credit as credit, not as a negative debt", async () => {
    stubApi({
      balanceSek: -100,
      owedSek: 0,
      creditSek: 100,
      items: [
        item({
          id: "p1",
          kind: "payment",
          reason: "payment",
          amountSek: -100,
          status: "unapplied",
          allocatedSek: 0,
          outstandingSek: 100,
          eventId: null,
          eventTitle: null,
          eventStartsAt: null,
        }),
      ],
    });
    renderMoney();
    expect(await screen.findByText("100 kr")).toBeTruthy();
    expect(screen.getByText("Credit")).toBeTruthy();
    expect(screen.queryByText("Balance Due")).toBeNull();
    expect(screen.getByText("100 kr credit left")).toBeTruthy();
  });

  it("shows a settled balance with How to Pay collapsed by default and Activity empty state", async () => {
    stubApi({ balanceSek: 0, owedSek: 0, creditSek: 0, items: [] });
    renderMoney();
    expect(await screen.findByText("0 kr")).toBeTruthy();
    expect(screen.getByText("All Paid")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Activity" })).toBeTruthy();
    expect(screen.getByText("No Activity Yet")).toBeTruthy();
    expect(screen.getByText("Fees appear here after an event closes")).toBeTruthy();

    const trigger = screen.getByRole("button", { name: /How to Pay/i });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("BOLT-ALEX")).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(await screen.findByText("BOLT-ALEX")).toBeTruthy();
  });

  it("shows how to pay with independent Copy buttons and single consolidated note", async () => {
    stubApi(owing);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderMoney();
    const howTo = await screen.findByRole("region", { name: "How to Pay" });
    await within(howTo).findByText("BOLT-ALEX");
    expect(within(howTo).getByText("Swedbank")).toBeTruthy();
    expect(within(howTo).getByText("8327-9 123 456 789-0")).toBeTruthy();
    expect(within(howTo).getByText("5050-1055")).toBeTruthy();
    expect(within(howTo).getByText("SE4550000000058398257466")).toBeTruthy();
    expect(within(howTo).getByText("BOLT IF")).toBeTruthy();
    expect(within(howTo).getByText("Pay within 14 days.")).toBeTruthy();
    expect(within(howTo).queryByText(/Include your payment reference/)).toBeNull();

    const copyAccBtn = within(howTo).getByRole("button", { name: "Copy account number" });
    const copyRefBtn = within(howTo).getByRole("button", { name: "Copy payment reference" });

    fireEvent.click(copyAccBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("8327-9 123 456 789-0");
    });
    expect(within(copyAccBtn).getByText("Copied")).toBeTruthy();
    expect(within(copyRefBtn).getByText("Copy")).toBeTruthy();

    fireEvent.click(copyRefBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("BOLT-ALEX");
    });
    expect(await screen.findByText("Payment reference copied")).toBeTruthy();
  });

  it("shows default payment instruction when custom instructions are absent", async () => {
    stubApi(owing, {
      settings: {
        clubName: "BOLT IF",
        bank: {
          accountHolder: "BOLT IF",
          bankName: "Handelsbanken",
          accountNumber: "6101 123 456 789",
        },
        paymentInstructions: null,
      },
    });
    renderMoney();
    const howTo = await screen.findByRole("region", { name: "How to Pay" });
    await within(howTo).findByText("BOLT-ALEX");
    expect(within(howTo).getByText("BOLT IF")).toBeTruthy();
    expect(within(howTo).getByText("Handelsbanken")).toBeTruthy();
    expect(within(howTo).getByText("6101 123 456 789")).toBeTruthy();
    expect(within(howTo).getByText(/Include your payment reference/)).toBeTruthy();
    expect(within(howTo).queryByText("Bankgiro")).toBeNull();
    expect(within(howTo).queryByText("IBAN")).toBeNull();
    expect(within(howTo).queryByText(/Ask the treasurer/)).toBeNull();
  });

  it("still shows the ledger when settings or profile cannot be read", async () => {
    stubApi(owing, { settings: {}, profile: {} });
    renderMoney();
    expect(await screen.findByText("90 kr")).toBeTruthy();
    const howTo = screen.getByRole("region", { name: "How to Pay" });
    expect(await within(howTo).findByText(/Ask the treasurer/)).toBeTruthy();
  });

  it("shows an error with retry when the ledger fails", async () => {
    const fetchMock = stubApi(500);
    renderMoney();
    expect(await screen.findByRole("alert")).toBeTruthy();
    stubApi(owing);
    fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
    expect(await screen.findByText("90 kr")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalled();
  });
});
