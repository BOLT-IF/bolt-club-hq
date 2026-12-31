import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import { ConfirmDialog, ToastProvider } from "../../../components/ui";
import { FeatureFlagsProvider } from "../../../lib/flags";
import { AppShell } from "../../../shell/AppShell";
import { MoreSheet } from "../../../shell/MoreSheet";
import { registeredFrontendRoutes } from "../../registry";
import { InvitedPlayersPanel, InvitedPlayersSheet } from "./InvitedPlayersSheet";
import { MySeriesPage } from "./MySeriesPage";
import { SeriesInvitedPage } from "./SeriesInvitedPage";
import { SeriesPage } from "./SeriesPage";
import { errorMessage } from "./shared";
import { TermPage } from "./TermPage";
import { TermsPage } from "./TermsPage";

/** Minimal stand-in for user-event (not installed; no dependency changes allowed). */
const userEvent = {
  setup: () => ({
    type: (el: HTMLElement, value: string) => {
      fireEvent.change(el, { target: { value } });
      return Promise.resolve();
    },
    clear: (el: HTMLElement) => {
      fireEvent.change(el, { target: { value: "" } });
      return Promise.resolve();
    },
    selectOptions: (el: HTMLElement, value: string) => {
      fireEvent.change(el, { target: { value } });
      return Promise.resolve();
    },
    click: (el: HTMLElement) => {
      fireEvent.click(el);
      return Promise.resolve();
    },
  }),
};

interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Headers;
}

const term = (over: Record<string, unknown> = {}) => ({
  id: "t1",
  name: "Spring 2027",
  startsOn: "2027-01-11",
  endsOn: "2027-06-24",
  status: "draft",
  clonedFromTermId: null,
  seriesCount: 1,
  ...over,
});

const seriesRow = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  termId: "t1",
  name: "Thursday XD",
  format: "Mixed Doubles",
  level: null,
  weekday: 4,
  startTime: "19:00",
  durationMin: 90,
  location: "Hall A",
  capacity: 16,
  passPrice: 1800,
  discountedPassPrice: null,
  adhocFee: 120,
  maxGuestsDefault: 1,
  rsvpCloseOffsetMin: 1440,
  autoPromoteCutoffMin: null,
  shareSlug: "abcdefgh12",
  skipDates: [],
  skipDatesLocked: false,
  passCap: 16,
  captains: [],
  ...over,
});

let calls: Call[];

function stub(routes: Record<string, unknown>) {
  calls = [];
  configureApiClient({
    fetch: vi.fn((input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = input.replace("/api/v1", "");
      calls.push({
        method,
        path,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        headers: new Headers(init?.headers),
      });
      const key = `${method} ${path}`;
      if (!(key in routes))
        return Promise.resolve(new Response(`no stub for ${key}`, { status: 500 }));
      const value = routes[key];
      return Promise.resolve(
        value === null
          ? new Response(null, { status: 204 })
          : new Response(JSON.stringify(value), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
      );
    }),
  });
}

function renderPage(ui: React.ReactElement, flags: Record<string, boolean> = { events: true }) {
  return render(
    <FeatureFlagsProvider flags={flags}>
      <ToastProvider>{ui}</ToastProvider>
    </FeatureFlagsProvider>,
  );
}

beforeEach(() => {
  window.history.pushState({}, "", "/admin/terms");
});

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("route registration", () => {
  it("registers the admin terms pages", () => {
    const paths = registeredFrontendRoutes().map((r) => r.path);
    expect(paths).toEqual(
      expect.arrayContaining(["/admin/terms", "/admin/terms/:id", "/admin/terms/series/:id"]),
    );
  });
});

describe("TermsPage", () => {
  it("is unavailable while the events flag is off", () => {
    stub({});
    renderPage(<TermsPage />, {});
    expect(screen.getByText(/not available yet/i)).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("lists terms with a status chip, human-readable dates and a link to each", async () => {
    stub({
      "GET /terms": {
        terms: [
          term({ status: "open_for_passes" }),
          term({ id: "t0", name: "Autumn 2026", status: "closed", seriesCount: 3 }),
        ],
      },
    });
    renderPage(<TermsPage />);
    const link = await screen.findByRole("link", { name: "Spring 2027" });
    expect(link.getAttribute("href")).toBe("/admin/terms/t1");
    expect(screen.getByText("Passes Open")).toBeTruthy();
    expect(screen.getByText("Jan 11 – Jun 24, 2027")).toBeTruthy();
    expect(screen.getByText("2026/2027 · 1 Series")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Past Terms \(1\)/i }));
    expect(screen.getByText("Closed")).toBeTruthy();
    expect(screen.getByText(/3 Series/)).toBeTruthy();
  });

  it("shows an empty state, and an error with a retry", async () => {
    stub({ "GET /terms": { terms: [] } });
    renderPage(<TermsPage />);
    expect(await screen.findByText(/no terms yet/i)).toBeTruthy();
    cleanup();

    configureApiClient({ fetch: () => Promise.resolve(new Response("{}", { status: 500 })) });
    renderPage(<TermsPage />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try Again" })).toBeTruthy();
  });

  it("creates a term from the New Term bottom sheet and reloads the list", async () => {
    const user = userEvent.setup();
    stub({
      "GET /terms": { terms: [] },
      "POST /terms": { term: term() },
    });
    renderPage(<TermsPage />);
    await screen.findByText(/no terms yet/i);

    await user.click(screen.getAllByRole("button", { name: /New Term/i })[0]!);
    const dialog = screen.getByRole("dialog", { name: "New Term" });
    const form = within(dialog);
    const membershipYear = form.getByLabelText("Membership Year");
    await user.selectOptions(form.getByLabelText("Season"), "spring");
    await user.type(membershipYear, "2027");
    expect(form.queryByText(/2027\/2028/)).toBeNull();

    await user.type(within(dialog).getByLabelText("Name"), "Spring 2027");
    await user.type(within(dialog).getByLabelText("Starts On"), "2027-01-11");
    expect(membershipYear).toHaveProperty("value", "2026");
    await user.type(membershipYear, "2027");
    expect(form.getByText(/2026\/2027/)).toBeTruthy();
    await user.type(within(dialog).getByLabelText("Ends On"), "2027-06-24");
    await user.click(within(dialog).getByRole("button", { name: /Create Term/i }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.path === "/terms")).toBe(true);
    });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toEqual({
      name: "Spring 2027",
      startsOn: "2027-01-11",
      endsOn: "2027-06-24",
      season: "spring",
      clubYear: 2026,
    });
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "GET" && c.path === "/terms").length).toBeGreaterThan(
        1,
      );
    });
  });

  it("clones a term via the overflow action sheet with an Idempotency-Key", async () => {
    const user = userEvent.setup();
    stub({
      "GET /terms": { terms: [term({ status: "active" })] },
      "POST /terms/t1/clone": { term: term({ id: "t2", name: "Autumn 2027" }), series: [] },
    });
    renderPage(<TermsPage />);
    await user.click(await screen.findByRole("button", { name: "Actions for Spring 2027" }));
    const actionSheet = screen.getByRole("dialog", { name: "Spring 2027" });
    await user.click(within(actionSheet).getByRole("button", { name: "Clone Term" }));

    const dialog = screen.getByRole("dialog", { name: "Clone Spring 2027" });
    await user.type(within(dialog).getByLabelText("Name"), "Autumn 2027");
    await user.type(within(dialog).getByLabelText("Starts On"), "2027-07-05");
    await user.type(within(dialog).getByLabelText("Ends On"), "2027-12-20");
    await user.click(within(dialog).getByRole("button", { name: /Clone Term/i }));

    await waitFor(() => {
      expect(calls.some((c) => c.path === "/terms/t1/clone")).toBe(true);
    });
    const clone = calls.find((c) => c.path === "/terms/t1/clone")!;
    expect(clone.headers.get("Idempotency-Key")).toBeTruthy();
    expect(clone.body).toEqual({
      name: "Autumn 2027",
      startsOn: "2027-07-05",
      endsOn: "2027-12-20",
      season: "fall",
      clubYear: 2027,
    });
    await waitFor(() => {
      expect(window.location.pathname).toBe("/admin/terms/t2");
    });
  });
});

describe("TermPage", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/admin/terms/t1");
  });

  it("shows the term, its series and a way to add one", async () => {
    stub({ "GET /terms/t1": { term: term(), series: [seriesRow()] } });
    renderPage(<TermPage />);
    expect(await screen.findByRole("heading", { name: "Spring 2027" })).toBeTruthy();
    expect(screen.getByText("Jan 11 – Jun 24, 2027 · Spring · 2026/2027")).toBeTruthy();
    const link = screen.getByRole("link", { name: /Thursday XD/ });
    expect(link.getAttribute("href")).toBe("/admin/terms/series/s1");
    expect(screen.getByRole("button", { name: "Add Series" })).toBeTruthy();
  });

  it("offers only the next status, and warns that opening locks skip-dates", async () => {
    const user = userEvent.setup();
    stub({
      "GET /terms/t1": { term: term(), series: [] },
      "PATCH /terms/t1": { term: term({ status: "open_for_passes" }) },
    });
    renderPage(<TermPage />);
    await user.click(await screen.findByRole("button", { name: "Move to Open for Passes" }));

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/skip-dates/i)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Open for Passes" }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "PATCH")).toBe(true);
    });
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({ status: "open_for_passes" });
  });

  it("has no next step once the term is closed", async () => {
    stub({ "GET /terms/t1": { term: term({ status: "closed" }), series: [] } });
    renderPage(<TermPage />);
    await screen.findByRole("heading", { name: "Spring 2027" });
    expect(screen.queryByRole("button", { name: /^Move to/ })).toBeNull();
  });

  it("deletes an empty draft term only after confirmation and returns to Terms & Series", async () => {
    stub({ "GET /terms/t1": { term: term(), series: [] }, "DELETE /terms/t1": null });
    renderPage(<TermPage />);
    const trigger = await screen.findByRole("button", { name: "Delete Draft Term" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Delete draft term?" });
    expect(within(dialog).getByText(/Spring 2027/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    fireEvent.click(trigger);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Delete Term" }),
    );
    await waitFor(() => {
      expect(window.location.pathname).toBe("/admin/terms");
    });
    const deletions = calls.filter((c) => c.method === "DELETE");
    expect(deletions.map((c) => c.path)).toEqual(["/terms/t1"]);
    expect(deletions[0]?.headers.get("Idempotency-Key")).toBeTruthy();
  });

  it.each([
    { status: "draft", series: [seriesRow()] },
    { status: "open_for_passes", series: [] },
  ])("has no delete action for an ineligible term", async ({ status, series }) => {
    stub({ "GET /terms/t1": { term: term({ status }), series } });
    renderPage(<TermPage />);
    await screen.findByRole("heading", { name: "Spring 2027" });
    expect(screen.queryByRole("button", { name: "Delete Draft Term" })).toBeNull();
  });

  it("adds a series with whole-kronor prices via bottom sheet", async () => {
    const user = userEvent.setup();
    stub({
      "GET /terms/t1": { term: term(), series: [] },
      "POST /series": { series: seriesRow() },
    });
    renderPage(<TermPage />);
    await user.click(await screen.findByRole("button", { name: "Add Series" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Series" });

    await user.type(within(dialog).getByLabelText("Name"), "Thursday XD");
    await user.selectOptions(within(dialog).getByLabelText("Format"), "Mixed Doubles");
    await user.selectOptions(within(dialog).getByLabelText("Weekday"), "4");
    await user.type(within(dialog).getByLabelText("Start Time"), "19:00");
    await user.type(within(dialog).getByLabelText("Duration (Minutes)"), "90");
    await user.type(within(dialog).getByLabelText("Capacity"), "16");
    await user.type(within(dialog).getByLabelText("Pass Price (kr)"), "1800");
    await user.type(within(dialog).getByLabelText("Drop-In Fee (kr)"), "120");
    await user.click(within(dialog).getByRole("button", { name: "Add Series" }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.path === "/series")).toBe(true);
    });
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({
      termId: "t1",
      name: "Thursday XD",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      capacity: 16,
      passPrice: 1800,
      adhocFee: 120,
    });
  });
});

describe("SeriesPage", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/admin/terms/series/s1");
  });

  const base = {
    "GET /series/s1": {
      series: seriesRow({
        canEditAdminFields: true,
        captains: [{ id: "m1", displayName: "Ada Captain" }],
        passHolders: [
          {
            id: "pas_1",
            memberId: "m2",
            displayName: "Bo Player",
            paymentRef: "BC-BO",
            priceCharged: 1400,
            purchasedAt: "2027-01-02T10:00:00.000Z",
          },
        ],
      }),
    },
    "GET /series/captain-candidates": {
      members: [
        { id: "m1", displayName: "Ada Captain" },
        { id: "m2", displayName: "Bo Player" },
      ],
    },
  };

  it("warns about generated sessions before deleting a draft series", async () => {
    stub({
      ...base,
      "GET /series/s1": { series: seriesRow({ canEditAdminFields: true, termStatus: "draft" }) },
      "DELETE /series/s1": null,
    });
    renderPage(<SeriesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Draft Series" }));
    const dialog = screen.getByRole("dialog", { name: "Delete draft series?" });
    expect(within(dialog).getByText(/Thursday XD.*generated sessions/)).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Series" }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/admin/terms/t1");
    });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/series/s1"]);
  });

  it.each([
    { canEditAdminFields: true, termStatus: "open_for_passes" },
    { canEditAdminFields: false, termStatus: "draft" },
  ])("has no delete action for an ineligible series", async (fields) => {
    stub({ ...base, "GET /series/s1": { series: seriesRow(fields) } });
    renderPage(<SeriesPage />);
    await screen.findByRole("heading", { name: "Thursday XD" });
    expect(screen.queryByRole("button", { name: "Delete Draft Series" })).toBeNull();
  });

  it("shows the pass cap, schedule link and current captains summary", async () => {
    const user = userEvent.setup();
    stub(base);
    renderPage(<SeriesPage />);
    expect(await screen.findByRole("heading", { name: "Thursday XD" })).toBeTruthy();
    expect(screen.getByText(/Pass Cap 16/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Schedule & Occurrences/ }).getAttribute("href")).toBe(
      "/admin/terms/series/s1/schedule",
    );
    expect(await screen.findByText("Ada Captain")).toBeTruthy();
    const holdersList = screen.getByRole("list", { name: "Pass Holders" });
    expect(within(holdersList).getByText("Bo Player")).toBeTruthy();
    expect(within(holdersList).getByText("1400 kr")).toBeTruthy();

    await user.click(await screen.findByRole("button", { name: "Manage Captains" }));
    const dialog = await screen.findByRole("dialog", { name: "Manage Captains" });
    expect(
      within(dialog).getByRole("checkbox", { name: "Ada Captain" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(dialog).getByRole("checkbox", { name: "Bo Player" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("saves the chosen captains as a full replacement", async () => {
    const user = userEvent.setup();
    stub({
      ...base,
      "PUT /series/s1/captains": { series: seriesRow() },
    });
    renderPage(<SeriesPage />);
    await user.click(await screen.findByRole("button", { name: "Manage Captains" }));
    const dialog = await screen.findByRole("dialog", { name: "Manage Captains" });
    await user.click(within(dialog).getByRole("checkbox", { name: "Bo Player" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "PUT")).toBe(true);
    });
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ memberIds: ["m1", "m2"] });
  });

  it("explains a blocked capacity change in a confirmation sheet and lets an admin override it", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    stub(base);
    configureApiClient({
      fetch: (input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const path = input.replace("/api/v1", "");
        calls.push({
          method,
          path,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          headers: new Headers(init?.headers),
        });
        const json = (status: number, body: unknown) =>
          Promise.resolve(
            new Response(JSON.stringify(body), {
              status,
              headers: { "content-type": "application/json" },
            }),
          );
        if (method === "GET" && path === "/series/s1") return json(200, base["GET /series/s1"]);
        if (method === "GET" && path === "/series/captain-candidates") {
          return json(200, base["GET /series/captain-candidates"]);
        }
        if (method === "GET") return json(404, {});
        attempt += 1;
        return attempt === 1
          ? json(409, { error: "cap_below_passes_sold", passCap: 8, passesSold: 12 })
          : json(200, { series: seriesRow({ capacity: 8, passCap: 8 }) });
      },
    });
    renderPage(<SeriesPage />);
    await user.click(await screen.findByRole("button", { name: "Edit Details" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit Series Details" });
    const capacity = within(editDialog).getByLabelText("Capacity");
    await user.clear(capacity);
    await user.type(capacity, "8");
    await user.click(within(editDialog).getByRole("button", { name: "Save Changes" }));

    const confirm = await screen.findByRole("dialog", { name: "Override Pass Cap?" });
    expect(confirm.textContent).toMatch(/12 passes/);
    await user.click(within(confirm).getByRole("button", { name: "Save Anyway" }));

    await waitFor(() => {
      expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
    });
    expect(calls.filter((c) => c.method === "PATCH")[1]!.body).toMatchObject({
      capacity: 8,
      overrideCapBelowSold: true,
    });
  });

  it("sets discounted pass price and eligible members while creating a series", async () => {
    const user = userEvent.setup();
    window.history.pushState({}, "", "/admin/terms/t1");
    stub({
      "GET /terms/t1": { term: term(), series: [seriesRow()] },
      "GET /series/captain-candidates": {
        members: [
          { id: "m1", displayName: "Ada Lovelace" },
          { id: "m2", displayName: "Bo Player" },
        ],
      },
      "POST /series": { series: seriesRow({ discountedPassPrice: 750 }) },
    });
    renderPage(<TermPage />);
    await screen.findByText("Thursday XD");
    await user.click(screen.getByRole("button", { name: "Add Series" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Series" });

    await user.type(within(dialog).getByLabelText("Name"), "Sunday Open");
    await user.type(within(dialog).getByLabelText("Start Time"), "18:00");
    await user.type(within(dialog).getByLabelText("Duration (Minutes)"), "120");
    await user.type(within(dialog).getByLabelText("Capacity"), "16");
    await user.type(within(dialog).getByLabelText("Pass Price (kr)"), "1000");
    await user.type(within(dialog).getByLabelText("Discounted Price (kr, Optional)"), "750");
    await user.type(within(dialog).getByLabelText("Drop-In Fee (kr)"), "100");

    const eligibleGroup = within(dialog).getByRole("group", {
      name: "Eligible for Discounted Rate (Optional)",
    });
    await user.click(within(eligibleGroup).getByRole("button", { name: "Ada Lovelace" }));
    await user.click(within(dialog).getByRole("button", { name: "Add Series" }));

    await waitFor(() => {
      const post = calls.find((c) => c.method === "POST" && c.path === "/series");
      expect(post?.body).toMatchObject({
        passPrice: 1000,
        discountedPassPrice: 750,
        discountEligibleIds: ["m1"],
      });
    });
  });

  it("supports Access Mode segmented control (defaults guests to 0 on Invite-Only, discloses live guest limits) and Invite-Only badges", async () => {
    const user = userEvent.setup();
    window.history.pushState({}, "", "/admin/terms/t1");
    stub({
      "GET /terms/t1": {
        term: term({ status: "active" }),
        series: [seriesRow({ accessMode: "restricted", maxGuestsDefault: 0 })],
      },
      "GET /series/captain-candidates": { members: [] },
      "POST /series": { series: seriesRow({ accessMode: "restricted", maxGuestsDefault: 0 }) },
    });
    renderPage(<TermPage />);
    expect(await screen.findByText("Invite-Only")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Add Series" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Series" });
    const accessGroup = within(dialog).getByRole("radiogroup", { name: /Access Mode/i });
    const openRadio = within(accessGroup).getByRole("radio", { name: "Open" });
    const inviteOnlyRadio = within(accessGroup).getByRole("radio", { name: "Invite-Only" });
    expect(openRadio.tabIndex).toBe(0);
    expect(inviteOnlyRadio.tabIndex).toBe(-1);

    // U-B6: ArrowRight / ArrowLeft toggle accessMode with roving tabIndex and move focus.
    openRadio.focus();
    fireEvent.keyDown(openRadio, { key: "ArrowRight" });
    expect(inviteOnlyRadio.getAttribute("aria-checked")).toBe("true");
    expect(inviteOnlyRadio.tabIndex).toBe(0);
    expect(openRadio.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(inviteOnlyRadio);
    expect(within(dialog).getByLabelText<HTMLInputElement>("Guests Per Member").value).toBe("0");

    fireEvent.keyDown(inviteOnlyRadio, { key: "ArrowLeft" });
    expect(openRadio.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(openRadio);

    await user.click(inviteOnlyRadio);
    expect(within(dialog).getByLabelText<HTMLInputElement>("Guests Per Member").value).toBe("0");

    await user.type(within(dialog).getByLabelText("Name"), "Private Night");
    await user.type(within(dialog).getByLabelText("Start Time"), "19:00");
    await user.type(within(dialog).getByLabelText("Duration (Minutes)"), "90");
    await user.type(within(dialog).getByLabelText("Capacity"), "12");
    await user.type(within(dialog).getByLabelText("Pass Price (kr)"), "1000");
    await user.type(within(dialog).getByLabelText("Drop-In Fee (kr)"), "100");
    await user.click(within(dialog).getByRole("button", { name: "Add Series" }));

    await waitFor(() => {
      const post = calls.find((c) => c.method === "POST" && c.path === "/series");
      expect(post?.body).toMatchObject({ accessMode: "restricted", maxGuestsDefault: 0 });
    });

    cleanup();
    window.history.pushState({}, "", "/admin/terms/series/s1");
    stub({
      "GET /series/s1": {
        series: seriesRow({
          accessMode: "open",
          canEditAdminFields: true,
          upcomingGuestLimits: { eventsWithGuests: 3, maxGuestLimit: 2 },
        }),
      },
      "GET /series/captain-candidates": { members: [] },
    });
    renderPage(<SeriesPage />);
    await user.click(await screen.findByRole("button", { name: "Edit Details" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit Series Details" });
    const editAccess = within(editDialog).getByRole("radiogroup", { name: /Access Mode/i });
    await user.click(within(editAccess).getByRole("radio", { name: "Invite-Only" }));
    expect(
      within(editDialog).getByText(
        /3 upcoming sessions currently allow up to 2 guests per member/i,
      ),
    ).toBeTruthy();
  });

  it("manages Invited Players (helper copy, discrete add/remove with consequence warning, Automatic Access) and hides admin-only sections from captains", async () => {
    const user = userEvent.setup();
    window.history.pushState({}, "", "/admin/terms/series/s1");
    const invitationsPayload = {
      series: {
        id: "s1",
        name: "Thursday XD",
        termId: "t1",
        accessMode: "restricted",
        isClosed: false,
      },
      invited: [
        {
          memberId: "m2",
          displayName: "Bo Player",
          status: "active",
          createdAt: "2027-01-01T10:00:00Z",
          hasActivePass: true,
          upcomingBookingCount: 2,
        },
      ],
      automaticAccess: {
        passHolders: [{ memberId: "m2", displayName: "Bo Player", alsoInvited: true }],
        captains: [{ memberId: "m1", displayName: "Ada Captain" }],
      },
      candidates: [{ id: "m3", displayName: "New Nina" }],
    };
    stub({
      "GET /series/s1": {
        series: seriesRow({
          accessMode: "restricted",
          invitedCount: 1,
          canEditAdminFields: false,
          captains: [{ id: "m1", displayName: "Ada Captain" }],
          passHolders: [
            {
              id: "pas_1",
              memberId: "m2",
              displayName: "Bo Player",
              priceCharged: 1400,
              purchasedAt: "2027-01-02T10:00:00.000Z",
            },
          ],
        }),
      },
      "GET /series/captain-candidates": { members: [] },
      "GET /series/s1/invitations": invitationsPayload,
      "PATCH /series/s1/invitations": {
        ...invitationsPayload,
        invited: [],
        automaticAccess: {
          passHolders: [{ memberId: "m2", displayName: "Bo Player", alsoInvited: false }],
          captains: [{ memberId: "m1", displayName: "Ada Captain" }],
        },
      },
    });
    renderPage(
      <AppShell path="/admin/terms/series/s1" isAdmin={false}>
        <SeriesPage />
      </AppShell>,
    );
    expect((await screen.findAllByText("Invite-Only")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("button", { name: "My Series" })).toBeTruthy();
    expect(calls.some((c) => c.path === "/series/captain-candidates")).toBe(false);
    expect(screen.queryByRole("button", { name: "Manage Captains" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage Discounted Rate Eligibility" })).toBeNull();
    expect(screen.queryByRole("link", { name: /Bo Player/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Edit Details" }));
    const captainEdit = await screen.findByRole("dialog", { name: "Edit Series Details" });
    expect(within(captainEdit).getByLabelText("Location")).toBeTruthy();
    for (const label of ["Format", "Weekday", "Capacity", "Pass Price (kr)"]) {
      expect(within(captainEdit).queryByLabelText(label)).toBeNull();
    }
    await user.click(within(captainEdit).getByRole("button", { name: "Cancel" }));

    await user.click(screen.getByRole("button", { name: "Manage Invited Players" }));
    const sheet = await screen.findByRole("dialog", { name: "Invited Players" });
    expect(
      within(sheet).getByText(
        "Adding someone lets them book this series and buy a pass. No message is sent.",
      ),
    ).toBeTruthy();
    expect(within(sheet).getByText("Automatic Access")).toBeTruthy();
    expect(within(sheet).getByText("Ada Captain")).toBeTruthy();
    expect(within(sheet).getByText("2 Upcoming")).toBeTruthy();
    expect(within(sheet).getAllByText("Active Pass").length).toBeGreaterThanOrEqual(2);

    await user.click(within(sheet).getByRole("button", { name: "Remove Bo Player" }));
    expect(within(sheet).getByText(/active pass/i)).toBeTruthy();
    expect(within(sheet).getByText(/2 upcoming bookings/i)).toBeTruthy();
    await user.click(within(sheet).getByRole("button", { name: "Remove" }));

    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH" && c.path === "/series/s1/invitations");
      expect(patch?.body).toEqual({ remove: ["m2"] });
    });
  });

  it("registers /my-series and /series/:id/invited outside /admin/ and renders My Series in MoreSheet from isCaptain prop without fetching /series", async () => {
    const paths = registeredFrontendRoutes().map((r) => r.path);
    expect(paths).toEqual(expect.arrayContaining(["/my-series", "/series/:id/invited"]));

    stub({});
    const { rerender } = renderPage(
      <MoreSheet open isAdmin={false} isCaptain isSignedIn onClose={() => undefined} />,
    );
    const mySeriesLink = await screen.findByRole("link", { name: /My Series/i });
    expect(mySeriesLink.getAttribute("href")).toBe("/my-series");
    expect(calls).toHaveLength(0);

    rerender(
      <FeatureFlagsProvider flags={{ events: true }}>
        <ToastProvider>
          <MoreSheet open isAdmin={false} isCaptain={false} isSignedIn onClose={() => undefined} />
        </ToastProvider>
      </FeatureFlagsProvider>,
    );
    expect(screen.queryByRole("link", { name: /My Series/i })).toBeNull();

    rerender(
      <FeatureFlagsProvider flags={{ events: true }}>
        <ToastProvider>
          <MoreSheet open isAdmin isCaptain isSignedIn onClose={() => undefined} />
        </ToastProvider>
      </FeatureFlagsProvider>,
    );
    expect(screen.queryByRole("link", { name: /My Series/i })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("discards unsaved SeriesFormSheet edits on Cancel and shows Term back target for admin SeriesPage", async () => {
    const user = userEvent.setup();
    window.history.pushState({}, "", "/admin/terms/series/s1");
    stub({
      "GET /series/s1": {
        series: seriesRow({
          name: "Thursday XD",
          accessMode: "open",
          canEditAdminFields: true,
        }),
      },
      "GET /terms/t1": { term: term({ name: "Spring 2027" }), series: [] },
      "GET /series/captain-candidates": { members: [] },
    });
    renderPage(
      <AppShell path="/admin/terms/series/s1" isAdmin>
        <SeriesPage />
      </AppShell>,
    );

    expect(await screen.findByRole("button", { name: "Spring 2027" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Edit Details" }));
    let editDialog = await screen.findByRole("dialog", { name: "Edit Series Details" });
    await user.click(
      within(within(editDialog).getByRole("radiogroup", { name: /Access Mode/i })).getByRole(
        "radio",
        { name: "Invite-Only" },
      ),
    );
    await user.click(within(editDialog).getByRole("button", { name: "Cancel" }));

    await user.click(screen.getByRole("button", { name: "Edit Details" }));
    editDialog = await screen.findByRole("dialog", { name: "Edit Series Details" });
    expect(
      within(within(editDialog).getByRole("radiogroup", { name: /Access Mode/i }))
        .getByRole("radio", { name: "Open" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("U-B7 & U-NB1: resets InvitedPlayersPanel state on series switch, places Add footer in BottomSheet footer, and guards onClose/ConfirmDialog while busy", async () => {
    const user = userEvent.setup();
    const inv1 = {
      series: {
        id: "s1",
        name: "Series One",
        termId: "t1",
        accessMode: "restricted",
        isClosed: false,
      },
      invited: [],
      automaticAccess: { passHolders: [], captains: [] },
      candidates: [{ id: "m1", displayName: "Ada Captain" }],
    };
    const inv2 = {
      series: {
        id: "s2",
        name: "Series Two",
        termId: "t1",
        accessMode: "restricted",
        isClosed: false,
      },
      invited: [
        {
          memberId: "m2",
          displayName: "Bo Player",
          status: "active",
          createdAt: "2027-01-01T10:00:00Z",
          hasActivePass: false,
          upcomingBookingCount: 0,
        },
      ],
      automaticAccess: { passHolders: [], captains: [] },
      candidates: [],
    };
    let resolvePatch: ((res: Response) => void) | null = null;
    configureApiClient({
      fetch: (input, init) => {
        const path = input.replace("/api/v1", "");
        if ((init?.method ?? "GET") === "PATCH") {
          return new Promise<Response>((resolve) => {
            resolvePatch = resolve;
          });
        }
        if (path === "/series/s1/invitations") {
          return Promise.resolve(new Response(JSON.stringify(inv1), { status: 200 }));
        }
        if (path === "/series/s2/invitations") {
          return Promise.resolve(new Response(JSON.stringify(inv2), { status: 200 }));
        }
        return Promise.resolve(new Response("{}", { status: 404 }));
      },
    });

    // 1. Sticky footer + busy onClose guard in InvitedPlayersSheet
    const onClose = vi.fn();
    renderPage(<InvitedPlayersSheet open seriesId="s1" onClose={onClose} />);
    await user.click(await screen.findByRole("button", { name: /Add Players/i }));
    const sheet = screen.getByRole("dialog", { name: "Invited Players" });
    const footer = sheet.querySelector(".bcq-sheet__footer")!;
    expect(footer).toBeTruthy();
    expect(within(footer as HTMLElement).getByRole("button", { name: "Back" })).toBeTruthy();
    expect(
      within(footer as HTMLElement).getByRole("button", { name: /Add Selected \(0\)/i }),
    ).toBeTruthy();

    await user.click(within(sheet).getByRole("checkbox", { name: "Ada Captain" }));
    await user.click(
      within(footer as HTMLElement).getByRole("button", { name: /Add Selected \(1\)/i }),
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(onClose).not.toHaveBeenCalled();

    resolvePatch!(
      new Response(
        JSON.stringify({
          ...inv1,
          invited: [
            {
              memberId: "m1",
              displayName: "Ada Captain",
              status: "active",
              createdAt: "2027-01-01T10:00:00Z",
              hasActivePass: false,
              upcomingBookingCount: 0,
            },
          ],
          candidates: [],
        }),
        { status: 200 },
      ),
    );
    await waitFor(() => {
      expect(within(sheet).getByText("Ada Captain")).toBeTruthy();
    });
    cleanup();

    // 2. Switching seriesId clears stale overrideData from previous series
    const view = render(
      <FeatureFlagsProvider flags={{ events: true }}>
        <ToastProvider>
          <InvitedPlayersPanel seriesId="s1" />
        </ToastProvider>
      </FeatureFlagsProvider>,
    );
    await screen.findByRole("heading", { name: "Invited Players" });
    view.rerender(
      <FeatureFlagsProvider flags={{ events: true }}>
        <ToastProvider>
          <InvitedPlayersPanel seriesId="s2" />
        </ToastProvider>
      </FeatureFlagsProvider>,
    );
    expect(await screen.findByText("Series Two")).toBeTruthy();
    expect(screen.getByText("Bo Player")).toBeTruthy();
    cleanup();

    // 3. SeriesInvitedPage passes key={id}
    window.history.pushState({}, "", "/series/s2/invited");
    renderPage(<SeriesInvitedPage />);
    expect(await screen.findByText("Series Two")).toBeTruthy();
    cleanup();

    // 4. ConfirmDialog disabled prop blocks buttons and Escape/backdrop close
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        title="Confirm?"
        description="Details"
        confirmLabel="Go"
        disabled
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    const confirmDialog = screen.getByRole("dialog", { name: "Confirm?" });
    expect(
      within(confirmDialog).getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled,
    ).toBe(true);
    expect(
      within(confirmDialog).getByRole<HTMLButtonElement>("button", { name: "Go" }).disabled,
    ).toBe(true);
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Close" }));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("U-NB2 & U-NB5: renders Access Denied without Try Again on 403, maps forbidden errorMessage, and aligns MySeriesPage paired buttons", async () => {
    const { ApiError } = await import("../../../api/client");
    expect(errorMessage(new ApiError(403, { error: "forbidden" }))).toBe(
      "You don't have permission to perform this action.",
    );

    configureApiClient({
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "forbidden" }), { status: 403 })),
    });
    renderPage(<InvitedPlayersPanel seriesId="s1" />);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Access Denied")).toBeTruthy();
    expect(within(alert).queryByRole("button", { name: "Try Again" })).toBeNull();
    cleanup();

    renderPage(<SeriesPage />);
    const pageAlert = await screen.findByRole("alert");
    expect(within(pageAlert).getByText("Access Denied")).toBeTruthy();
    expect(within(pageAlert).queryByRole("button", { name: "Try Again" })).toBeNull();
    cleanup();

    stub({
      "GET /series": {
        series: [
          seriesRow({
            id: "s1",
            name: "Restricted Series",
            accessMode: "restricted",
            termName: "Spring 2027",
            termStatus: "active",
          }),
        ],
      },
    });
    renderPage(<MySeriesPage />);
    const invitedLink = await screen.findByRole("link", { name: /Invited Players/i });
    const scheduleBtn = screen.getByRole("button", { name: /Schedule/i });
    expect(invitedLink.querySelector("svg")).toBeTruthy();
    expect(scheduleBtn.querySelector("svg")).toBeTruthy();
  });

  it("R-NB1: shows closed-term empty state copy without add prompt", async () => {
    stub({
      "GET /series/s1/invitations": {
        series: {
          id: "s1",
          name: "Spring Series",
          termId: "t1",
          accessMode: "restricted",
          isClosed: true,
        },
        invited: [],
        automaticAccess: { passHolders: [], captains: [] },
        candidates: [],
      },
    });
    renderPage(<InvitedPlayersSheet open seriesId="s1" onClose={vi.fn()} />);
    expect(await screen.findByText("No players were invited to this series.")).toBeTruthy();
    expect(screen.queryByText(/Add active members/i)).toBeNull();
  });
});
