import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import { ToastProvider } from "../../../components/ui/Toast";
import { installMemoryStorage } from "../../../components/receipts/test-utils";
import { FeatureFlagsProvider } from "../../../lib/flags";
import { registeredFrontendRoutes } from "../../registry";
import { AdminBalances } from "./AdminBalances";
import { AdminClubFees } from "./AdminClubFees";
import { AdminMemberLedger } from "./AdminMemberLedger";

const bo = {
  id: "m2",
  displayName: "Bo Berg",
  paymentRef: "BC-BO",
  status: "active",
  balanceSek: 240,
  owedSek: 240,
  creditSek: 0,
};
const cy = {
  id: "m3",
  displayName: "Cy Dahl",
  paymentRef: "BC-CY",
  status: "inactive",
  balanceSek: 90,
  owedSek: 90,
  creditSek: 0,
};
const di = {
  id: "m4",
  displayName: "Di Ek",
  paymentRef: "BC-DI",
  status: "active",
  balanceSek: -100,
  owedSek: 0,
  creditSek: 100,
};

const detail = {
  member: { id: "m2", displayName: "Bo Berg", paymentRef: "BC-BO", status: "active" },
  balanceSek: 240,
  owedSek: 240,
  creditSek: 0,
  items: [
    {
      id: "led_c1",
      kind: "charge",
      reason: "adhoc",
      amountSek: 120,
      status: "unpaid",
      allocatedSek: 0,
      outstandingSek: 120,
      note: "",
      createdAt: "2027-01-10T10:00:00.000Z",
      reversesEntryId: null,
      eventTitle: "Thursday XD",
      eventStartsAt: "2027-01-14T18:00:00.000Z",
      waivable: true,
      reversible: true,
    },
    {
      id: "led_c2",
      kind: "charge",
      reason: "guest",
      amountSek: 120,
      status: "unpaid",
      allocatedSek: 0,
      outstandingSek: 120,
      note: "",
      createdAt: "2027-01-11T10:00:00.000Z",
      reversesEntryId: null,
      eventTitle: null,
      eventStartsAt: null,
      waivable: true,
      reversible: true,
    },
  ],
};

const offerRegular = {
  seriesId: "ser_thu",
  seriesName: "Thursday XD",
  termId: "term_1",
  termName: "Spring 2027",
  format: "Mixed Doubles",
  weekday: 4,
  startTime: "19:00",
  durationMin: 90,
  location: "Hall A",
  passPrice: 1200,
  regularPassPrice: 1200,
  discounted: false,
  priceSek: 1200,
  remainingEvents: 10,
  totalEvents: 10,
  passCap: 12,
  passesSold: 4,
  seatsRemaining: 8,
  alreadyOwned: false,
  termsNotice: "Covers up to 10 sessions; no refunds; cancelled nights not compensated.",
};

const offerDiscounted = {
  ...offerRegular,
  seriesId: "ser_tue",
  seriesName: "Tuesday MD",
  weekday: 2,
  passPrice: 1000,
  regularPassPrice: 1200,
  discounted: true,
  priceSek: 1000,
  remainingEvents: 8,
  totalEvents: 10,
  passCap: 10,
  passesSold: 7,
  seatsRemaining: 3,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  method: string;
  path: string;
  body: unknown;
  key: string | null;
}

const clubFeesData = {
  clubYear: 2026,
  label: "2026/2027",
  fallFeeSek: 160,
  springFeeSek: 85,
  availableYears: [2026, 2025],
  summary: {
    totalMembers: 4,
    paidFallCount: 2,
    paidFallInAppCount: 1,
    paidFallExternalCount: 1,
    owesFallCount: 0,
    springCount: 1,
    paidSpringCount: 0,
    owesSpringCount: 1,
    exemptCount: 0,
    notChargedCount: 1,
  },
  members: [
    {
      memberId: "m1",
      displayName: "Ada Fall",
      paymentRef: "BC-ADA",
      memberStatus: "active",
      status: "paid_fall",
      season: "fall",
      kind: "charged",
      paidInFall: true,
      ledgerEntryId: "led_cf1",
      clubFeeId: "cf_1",
      amountSek: 160,
      oweAmountSek: 0,
      note: "Club fee — Fall 2026/2027",
      recordedAt: "2026-09-01T10:00:00.000Z",
    },
    {
      memberId: "m2",
      displayName: "Bo External",
      paymentRef: "BC-BO",
      memberStatus: "active",
      status: "paid_fall_external",
      season: "fall",
      kind: "external_fall_paid",
      paidInFall: true,
      ledgerEntryId: null,
      clubFeeId: "cf_2",
      amountSek: 0,
      oweAmountSek: 0,
      note: "Paid Fall club fee outside app",
      recordedAt: "2026-09-02T10:00:00.000Z",
    },
    {
      memberId: "m3",
      displayName: "Cy Spring",
      paymentRef: "BC-CY",
      memberStatus: "active",
      status: "charged_spring_unpaid",
      season: "spring",
      kind: "charged",
      paidInFall: false,
      ledgerEntryId: "led_cf3",
      clubFeeId: "cf_3",
      amountSek: 85,
      oweAmountSek: 85,
      note: "Club fee — Spring 2026/2027",
      recordedAt: "2027-01-10T10:00:00.000Z",
    },
    {
      memberId: "m4",
      displayName: "Di Uncharged",
      paymentRef: "BC-DI",
      memberStatus: "active",
      status: "not_charged",
      season: null,
      kind: null,
      paidInFall: false,
      ledgerEntryId: null,
      clubFeeId: null,
      amountSek: 0,
      oweAmountSek: 0,
      note: "",
      recordedAt: null,
    },
  ],
};

function stub(
  post: (path: string, body: unknown) => Response = () => json(201, {}),
  offersByMember: Record<string, unknown[]> = {
    m2: [offerDiscounted, offerRegular],
    m4: [offerRegular],
  },
  bulkPrice: () => number = () => 1200,
) {
  const calls: Call[] = [];
  configureApiClient({
    fetch: vi.fn((input: string, init?: RequestInit) => {
      const path = input.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const key = new Headers(init?.headers).get("Idempotency-Key");
      calls.push({ method, path, body, key });
      if (method === "GET" && path === "/admin/balances")
        return Promise.resolve(json(200, { members: [bo, cy, di] }));
      if (method === "GET" && path === "/admin/passes")
        return Promise.resolve(json(200, { passes: [] }));
      if (method === "GET" && path === "/admin/balances/m2")
        return Promise.resolve(json(200, detail));
      if (method === "GET" && path === "/admin/passes/assignable") {
        return Promise.resolve(json(200, { offers: offersByMember.m2 ?? [] }));
      }
      if (method === "GET" && path.startsWith("/admin/passes/assignable/")) {
        const seriesId = path.split("/").at(-1);
        const offer = seriesId === offerDiscounted.seriesId ? offerDiscounted : offerRegular;
        return Promise.resolve(
          json(200, {
            ...offer,
            members: [
              {
                memberId: bo.id,
                displayName: bo.displayName,
                paymentRef: bo.paymentRef,
                passPriceSek: 1000,
                clubFeeSek: 0,
                discounted: true,
                reason: null,
              },
              {
                memberId: di.id,
                displayName: di.displayName,
                paymentRef: di.paymentRef,
                passPriceSek: bulkPrice(),
                clubFeeSek: 85,
                discounted: false,
                reason: null,
              },
            ],
          }),
        );
      }
      if (method === "GET" && path.startsWith("/admin/passes/offers")) {
        const url = new URL(path, "http://localhost");
        const memberId = url.searchParams.get("memberId") ?? "";
        return Promise.resolve(json(200, { offers: offersByMember[memberId] ?? [] }));
      }
      if (method === "GET" && path.startsWith("/admin/club-fees"))
        return Promise.resolve(json(200, clubFeesData));
      return Promise.resolve(post(path, body));
    }),
  });
  return calls;
}

function renderWith(node: React.ReactNode, money = true, receipts = false) {
  render(
    <FeatureFlagsProvider flags={{ money, receipts }}>
      <ToastProvider>{node}</ToastProvider>
    </FeatureFlagsProvider>,
  );
}

beforeEach(() => {
  window.history.pushState({}, "", "/admin/money");
});
afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("admin money routes", () => {
  it("registers the balances, club fees, and member ledger pages", () => {
    const paths = registeredFrontendRoutes().map((r) => r.path);
    expect(paths).toContain("/admin/money");
    expect(paths).toContain("/admin/money/club-fees");
    expect(paths).toContain("/admin/money/members/:id");
  });
});

describe("balances page", () => {
  it("is hidden while the money flag is off", () => {
    stub();
    renderWith(<AdminBalances />, false);
    expect(screen.getByText(/not switched on yet/i)).toBeTruthy();
  });

  it("lists balances with owed and credit as words, and searches by name or payment reference", async () => {
    stub();
    renderWith(<AdminBalances />);
    const list = await screen.findByRole("list", { name: /balances/i });
    expect(screen.getByRole("link", { name: "Payment Claims" }).getAttribute("href")).toBe(
      "/admin/money/claims",
    );
    expect(screen.getByRole("link", { name: "Club Fees" }).getAttribute("href")).toBe(
      "/admin/money/club-fees",
    );
    expect(within(list).getByText("Bo Berg")).toBeTruthy();
    expect(within(list).getByText(/owes 240 kr/i)).toBeTruthy();
    expect(within(list).getByText(/credit 100 kr/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: "bc-cy" } });
    expect(within(list).queryByText("Bo Berg")).toBeNull();
    expect(within(list).getByText("Cy Dahl")).toBeTruthy();
  });

  it("filters to inactive members with a balance", async () => {
    stub();
    renderWith(<AdminBalances />);
    await screen.findByText("Bo Berg");
    fireEvent.click(screen.getByRole("radio", { name: /inactive with balance/i }));
    const list = screen.getByRole("list", { name: /balances/i });
    expect(within(list).queryByText("Bo Berg")).toBeNull();
    expect(within(list).getByText("Cy Dahl")).toBeTruthy();
  });

  it("lets admins pick one pass and review individual prices before assigning it to multiple members", async () => {
    const calls = stub(() => json(201, { assigned: 2, totalChargedSek: 2285 }));
    renderWith(<AdminBalances />);
    await screen.findByText("Bo Berg");
    fireEvent.click(screen.getByRole("button", { name: "Assign Passes" }));
    const dialog = screen.getByRole("dialog", { name: "Assign Passes" });
    fireEvent.change(await within(dialog).findByLabelText("Pass"), {
      target: { value: "ser_tue" },
    });
    const search = await within(dialog).findByLabelText("Search Members");
    expect(within(dialog).queryByRole("checkbox", { name: /Cy Dahl/ })).toBeNull();
    fireEvent.change(search, { target: { value: "BC-DI" } });
    await within(dialog).findByRole("checkbox", { name: /Di Ek/ });
    expect(within(dialog).queryByRole("checkbox", { name: /Bo Berg/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Di Ek/ }));
    fireEvent.change(search, { target: { value: "Bo" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Bo Berg/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Review 2 Passes" }));
    expect(await within(dialog).findByText("2 285 kr")).toBeTruthy();
    expect(within(dialog).getByText(/club fee 85 kr/i)).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Assign 2 Passes" }));
    expect(await screen.findByText("2 Passes Assigned")).toBeTruthy();
    const assignment = calls.find((c) => c.method === "POST");
    expect(assignment?.key).toBeTruthy();
    expect(assignment).toMatchObject({
      path: "/admin/passes/bulk",
      body: {
        seriesId: "ser_tue",
        eventsCovered: 8,
        assignments: [
          { memberId: "m2", passPriceSek: 1000, clubFeeSek: 0 },
          { memberId: "m4", passPriceSek: 1200, clubFeeSek: 85 },
        ],
      },
    });
  });

  it("requires a fresh review after the server stops a stale bulk assignment", async () => {
    let price = 1200;
    const calls = stub(
      () => {
        price = 1300;
        return json(409, { error: "pass_assignment_stale" });
      },
      undefined,
      () => price,
    );
    renderWith(<AdminBalances />);
    fireEvent.click(await screen.findByRole("button", { name: "Assign Passes" }));
    const dialog = screen.getByRole("dialog", { name: "Assign Passes" });
    fireEvent.change(await within(dialog).findByLabelText("Pass"), {
      target: { value: "ser_thu" },
    });
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Di Ek/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Review 1 Pass" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Assign 1 Pass" }));
    expect(await within(dialog).findByText(/No passes were assigned/)).toBeTruthy();
    const review = await within(dialog).findByRole("button", { name: "Review 1 Pass" });
    await waitFor(() => {
      expect(review.hasAttribute("disabled")).toBe(false);
    });
    expect(within(dialog).queryByRole("button", { name: "Assign 1 Pass" })).toBeNull();
    fireEvent.click(review);
    expect(
      await within(
        within(dialog).getByRole("list", { name: "Selected members and charges" }),
      ).findByText("1 385 kr"),
    ).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("shows all active pass holders (paid and unpaid) under Pass Holders and only shows Revoke Pass for unpaid passes", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/balances")
          return Promise.resolve(json(200, { members: [bo, cy, di] }));
        if (path === "/admin/payment-claims") return Promise.resolve(json(200, { claims: [] }));
        if (path === "/admin/passes") {
          return Promise.resolve(
            json(200, {
              passes: [
                {
                  id: "pas_paid",
                  memberId: "m4",
                  memberName: "Di Ek",
                  paymentRef: "BC-DI",
                  seriesId: "ser_thu",
                  seriesName: "Thursday XD",
                  termName: "Spring 2027",
                  priceCharged: 1200,
                  eventsCovered: 10,
                  purchasedAt: "2027-01-01T10:00:00.000Z",
                  chargeStatus: "paid",
                  unpaidSek: 0,
                  daysElapsed: 10,
                  revocable: false,
                },
                {
                  id: "pas_unpaid",
                  memberId: "m2",
                  memberName: "Bo Berg",
                  paymentRef: "BC-BO",
                  seriesId: "ser_mon",
                  seriesName: "Monday MD",
                  termName: "Spring 2027",
                  priceCharged: 900,
                  eventsCovered: 10,
                  purchasedAt: "2027-01-02T10:00:00.000Z",
                  chargeStatus: "unpaid",
                  unpaidSek: 900,
                  daysElapsed: 3,
                  revocable: true,
                },
              ],
            }),
          );
        }
        return Promise.resolve(json(200, {}));
      }),
    });

    renderWith(<AdminBalances />);
    await screen.findByText("Bo Berg");

    fireEvent.click(screen.getByRole("radio", { name: "Pass Holders" }));

    const list = await screen.findByRole("list", { name: "Pass Holders" });
    expect(within(list).getByText("Di Ek")).toBeTruthy();
    expect(within(list).getByText("Paid · 1200 kr")).toBeTruthy();
    expect(within(list).getByText("Bo Berg")).toBeTruthy();
    expect(within(list).getByText("Unpaid 900 kr")).toBeTruthy();
    expect(within(list).getAllByRole("button", { name: "Revoke Pass" })).toHaveLength(1);

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Thursday" } });
    expect(within(list).getByText("Di Ek")).toBeTruthy();
    expect(within(list).queryByText("Bo Berg")).toBeNull();
  });

  it("revokes an unpaid pass from AdminBalances Pass Holders with an object body", async () => {
    const calls: Call[] = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        const method = init?.method ?? "GET";
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        const key = new Headers(init?.headers).get("Idempotency-Key");
        calls.push({ method, path, body, key });
        if (path === "/admin/balances")
          return Promise.resolve(json(200, { members: [bo, cy, di] }));
        if (path === "/admin/payment-claims") return Promise.resolve(json(200, { claims: [] }));
        if (path === "/admin/passes") {
          return Promise.resolve(
            json(200, {
              passes: [
                {
                  id: "pas_unpaid",
                  memberId: "m2",
                  memberName: "Bo Berg",
                  paymentRef: "BC-BO",
                  seriesId: "ser_mon",
                  seriesName: "Monday MD",
                  termName: "Spring 2027",
                  priceCharged: 900,
                  eventsCovered: 10,
                  purchasedAt: "2027-01-02T10:00:00.000Z",
                  chargeStatus: "unpaid",
                  unpaidSek: 900,
                  daysElapsed: 3,
                  revocable: true,
                },
              ],
            }),
          );
        }
        if (path === "/admin/passes/pas_unpaid/revoke-preview") {
          return Promise.resolve(
            json(200, {
              unpaidSek: 900,
              reverseAmountSek: 900,
              waiverCoverSek: 0,
              overdueClosedCount: 0,
              affectedOpenSessions: [],
              retroChargedSessions: [],
              totalRetroChargeSek: 0,
            }),
          );
        }
        return Promise.resolve(json(200, { pass: { id: "pas_unpaid", status: "revoked" } }));
      }),
    });

    renderWith(<AdminBalances />);
    await screen.findByText("Bo Berg");
    fireEvent.click(screen.getByRole("radio", { name: "Pass Holders" }));

    const list = await screen.findByRole("list", { name: "Pass Holders" });
    fireEvent.click(within(list).getByRole("button", { name: "Revoke Pass" }));
    const dialog = await screen.findByRole("dialog", { name: /revoke pass\?/i });
    const confirmBtn = within(dialog).getByRole("button", { name: /confirm revocation/i });
    await waitFor(() => {
      expect(confirmBtn.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.method === "GET" && c.path === "/admin/passes/pas_unpaid/revoke-preview",
        ),
      ).toBe(true);
      const revokeCall = calls.find(
        (c) => c.method === "POST" && c.path === "/admin/passes/pas_unpaid/revoke",
      );
      expect(revokeCall).toBeTruthy();
      expect(revokeCall?.body).toEqual({});
      expect(revokeCall?.key).toBeTruthy();
    });
  });
});

describe("member ledger page", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/admin/money/members/m2");
  });

  it("records a payment with whole kronor and an Idempotency-Key, reusing the key on a retry", async () => {
    let attempts = 0;
    const calls = stub(() => {
      attempts += 1;
      return attempts === 1
        ? json(409, { error: "idempotency_key_in_progress" })
        : json(201, { entryId: "led_p", balanceSek: 90 });
    });
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });
    expect(screen.getByText(/owes 240 kr/i)).toBeTruthy();
    expect(screen.getByText(/Thursday XD/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /record payment/i }));
    const amount = screen.getByLabelText(/amount/i);
    fireEvent.change(amount, { target: { value: "150" } });
    fireEvent.click(screen.getByRole("button", { name: /save payment/i }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });
    fireEvent.click(screen.getByRole("button", { name: /save payment/i }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    });

    const posts = calls.filter((c) => c.method === "POST");
    expect(posts[0]).toMatchObject({
      path: "/admin/payments",
      body: { memberId: "m2", amountSek: 150 },
    });
    expect(posts[0]?.key).toBeTruthy();
    expect(posts[1]?.key).toBe(posts[0]?.key);
  });

  it("refuses a fractional amount before calling the API", async () => {
    const calls = stub();
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });
    fireEvent.click(screen.getByRole("button", { name: /record payment/i }));
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "12.5" } });
    fireEvent.click(screen.getByRole("button", { name: /save payment/i }));
    expect(await screen.findByText(/whole kronor/i)).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("waives a charge with a required reason", async () => {
    const calls = stub(() => json(201, { entryId: "led_w", balanceSek: 120 }));
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });

    const [firstWaive] = screen.getAllByRole("button", { name: /waive/i });
    if (!firstWaive) throw new Error("no waive button");
    fireEvent.click(firstWaive);
    fireEvent.click(screen.getByRole("button", { name: /confirm waiver/i }));
    expect(await screen.findByText(/reason is required/i)).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: "Injured" } });
    fireEvent.click(screen.getByRole("button", { name: /confirm waiver/i }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      path: "/admin/adjustments",
      body: { type: "waiver", entryId: "led_c1", note: "Injured" },
    });
  });

  it("explains the self-ledger guard in plain words", async () => {
    stub(() => json(403, { error: "self_ledger_blocked" }));
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });
    fireEvent.click(screen.getByRole("button", { name: /record payment/i }));
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /save payment/i }));
    expect(await screen.findByText(/another admin must record it/i)).toBeTruthy();
  });

  it("uses a fresh Idempotency-Key after a definite refusal, so the corrected retry is not a replay", async () => {
    let attempts = 0;
    const calls = stub(() => {
      attempts += 1;
      return attempts === 1
        ? json(404, { error: "member_not_found" })
        : json(201, { entryId: "led_p", balanceSek: 0 });
    });
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });
    fireEvent.click(screen.getByRole("button", { name: /record payment/i }));
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /save payment/i }));
    expect(await screen.findByText(/no longer exists/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /save payment/i }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    });
    const [first, second] = calls.filter((c) => c.method === "POST");
    expect(second?.key).toBeTruthy();
    expect(second?.key).not.toBe(first?.key);
  });

  it("assigns a pass from the member ledger, showing returning rate, disabling owned/sold-out, and reloading", async () => {
    const ownedOffer = { ...offerRegular, alreadyOwned: true };
    const soldOutOffer = {
      ...offerRegular,
      seriesId: "ser_wed",
      seriesName: "Wednesday Open",
      seatsRemaining: 0,
    };
    const calls = stub(() => json(201, { pass: { id: "pas_2" }, upgradedRsvps: 1 }), {
      m2: [ownedOffer, soldOutOffer, offerDiscounted],
    });
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });

    fireEvent.click(screen.getByRole("button", { name: /assign pass/i }));
    const dialog = screen.getByRole("dialog", { name: /assign pass to Bo Berg/i });

    await within(dialog).findByText(/Tuesday MD · Spring 2027/);
    expect(within(dialog).getByText(/1000 kr \(returning rate\)/)).toBeTruthy();
    expect(within(dialog).getByText(/8 of 10 sessions · 3 of 10 seats left/)).toBeTruthy();
    expect(within(dialog).getByText("Already Holds Pass")).toBeTruthy();
    expect(within(dialog).getByText("Sold Out")).toBeTruthy();
    expect(dialog.querySelector(".bcq-sheet__footer button[type='submit']")).toBeTruthy();
    expect(within(dialog).queryByLabelText(/price|amount/i)).toBeNull();

    const radios = within(dialog).getAllByRole<HTMLInputElement>("radio");
    expect(radios[0]?.disabled).toBe(true);
    expect(radios[1]?.disabled).toBe(true);
    expect(radios[2]?.disabled).toBe(false);
    expect(radios[2]?.checked).toBe(true);

    fireEvent.click(within(dialog).getByRole("button", { name: /assign pass \(1000 kr\)/i }));

    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });
    const post = calls.find((c) => c.method === "POST");
    expect(post).toMatchObject({
      path: "/admin/passes",
      body: { memberId: "m2", seriesId: "ser_tue" },
    });
    expect(post?.key).toBeTruthy();
    expect(await screen.findByText("Assigned pass to Bo Berg.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(calls.filter((c) => c.method === "GET" && c.path === "/admin/balances/m2")).toHaveLength(
      2,
    );
  });

  it("shows empty state when no pass offers are open and handles already_has_pass errors", async () => {
    const emptyCalls = stub(() => json(201, {}), { m2: [] });
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });

    fireEvent.click(screen.getByRole("button", { name: /assign pass/i }));
    const emptyDialog = screen.getByRole("dialog", { name: /assign pass to Bo Berg/i });
    await within(emptyDialog).findByText("No passes available");
    expect(
      within(emptyDialog).getByRole<HTMLButtonElement>("button", {
        name: /^assign pass$/i,
      }).disabled,
    ).toBe(true);
    expect(emptyCalls.filter((c) => c.method === "POST")).toHaveLength(0);

    cleanup();
    const revokeCalls: Call[] = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        const method = init?.method ?? "GET";
        const body: unknown = init?.body ? JSON.parse(init.body as string) : null;
        const headers = new Headers(init?.headers);
        revokeCalls.push({ method, path, body, key: headers.get("Idempotency-Key") });
        if (method === "GET" && path === "/admin/balances/m2") {
          return Promise.resolve(
            json(200, {
              member: { id: "m2", displayName: "Bo Berg", paymentRef: "BC-BO", status: "active" },
              balanceSek: 900,
              owedSek: 900,
              creditSek: 0,
              items: [
                {
                  id: "led_pas",
                  kind: "charge",
                  reason: "pass",
                  amountSek: 900,
                  status: "unpaid",
                  allocatedSek: 0,
                  outstandingSek: 900,
                  note: "Monday MD — Spring 2027",
                  createdAt: "2027-01-01T10:00:00.000Z",
                  reversesEntryId: null,
                  eventTitle: null,
                  eventStartsAt: null,
                  passId: "pas_1",
                  passRevocable: true,
                  waivable: true,
                  reversible: false,
                },
              ],
            }),
          );
        }
        if (method === "GET" && path === "/admin/passes/pas_1/revoke-preview") {
          return Promise.resolve(
            json(200, {
              unpaidSek: 900,
              reverseAmountSek: 900,
              waiverCoverSek: 0,
              overdueClosedCount: 0,
              affectedOpenSessions: [],
              retroChargedSessions: [],
              totalRetroChargeSek: 0,
            }),
          );
        }
        return Promise.resolve(json(200, { pass: { id: "pas_1", status: "revoked" } }));
      }),
    });
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });
    expect(screen.queryByRole("button", { name: /reverse/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /revoke pass/i }));
    const revokeConfirm = await screen.findByRole("dialog", { name: "Revoke Pass?" });
    const confirmBtn = within(revokeConfirm).getByRole("button", { name: "Confirm Revocation" });
    await waitFor(() => {
      expect(confirmBtn.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(
        revokeCalls.some(
          (c) => c.method === "GET" && c.path === "/admin/passes/pas_1/revoke-preview",
        ),
      ).toBe(true);
      expect(
        revokeCalls.some((c) => c.method === "POST" && c.path === "/admin/passes/pas_1/revoke"),
      ).toBe(true);
    });
    expect(await screen.findByText("Revoked Bo Berg's pass.")).toBeTruthy();

    cleanup();
    let attempts = 0;
    const errorCalls = stub(() => {
      attempts += 1;
      return attempts === 1
        ? json(409, { error: "already_has_pass" })
        : json(201, { pass: { id: "pas_3" }, upgradedRsvps: 0 });
    });
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });

    fireEvent.click(screen.getByRole("button", { name: /assign pass/i }));
    const dialog = screen.getByRole("dialog", { name: "Assign Pass to Bo Berg" });
    await within(dialog).findByText(/Tuesday MD · Spring 2027/);

    fireEvent.click(within(dialog).getByRole("button", { name: /assign pass \(1000 kr\)/i }));
    expect(
      await within(dialog).findByText(/already holds an active pass for that series/i),
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /assign pass \(1000 kr\)/i }));
    await waitFor(() => {
      expect(errorCalls.filter((c) => c.method === "POST")).toHaveLength(2);
    });
    const [first, second] = errorCalls.filter((c) => c.method === "POST");
    expect(first?.key).toBeTruthy();
    expect(second?.key).toBeTruthy();
    expect(second?.key).not.toBe(first?.key);
  });

  it("surfaces Unpaid entries above Ledger History, formats Club Fee and dates, copies ref, and confirms Reverse", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/balances/m2") {
          return Promise.resolve(
            json(200, {
              member: { id: "m2", displayName: "Bo Berg", paymentRef: "BC-BO", status: "active" },
              balanceSek: 85,
              owedSek: 85,
              creditSek: 0,
              items: [
                {
                  id: "led_rev_orig",
                  kind: "charge",
                  reason: "club_fee",
                  amountSek: 160,
                  status: "reversed",
                  allocatedSek: 0,
                  outstandingSek: 0,
                  note: "Club fee — Fall 2026/2027",
                  createdAt: "2026-11-28T10:00:00.000Z",
                  reversesEntryId: null,
                  eventTitle: null,
                  eventStartsAt: null,
                  waivable: false,
                  reversible: false,
                },
                {
                  id: "led_rev_adj",
                  kind: "reversal",
                  reason: "club_fee",
                  amountSek: -160,
                  status: "reversal",
                  allocatedSek: 0,
                  outstandingSek: 0,
                  note: "Test",
                  createdAt: "2026-11-28T10:05:00.000Z",
                  reversesEntryId: "led_rev_orig",
                  eventTitle: null,
                  eventStartsAt: null,
                  waivable: false,
                  reversible: false,
                },
                {
                  id: "led_unpaid_fee",
                  kind: "charge",
                  reason: "club_fee",
                  amountSek: 85,
                  status: "unpaid",
                  allocatedSek: 0,
                  outstandingSek: 85,
                  note: "Club fee — Spring 2026/2027",
                  createdAt: "2026-11-28T11:00:00.000Z",
                  reversesEntryId: null,
                  eventTitle: null,
                  eventStartsAt: null,
                  waivable: true,
                  reversible: true,
                },
              ],
            }),
          );
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      }),
    });

    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });

    const unpaidHeading = screen.getByRole("heading", { name: "Unpaid (1)" });
    const historyHeading = screen.getByRole("heading", { name: "Ledger History (2)" });
    expect(
      unpaidHeading.compareDocumentPosition(historyHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(screen.getByText("Club Fee · 85 kr")).toBeTruthy();
    const reversalHeading = screen.getByText("Club Fee · -160 kr");
    const reversedHeading = screen.getByText("Club Fee · 160 kr");
    expect(
      reversalHeading.compareDocumentPosition(reversedHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("28 Nov 2026 · 85 kr left · Spring 2026/2027")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy payment reference BC-BO" }));
    expect(writeText).toHaveBeenCalledWith("BC-BO");
    expect(await screen.findByText("Copied")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reverse Club Fee · 85 kr" }));
    const reverseSheet = await screen.findByRole("dialog", { name: "Reverse Club Fee · 85 kr" });
    expect(
      within(reverseSheet).getByText("Reverse Club Fee · 85 kr — Spring 2026/2027 for Bo Berg?"),
    ).toBeTruthy();
    fireEvent.click(within(reverseSheet).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("hides Pending Claims and Record Payment guardrail when pendingClaims is omitted or empty", async () => {
    stub();
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });

    expect(screen.queryByRole("heading", { name: /pending claims/i })).toBeNull();
    expect(screen.queryByRole("list", { name: /pending payment claims/i })).toBeNull();
    expect(screen.queryByText(/not included in balance until confirmed/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /record payment/i }));
    const dialog = await screen.findByRole("dialog", { name: /record payment for Bo Berg/i });
    expect(within(dialog).queryByRole("note")).toBeNull();
  });

  it("renders Pending Claims above Unpaid, confirms with idempotency retry and overpayment warning, and reloads", async () => {
    const claimWithNote = {
      id: "clm_1",
      memberId: "m2",
      amountSek: 300,
      paidOn: "2027-02-20",
      note: "Swish",
      status: "pending" as const,
      isOwn: false,
    };
    const claimNoNote = {
      id: "clm_2",
      memberId: "m2",
      amountSek: 100,
      paidOn: "2027-02-21",
      note: null,
      status: "pending" as const,
      isOwn: false,
    };
    let pending = [claimWithNote, claimNoNote];
    let confirmAttempts = 0;
    const calls: Call[] = [];

    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        const method = init?.method ?? "GET";
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        const key = new Headers(init?.headers).get("Idempotency-Key");
        calls.push({ method, path, body, key });
        if (method === "GET" && path === "/admin/balances/m2") {
          return Promise.resolve(json(200, { ...detail, pendingClaims: pending }));
        }
        if (method === "POST" && path === "/admin/payment-claims/clm_1/confirm") {
          confirmAttempts += 1;
          if (confirmAttempts === 1) {
            return Promise.resolve(json(409, { error: "idempotency_key_in_progress" }));
          }
          pending = [claimNoNote];
          return Promise.resolve(
            json(200, {
              claimId: "clm_1",
              status: "confirmed",
              entryId: "led_claim:clm_1",
              warning: "claim_exceeds_balance",
            }),
          );
        }
        return Promise.resolve(json(500, { error: "unexpected" }));
      }),
    });

    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });

    const pendingHeading = screen.getByRole("heading", { name: "Pending Claims (2)" });
    const unpaidHeading = screen.getByRole("heading", { name: "Unpaid (2)" });
    expect(
      pendingHeading.compareDocumentPosition(unpaidHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      screen.getByText("Reported by member — not included in balance until confirmed."),
    ).toBeTruthy();

    const list = screen.getByRole("list", { name: "Pending payment claims" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("Payment Claim · 300 kr")).toBeTruthy();
    expect(rows[0]!.querySelector(".bcq-ledger-card__meta")?.textContent).toBe(
      "Paid 20 Feb 2027 · Swish",
    );
    expect(within(rows[0]!).getByText("Pending")).toBeTruthy();
    expect(within(rows[1]!).getByText("Payment Claim · 100 kr")).toBeTruthy();
    expect(rows[1]!.querySelector(".bcq-ledger-card__meta")?.textContent).toBe("Paid 21 Feb 2027");

    const confirmBtn = screen.getByRole("button", { name: "Confirm Bo Berg 300 kr" });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });
    expect(await screen.findByText(/still saving the first attempt/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirm Bo Berg 300 kr" }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    });

    const posts = calls.filter((c) => c.method === "POST");
    expect(posts[0]).toMatchObject({
      path: "/admin/payment-claims/clm_1/confirm",
      body: {},
    });
    expect(posts[0]?.key).toBeTruthy();
    expect(posts[1]?.key).toBe(posts[0]?.key);
    expect(
      await screen.findByText("Payment confirmed (300 kr) — exceeds balance, credit created."),
    ).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Pending Claims (1)" })).toBeTruthy();
    });
    expect(calls.filter((c) => c.method === "GET" && c.path === "/admin/balances/m2")).toHaveLength(
      2,
    );
  });

  it("rejects a pending claim from the member ledger with required reason and reloads", async () => {
    let pending = [
      {
        id: "clm_rej",
        memberId: "m2",
        amountSek: 240,
        paidOn: "2027-02-20",
        note: "Swish",
        status: "pending" as const,
        isOwn: false,
      },
    ];
    const calls: Call[] = [];

    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        const method = init?.method ?? "GET";
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        const key = new Headers(init?.headers).get("Idempotency-Key");
        calls.push({ method, path, body, key });
        if (method === "GET" && path === "/admin/balances/m2") {
          return Promise.resolve(json(200, { ...detail, pendingClaims: pending }));
        }
        if (method === "POST" && path === "/admin/payment-claims/clm_rej/reject") {
          pending = [];
          return Promise.resolve(json(200, { claimId: "clm_rej", status: "rejected" }));
        }
        return Promise.resolve(json(500, { error: "unexpected" }));
      }),
    });

    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Pending Claims (1)" });

    fireEvent.click(screen.getByRole("button", { name: "Reject Bo Berg 240 kr" }));
    const dialog = await screen.findByRole("dialog", { name: "Reject Bo Berg's Claim" });

    fireEvent.change(within(dialog).getByLabelText(/reason/i), { target: { value: "   " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Reject Claim" }));
    expect(await within(dialog).findByText("A reason is required.")).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText(/reason/i), {
      target: { value: "Transfer not received" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Reject Claim" }));

    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });
    const post = calls.find((c) => c.method === "POST");
    expect(post).toMatchObject({
      path: "/admin/payment-claims/clm_rej/reject",
      body: { reason: "Transfer not received" },
    });
    expect(post?.key).toBeTruthy();
    expect(await screen.findByText("Claim rejected")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: /pending claims/i })).toBeNull();
    });
  });

  it("shows Your Claim badge, hint, and disables Confirm and Reject for own pending claims", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/balances/m2") {
          return Promise.resolve(
            json(200, {
              ...detail,
              pendingClaims: [
                {
                  id: "clm_own",
                  memberId: "m2",
                  amountSek: 120,
                  paidOn: "2027-02-22",
                  note: null,
                  status: "pending",
                  isOwn: true,
                },
              ],
            }),
          );
        }
        return Promise.resolve(json(500, { error: "unexpected" }));
      }),
    });

    renderWith(<AdminMemberLedger />);
    const list = await screen.findByRole("list", { name: "Pending payment claims" });
    expect(within(list).getByText("Your Claim")).toBeTruthy();
    expect(
      within(list).getByText("Another admin must confirm or reject your own claim."),
    ).toBeTruthy();
    expect(
      within(list).getByRole<HTMLButtonElement>("button", { name: "Confirm Bo Berg 120 kr" })
        .disabled,
    ).toBe(true);
    expect(
      within(list).getByRole<HTMLButtonElement>("button", { name: "Reject Bo Berg 120 kr" })
        .disabled,
    ).toBe(true);
  });

  it("shows soft guardrail only in Record Payment when pending claims exist without blocking submission", async () => {
    const calls: Call[] = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        const method = init?.method ?? "GET";
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        const key = new Headers(init?.headers).get("Idempotency-Key");
        calls.push({ method, path, body, key });
        if (method === "GET" && path === "/admin/balances/m2") {
          return Promise.resolve(
            json(200, {
              ...detail,
              pendingClaims: [
                {
                  id: "clm_a",
                  memberId: "m2",
                  amountSek: 240,
                  paidOn: "2027-02-20",
                  note: "Swish",
                  status: "pending",
                  isOwn: false,
                },
              ],
            }),
          );
        }
        if (method === "POST" && path === "/admin/payments") {
          return Promise.resolve(json(201, { entryId: "led_p", balanceSek: 140 }));
        }
        return Promise.resolve(json(500, { error: "unexpected" }));
      }),
    });

    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Pending Claims (1)" });

    // Add Charge must NOT show the guardrail.
    fireEvent.click(screen.getByRole("button", { name: /add charge/i }));
    const chargeDialog = await screen.findByRole("dialog", { name: /add a charge for Bo Berg/i });
    expect(within(chargeDialog).queryByRole("note")).toBeNull();
    fireEvent.click(within(chargeDialog).getByRole("button", { name: /close/i }));

    // Write Off must NOT show the guardrail.
    fireEvent.click(screen.getByRole("button", { name: /write off/i }));
    const writeoffDialog = await screen.findByRole("dialog", {
      name: /write off an amount for Bo Berg/i,
    });
    expect(within(writeoffDialog).queryByRole("note")).toBeNull();
    fireEvent.click(within(writeoffDialog).getByRole("button", { name: /close/i }));

    // Record Payment MUST show the guardrail and still allow submitting a payment.
    fireEvent.click(screen.getByRole("button", { name: /record payment/i }));
    const payDialog = await screen.findByRole("dialog", { name: /record payment for Bo Berg/i });
    const notice = within(payDialog).getByRole("note");
    expect(notice.textContent).toBe(
      "Pending claim of 240 kr on file — confirm it instead if this is the same payment.",
    );

    fireEvent.change(within(payDialog).getByLabelText(/amount/i), { target: { value: "100" } });
    fireEvent.click(within(payDialog).getByRole("button", { name: /save payment/i }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.path === "/admin/payments")).toBe(true);
    });
  });

  it("summarizes multiple pending claims in the Record Payment guardrail", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/balances/m2") {
          return Promise.resolve(
            json(200, {
              ...detail,
              pendingClaims: [
                {
                  id: "clm_a",
                  memberId: "m2",
                  amountSek: 240,
                  paidOn: "2027-02-20",
                  note: null,
                  status: "pending",
                  isOwn: false,
                },
                {
                  id: "clm_b",
                  memberId: "m2",
                  amountSek: 100,
                  paidOn: "2027-02-21",
                  note: null,
                  status: "pending",
                  isOwn: false,
                },
              ],
            }),
          );
        }
        return Promise.resolve(json(500, { error: "unexpected" }));
      }),
    });

    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Pending Claims (2)" });
    fireEvent.click(screen.getByRole("button", { name: /record payment/i }));
    const payDialog = await screen.findByRole("dialog", { name: /record payment for Bo Berg/i });
    expect(within(payDialog).getByRole("note").textContent).toBe(
      "2 pending claims (340 kr total) on file — confirm them instead if this is the same payment.",
    );
  });
});

describe("club fees page", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/admin/money/club-fees");
  });

  it("filters Paid in Fall members and displays parallel filter counts", async () => {
    stub();
    renderWith(<AdminClubFees />);
    const list = await screen.findByRole("list", { name: /club fee members/i });
    expect(screen.getByRole("heading", { name: "Club Fees" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /All \(/ }).getAttribute("checked")).not.toBeNull();
    expect(screen.getByRole("radio", { name: /Paid in Spring \(/ })).toBeTruthy();
    expect(within(list).getByText("Ada Fall")).toBeTruthy();
    expect(within(list).getByText("Bo External")).toBeTruthy();
    expect(within(list).getByText("Cy Spring")).toBeTruthy();
    expect(within(list).getByText("Di Uncharged")).toBeTruthy();
    expect(within(list).getByText("Paid Externally")).toBeTruthy();
    expect(within(list).getByText("Not Charged")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: /Paid in Fall/ }));
    expect(within(list).getByText("Ada Fall")).toBeTruthy();
    expect(within(list).getByText("Bo External")).toBeTruthy();
    expect(within(list).queryByText("Cy Spring")).toBeNull();
    expect(within(list).queryByText("Di Uncharged")).toBeNull();
  });

  it("offers both dated fees together without a one-tap Fall charge", async () => {
    const calls = stub(() => json(200, { chargedCount: 1, skippedCount: 0 }));
    renderWith(<AdminClubFees />);
    const list = await screen.findByRole("list", { name: /club fee members/i });
    expect(
      screen.getByRole("option", { name: "Fall 2026 – Spring 2027", selected: true }),
    ).toBeTruthy();
    expect(within(list).queryByRole("button", { name: /Charge Fall/ })).toBeNull();
    expect(within(list).queryByRole("button", { name: "Fall 2026 Paid Elsewhere" })).toBeNull();

    fireEvent.click(within(list).getByRole("checkbox", { name: "Select Ada Fall" }));
    fireEvent.click(within(list).getByRole("button", { name: "More actions for Di Uncharged" }));
    const sheet = await screen.findByRole("dialog", { name: "Member Club Fee Actions" });
    expect(within(sheet).getByRole("button", { name: "Charge Fall 2026 (160 kr)" })).toBeTruthy();
    expect(within(sheet).getByRole("button", { name: "Charge Spring 2027 (85 kr)" })).toBeTruthy();
    expect(within(sheet).getByRole("button", { name: "Fall 2026 Paid Elsewhere" })).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Charge Fall 2026 (160 kr)" }));
    const confirm = screen.getByRole("dialog", { name: "Charge Fall 2026 Fee?" });
    expect(within(confirm).getByText(/160 kr for Di Uncharged/)).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.click(within(confirm).getByRole("button", { name: "Confirm Charge" }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === "POST")).toMatchObject({
        path: "/admin/club-fees/charge",
        body: { clubYear: 2026, season: "fall", memberIds: ["m4"] },
      });
    });
  });

  it("confirms bulk Spring charge via Select Not Charged -> Bulk Actions and marks selected paid externally", async () => {
    const calls = stub((path) => {
      if (path === "/admin/club-fees/charge") {
        return json(200, { chargedCount: 1, skippedCount: 3, chargedMemberIds: ["m4"] });
      }
      if (path === "/admin/club-fees/mark-external-fall") {
        return json(200, { markedCount: 1, skippedCount: 0 });
      }
      return json(200, {});
    });
    renderWith(<AdminClubFees />);
    await screen.findByRole("list", { name: /club fee members/i });
    expect(screen.queryByRole("button", { name: "Charge All" })).toBeNull();

    // Select not charged -> selects Di Uncharged (m4), then open Bulk Actions -> Mark Paid Externally.
    fireEvent.click(screen.getByRole("button", { name: /Select Not Charged/ }));
    fireEvent.click(screen.getByRole("button", { name: "Bulk Actions" }));
    const bulkSheet = await screen.findByRole("dialog", { name: /Selected \(1 Member\)/ });
    fireEvent.click(within(bulkSheet).getByRole("button", { name: "Fall 2026 Paid Elsewhere" }));

    await waitFor(() => {
      expect(calls.some((c) => c.path === "/admin/club-fees/mark-external-fall")).toBe(true);
    });
    expect(calls.find((c) => c.path === "/admin/club-fees/mark-external-fall")).toMatchObject({
      method: "POST",
      body: { clubYear: 2026, memberIds: ["m4"] },
    });

    // Clear selection happened on reload; select Di Uncharged again -> Bulk Actions -> Charge Spring -> ConfirmDialog.
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Selected actions" })).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: /Select Not Charged/ }));
    fireEvent.click(screen.getByRole("button", { name: "Bulk Actions" }));
    const bulkSheet2 = await screen.findByRole("dialog", { name: /Selected \(1 Member\)/ });
    fireEvent.click(within(bulkSheet2).getByRole("button", { name: "Charge Spring 2027 (85 kr)" }));
    const confirm = await screen.findByRole("dialog", {
      name: "Charge Spring 2027 Fee?",
    });
    expect(
      within(confirm).getByText(/85 kr for 1 selected member.*skipped automatically/i),
    ).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Confirm Charge" }));

    await waitFor(() => {
      expect(calls.some((c) => c.path === "/admin/club-fees/charge")).toBe(true);
    });
    expect(calls.find((c) => c.path === "/admin/club-fees/charge")).toMatchObject({
      method: "POST",
      body: { clubYear: 2026, season: "spring", memberIds: ["m4"] },
    });
  });

  it("confirms before clearing external mark via overflow menu", async () => {
    const calls = stub(() => json(200, {}));
    renderWith(<AdminClubFees />);
    const list = await screen.findByRole("list", { name: /club fee members/i });
    fireEvent.click(within(list).getByRole("button", { name: "More actions for Bo External" }));
    const sheet = await screen.findByRole("dialog", { name: "Member Club Fee Actions" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Clear External Mark" }));
    const confirm = await screen.findByRole("dialog", { name: "Clear External Mark?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Clear Mark" }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/clear"))).toBe(true);
    });
  });
});

describe("receipts entry points (S12.7)", () => {
  const samplePeriods = {
    periods: [
      {
        ref: { kind: "calendar_year", key: "2027" },
        label: "2027",
        availableCount: 1,
        availableSek: 120,
        alreadyOnReceipts: [],
        excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
      },
    ],
  };
  const samplePreview = {
    ref: { kind: "calendar_year", key: "2027" },
    periodLabel: "Kalenderår 2027",
    lines: [
      {
        description: "Terminsavgift för badmintonspel, 2027",
        unitPriceSek: 120,
        quantity: 1,
        sumSek: 120,
      },
    ],
    totalSek: 120,
    previewHash: "hash_1",
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
    payerDefaults: { name: "Bo Berg" },
  };

  beforeEach(() => {
    installMemoryStorage();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("hides the Receipts nav pill on AdminBalances and does not fetch when receipts flag is off", async () => {
    const calls = stub();
    renderWith(<AdminBalances />, true, false);
    await screen.findByRole("list", { name: /balances/i });
    expect(screen.queryByRole("link", { name: /receipts/i })).toBeNull();
    expect(calls.some((c) => c.path.startsWith("/admin/receipts"))).toBe(false);
  });

  it("shows the Receipts nav pill with a soft-red needs-review count badge when flag is on", async () => {
    const calls: Call[] = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        calls.push({ method: init?.method ?? "GET", path, body: undefined, key: null });
        if (path === "/admin/balances") return Promise.resolve(json(200, { members: [bo] }));
        if (path === "/admin/passes") return Promise.resolve(json(200, { passes: [] }));
        if (path === "/admin/payment-claims") return Promise.resolve(json(200, { claims: [] }));
        if (path === "/admin/receipts?status=needs_review")
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 3 }));
        return Promise.resolve(json(404, { error: "not_found" }));
      }),
    });
    renderWith(<AdminBalances />, true, true);
    const link = await screen.findByRole("link", { name: /receipts/i });
    expect(link.getAttribute("href")).toBe("/admin/money/receipts");
    expect(link.textContent).toContain("3");
    const badge = link.querySelector(".bcq-money-action-pill__badge--danger");
    expect(badge?.textContent).toBe("3");
    expect(calls.some((c) => c.path === "/admin/receipts?status=needs_review")).toBe(true);
  });

  it("omits the badge on AdminBalances when needsReviewCount is 0", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/balances") return Promise.resolve(json(200, { members: [bo] }));
        if (path === "/admin/passes") return Promise.resolve(json(200, { passes: [] }));
        if (path === "/admin/payment-claims") return Promise.resolve(json(200, { claims: [] }));
        if (path === "/admin/receipts?status=needs_review")
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        return Promise.resolve(json(404, { error: "not_found" }));
      }),
    });
    renderWith(<AdminBalances />, true, true);
    const link = await screen.findByRole("link", { name: /receipts/i });
    expect(link.querySelector(".bcq-money-action-pill__badge--danger")).toBeNull();
  });

  it("hides the Issue Receipt button on AdminMemberLedger when receipts flag is off", async () => {
    window.history.pushState({}, "", "/admin/money/members/m2");
    stub();
    renderWith(<AdminMemberLedger />, true, false);
    await screen.findByRole("heading", { name: "Bo Berg" });
    expect(screen.queryByRole("button", { name: "Issue Receipt" })).toBeNull();
  });

  it("opens IssueForMemberSheet from AdminMemberLedger and ignores remembered payer localStorage", async () => {
    window.history.pushState({}, "", "/admin/money/members/m2");
    window.localStorage.setItem(
      "bcq.receipt-payer.v1",
      JSON.stringify({ address: "Admin St 1", personnummer: "19900101-1234" }),
    );
    const calls: Call[] = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        calls.push({ method: init?.method ?? "GET", path, body: undefined, key: null });
        if (path === "/admin/balances/m2") return Promise.resolve(json(200, detail));
        if (path === "/admin/members/m2/receipts/periods")
          return Promise.resolve(json(200, samplePeriods));
        if (path === "/admin/members/m2/receipts/preview?kind=calendar_year&key=2027")
          return Promise.resolve(json(200, samplePreview));
        return Promise.resolve(json(404, { error: "not_found" }));
      }),
    });

    renderWith(<AdminMemberLedger />, true, true);
    await screen.findByRole("heading", { name: "Bo Berg" });
    const receiptBtn = screen.getByRole("button", { name: "Issue Receipt" });
    expect(receiptBtn.className).toContain("bcq-ledger-action-btn--span");

    fireEvent.click(receiptBtn);
    const periodDialog = await screen.findByRole("dialog", { name: "Receipt for Bo Berg" });
    await within(periodDialog).findByRole("button", { name: /2027/ });
    expect(calls.some((c) => c.path === "/admin/members/m2/receipts/periods")).toBe(true);

    fireEvent.click(within(periodDialog).getByRole("button", { name: /2027/ }));
    const issueDialog = await screen.findByRole("dialog", { name: "Receipt for 2027" });
    const address = within(issueDialog).getByLabelText<HTMLTextAreaElement>(/address/i);
    const pnr = within(issueDialog).getByLabelText<HTMLInputElement>(/personnummer/i);
    expect(address.value).toBe("");
    expect(pnr.value).toBe("");
    expect(within(issueDialog).queryByRole("switch", { name: /remember/i })).toBeNull();
  });

  it("S15.2: shows Invite-Only chip and pass access disclosure on restricted offers in AssignPassSheet", async () => {
    const restrictedOffer = {
      ...offerRegular,
      seriesId: "ser_rest",
      seriesName: "Invite-Only Doubles",
      accessMode: "restricted" as const,
    };
    stub(undefined, { m2: [restrictedOffer] });
    window.history.pushState({}, "", "/admin/money/members/m2");
    renderWith(<AdminMemberLedger />);
    await screen.findByRole("heading", { name: "Bo Berg" });

    fireEvent.click(screen.getByRole("button", { name: /assign pass/i }));
    const dialog = screen.getByRole("dialog", { name: /assign pass/i });

    expect(await within(dialog).findByText("Invite-Only")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "Granting this pass also gives Bo Berg access to this invite-only series while the pass is active.",
      ),
    ).toBeTruthy();
  });
});
