import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import { ToastProvider } from "../../../components/ui/Toast";
import { FeatureFlagsProvider } from "../../../lib/flags";
import { AdminBalances } from "../../admin/money/AdminBalances";
import { registeredFrontendRoutes } from "../../registry";
import { PassesPage } from "./PassesPage";

const offer1 = {
  seriesId: "ser_1",
  seriesName: "Thursday XD",
  termId: "t1",
  termName: "Spring 2027",
  format: "Mixed Doubles",
  weekday: 4,
  startTime: "19:00",
  durationMin: 90,
  location: "Hall A",
  passPrice: 1800,
  priceSek: 900,
  remainingEvents: 6,
  totalEvents: 12,
  passCap: 16,
  passesSold: 10,
  seatsRemaining: 6,
  alreadyOwned: false,
  termsNotice: "Covers up to 6 sessions; no refunds; cancelled nights not compensated.",
};

const ownedPass = {
  id: "pas_owned",
  seriesId: "ser_2",
  seriesName: "Sunday Mixed",
  termName: "Spring 2027",
  termStatus: "open_for_passes",
  priceCharged: 1200,
  eventsCovered: 10,
  status: "active" as const,
  purchasedAt: "2027-01-10T10:00:00.000Z",
  revokedAt: null,
};

const revocableAdminPass = {
  id: "pas_rev",
  memberId: "m2",
  memberName: "Bo Berg",
  paymentRef: "BC-BO",
  seriesId: "ser_1",
  seriesName: "Thursday XD",
  termName: "Spring 2027",
  priceCharged: 1800,
  eventsCovered: 12,
  purchasedAt: "2027-01-01T10:00:00.000Z",
  chargeStatus: "unpaid" as const,
  unpaidSek: 1800,
  daysElapsed: 25,
  revocable: true,
};

const balanceMembers = [
  {
    id: "m2",
    displayName: "Bo Berg",
    paymentRef: "BC-BO",
    status: "active",
    balanceSek: 1800,
    owedSek: 1800,
    creditSek: 0,
  },
  {
    id: "m3",
    displayName: "Cy Dahl",
    paymentRef: "BC-CY",
    status: "active",
    balanceSek: 120,
    owedSek: 120,
    creditSek: 0,
  },
];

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

function stubApi(
  postHandler: (path: string, body: unknown) => Response = () => json(201, {}),
  opts: { passesPayload?: unknown } = {},
) {
  const calls: Call[] = [];
  configureApiClient({
    fetch: vi.fn((input: string, init?: RequestInit) => {
      const path = input.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const key = new Headers(init?.headers).get("Idempotency-Key");
      calls.push({ method, path, body, key });
      if (method === "GET" && path === "/passes/offers") {
        return Promise.resolve(
          json(200, opts.passesPayload ?? { offers: [offer1], passes: [ownedPass] }),
        );
      }
      if (method === "GET" && path === "/admin/balances") {
        return Promise.resolve(json(200, { members: balanceMembers }));
      }
      if (method === "GET" && path === "/admin/passes") {
        return Promise.resolve(json(200, { passes: [revocableAdminPass] }));
      }
      if (method === "GET" && path.endsWith("/revoke-preview")) {
        return Promise.resolve(
          json(200, {
            unpaidSek: 1200,
            reverseAmountSek: 1200,
            waiverCoverSek: 0,
            overdueClosedCount: 0,
            affectedOpenSessions: [],
            retroChargedSessions: [],
            totalRetroChargeSek: 0,
          }),
        );
      }
      return Promise.resolve(postHandler(path, body));
    }),
  });
  return calls;
}

function renderWith(node: React.ReactNode, money = true) {
  render(
    <FeatureFlagsProvider flags={{ money }}>
      <ToastProvider>{node}</ToastProvider>
    </FeatureFlagsProvider>,
  );
}

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("passes routes", () => {
  it("registers the passes screen", () => {
    const paths = registeredFrontendRoutes().map((r) => r.path);
    expect(paths).toContain("/money/passes");
  });
});

describe("member passes page", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/money/passes");
  });

  it("is hidden while the money flag is off", () => {
    stubApi();
    renderWith(<PassesPage />, false);
    expect(screen.getByText(/not switched on yet/i)).toBeTruthy();
  });

  it("shows prorated offers and the terms notice before purchase, and has no refund action", async () => {
    stubApi();
    renderWith(<PassesPage />);
    expect(await screen.findByText("Thursday XD")).toBeTruthy();
    expect(screen.getByText(/900 kr/)).toBeTruthy();
    expect(
      screen.getByText("Covers up to 6 sessions; no refunds; cancelled nights not compensated."),
    ).toBeTruthy();
    expect(screen.getByText("Sunday Mixed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /refund|cancel pass/i })).toBeNull();
  });

  it("confirms purchase with terms notice and sends Idempotency-Key, reusing key on 409 in-progress", async () => {
    let attempts = 0;
    const calls = stubApi(() => {
      attempts += 1;
      return attempts === 1
        ? json(409, { error: "idempotency_key_in_progress" })
        : json(201, { pass: { ...ownedPass, id: "pas_new" }, upgradedRsvps: 1 });
    });
    renderWith(<PassesPage />);

    const buyBtn = await screen.findByRole("button", { name: /buy pass/i });
    fireEvent.click(buyBtn);

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        "Covers up to 6 sessions; no refunds; cancelled nights not compensated.",
      ),
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /confirm purchase/i }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /confirm purchase/i }));
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    });

    const posts = calls.filter((c) => c.method === "POST");
    expect(posts[0]).toMatchObject({ path: "/passes", body: { seriesId: "ser_1" } });
    expect(posts[0]?.key).toBeTruthy();
    expect(posts[1]?.key).toBe(posts[0]?.key);
  });

  it("orders Your Passes before Available Passes, deduplicates owned offers, and shows live details on the owned card", async () => {
    stubApi(undefined, {
      passesPayload: {
        offers: [
          {
            ...offer1,
            seriesId: "ser_2",
            seriesName: "Sunday Mixed",
            weekday: 7,
            startTime: "18:00",
            location: "Komethallen",
            remainingEvents: 1,
            totalEvents: 5,
            alreadyOwned: true,
          },
        ],
        passes: [ownedPass],
      },
    });
    renderWith(<PassesPage />);

    const yourHeading = await screen.findByRole("heading", { name: "Your Passes" });
    const availableHeading = screen.getByRole("heading", { name: "Available Passes" });
    expect(
      yourHeading.compareDocumentPosition(availableHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const ownedList = screen.getByRole("list", { name: "Your passes" });
    expect(within(ownedList).getByText("Sunday Mixed")).toBeTruthy();
    expect(within(ownedList).getByText("Spring 2027 · Sun 18:00 · Komethallen")).toBeTruthy();
    expect(within(ownedList).getByText("1 of 5 sessions left")).toBeTruthy();
    expect(within(ownedList).getByText(/Paid 1200 kr · Covered 10 sessions/)).toBeTruthy();

    expect(screen.queryByRole("list", { name: "Available passes" })).toBeNull();
    expect(screen.getByText("All Passes Held")).toBeTruthy();
    expect(screen.getByText("You hold a pass for every open series")).toBeTruthy();
  });

  it("omits duplicate session count on owned pass receipt when covered equals total", async () => {
    stubApi(undefined, {
      passesPayload: {
        offers: [
          {
            ...offer1,
            seriesId: "ser_2",
            seriesName: "Sunday Mixed",
            remainingEvents: 1,
            totalEvents: 5,
            alreadyOwned: true,
          },
        ],
        passes: [{ ...ownedPass, priceCharged: 850, eventsCovered: 5 }],
      },
    });
    renderWith(<PassesPage />);

    const ownedList = await screen.findByRole("list", { name: "Your passes" });
    expect(within(ownedList).getByText("1 of 5 sessions left")).toBeTruthy();
    expect(within(ownedList).getByText(/^Paid 850 kr · Purchased /)).toBeTruthy();
  });

  it("shows a closed term's pass in Past Passes and keeps open-term passes without offers current", async () => {
    stubApi(undefined, {
      passesPayload: {
        offers: [offer1],
        passes: [
          ownedPass,
          {
            ...ownedPass,
            id: "pas_past",
            seriesId: "ser_past",
            seriesName: "Wednesday MD - Tournament Lab",
            termName: "Fall 2026",
            termStatus: "closed",
            priceCharged: 850,
            eventsCovered: 5,
            purchasedAt: "2026-11-28T10:00:00.000Z",
          },
        ],
      },
    });
    renderWith(<PassesPage />);

    const ownedList = await screen.findByRole("list", { name: "Your passes" });
    expect(within(ownedList).getByText("Sunday Mixed")).toBeTruthy();
    expect(within(ownedList).getByText("Active")).toBeTruthy();
    expect(within(ownedList).queryByText("Wednesday MD - Tournament Lab")).toBeNull();

    const toggle = screen.getByRole("button", { name: "Past Passes (1)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);

    const pastList = screen.getByRole("list", { name: "Past passes" });
    expect(within(pastList).getByText("Wednesday MD - Tournament Lab")).toBeTruthy();
    expect(within(pastList).getByText("Fall 2026")).toBeTruthy();
    expect(within(pastList).getByText("Term Closed")).toBeTruthy();
    expect(
      within(pastList).getByText("Paid 850 kr · Up to 5 sessions · Purchased 28 Nov 2026"),
    ).toBeTruthy();
  });

  it("collapses revoked passes below Available Passes and sorts sold-out offers last", async () => {
    stubApi(undefined, {
      passesPayload: {
        offers: [
          {
            ...offer1,
            seriesId: "ser_full",
            seriesName: "Sold Out Series",
            passPrice: 450,
            regularPassPrice: 600,
            discounted: true,
            priceSek: 450,
            passesSold: 12,
            passCap: 12,
            seatsRemaining: 0,
            termsNotice: "Covers up to 6 sessions; no refunds; cancelled nights not compensated.",
          },
          {
            ...offer1,
            seriesId: "ser_open",
            seriesName: "Open Series",
            passPrice: 700,
            regularPassPrice: 1000,
            discounted: true,
            priceSek: 700,
            passesSold: 4,
            passCap: 12,
            seatsRemaining: 8,
          },
        ],
        passes: [
          {
            ...ownedPass,
            id: "pas_rev",
            seriesName: "Old Revoked Pass",
            termStatus: "closed",
            status: "revoked" as const,
            revokedAt: "2027-02-01T10:00:00.000Z",
          },
        ],
      },
    });
    renderWith(<PassesPage />);

    const availableList = await screen.findByRole("list", { name: "Available passes" });
    const items = within(availableList).getAllByRole("listitem");
    expect(within(items[0]!).getByText("Open Series")).toBeTruthy();
    expect(within(items[0]!).getByText("1000 kr")).toBeTruthy();
    expect(within(items[0]!).getByRole("button", { name: "Buy Pass" })).toBeTruthy();

    expect(within(items[1]!).getByText("Sold Out Series")).toBeTruthy();
    expect(within(items[1]!).getByText("Sold Out")).toBeTruthy();
    expect(within(items[1]!).queryByText("Returning Member Rate")).toBeNull();
    expect(within(items[1]!).queryByText("600 kr")).toBeNull();
    expect(within(items[1]!).queryByRole("button", { name: "Buy Pass" })).toBeNull();
    expect(within(items[1]!).queryByText(/no refunds/)).toBeNull();

    expect(screen.queryByRole("heading", { name: "Your Passes" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Past Passes/ })).toBeNull();
    const toggle = screen.getByRole("button", { name: "Revoked Passes (1)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const revokedList = screen.getByRole("list", { name: "Revoked passes" });
    expect(within(revokedList).getByText("Old Revoked Pass")).toBeTruthy();
    expect(within(revokedList).getByText("Revoked")).toBeTruthy();
  });

  it("renders singular 1 session copy, concise Buy Pass sheet copy, and dash-separated titles", async () => {
    stubApi(undefined, {
      passesPayload: {
        offers: [
          {
            ...offer1,
            seriesId: "ser_one",
            seriesName: "Thursday XD - Social Play",
            passPrice: 200,
            priceSek: 200,
            remainingEvents: 1,
            totalEvents: 1,
            termsNotice: "Covers up to 1 session; no refunds; cancelled nights not compensated.",
          },
        ],
        passes: [],
      },
    });
    renderWith(<PassesPage />);

    expect(await screen.findByText("Thursday XD - Social Play")).toBeTruthy();
    expect(screen.getByText("1 session")).toBeTruthy();
    expect(
      screen.getByText("Covers up to 1 session; no refunds; cancelled nights not compensated."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Buy Pass" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("This amount will be added to your club balance."),
    ).toBeTruthy();
    expect(
      within(dialog).getByText(
        "Covers up to 1 session; no refunds; cancelled nights not compensated.",
      ),
    ).toBeTruthy();
  });
});

describe("admin balances revocable filter and pass revocation", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/admin/money");
  });

  it("filters to revocable passes and revokes with Idempotency-Key", async () => {
    const calls = stubApi(() =>
      json(200, {
        pass: { id: "pas_rev", status: "revoked", revokedAt: "2027-01-26T10:00:00.000Z" },
        reversalEntryId: "led_r1",
        downgradedRsvps: 1,
      }),
    );
    renderWith(<AdminBalances />);

    await screen.findByText("Bo Berg");
    fireEvent.click(screen.getByRole("radio", { name: /pass holders/i }));

    const list = screen.getByRole("list", { name: /pass holders/i });
    expect(within(list).getByText("Bo Berg")).toBeTruthy();
    expect(within(list).queryByText("Cy Dahl")).toBeNull();

    fireEvent.click(within(list).getByRole("button", { name: /revoke pass/i }));
    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", { name: /confirm revocation/i });
    await waitFor(() => {
      expect(confirmBtn.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });
    const post = calls.find((c) => c.method === "POST");
    expect(post?.path).toBe("/admin/passes/pas_rev/revoke");
    expect(post?.key).toBeTruthy();
  });

  it("shows a returning member rate badge and regular strikethrough price on non-prorated discounted pass offers", async () => {
    stubApi(undefined, {
      passesPayload: {
        offers: [
          { ...offer1, passPrice: 700, regularPassPrice: 1000, discounted: true, priceSek: 700 },
        ],
        passes: [],
      },
    });
    renderWith(<PassesPage />);
    expect(await screen.findByText("Returning Member Rate")).toBeTruthy();
    expect(screen.getByText("700 kr")).toBeTruthy();
    expect(screen.getByText("1000 kr")).toBeTruthy();
  });

  it("S15.2: shows Invite-Only chip on restricted series pass offers", async () => {
    stubApi(undefined, {
      passesPayload: {
        offers: [{ ...offer1, accessMode: "restricted" }],
        passes: [],
      },
    });
    renderWith(<PassesPage />);
    expect(await screen.findByText("Invite-Only")).toBeTruthy();
  });

  it("shows invite-only refusal message when POST /passes returns 403 not_eligible", async () => {
    stubApi(() => json(403, { error: "not_eligible" }), {
      passesPayload: {
        offers: [{ ...offer1, accessMode: "restricted" }],
        passes: [],
      },
    });
    renderWith(<PassesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /buy pass/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /confirm purchase/i }));
    expect(
      await screen.findByText(
        "This series is invite-only. You aren't on the Invited Players list.",
      ),
    ).toBeTruthy();
  });
});
