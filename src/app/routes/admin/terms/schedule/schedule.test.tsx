import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../../api/client";
import { ToastProvider } from "../../../../components/ui";
import { FeatureFlagsProvider } from "../../../../lib/flags";
import { registeredFrontendRoutes } from "../../../registry";
import { AppShell } from "../../../../shell/AppShell";
import { SchedulePage } from "./SchedulePage";

interface Call {
  method: string;
  path: string;
  body: unknown;
  key: string | null;
}

/** A bare object is a 200 body; `{ status, body }` sets the status. */
type Reply = object;

const series = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  termId: "t1",
  name: "Sunday XD",
  weekday: 7,
  startTime: "19:00",
  adhocFee: 100,
  skipDates: ["2027-04-04"],
  skipDatesLocked: false,
  ...over,
});

const ev = (id: string, startsAt: string, over: Record<string, unknown> = {}) => ({
  id,
  title: "Sunday XD",
  startsAt,
  endsAt: startsAt,
  rsvpCloseAt: startsAt,
  location: "Hall A",
  capacity: 16,
  maxGuestsPerMember: 1,
  adhocFee: 100,
  status: "scheduled",
  ...over,
});

const listing = (
  over: {
    series?: Record<string, unknown>;
    occurrences?: unknown[];
    canEditAdminFields?: boolean;
  } = {},
) => ({
  series: series(over.series),
  term: { id: "t1", name: "Spring", status: "draft", startsOn: "2027-03-01", endsOn: "2027-04-30" },
  occurrences: over.occurrences ?? [
    { date: "2027-03-21", skipped: false, event: ev("e1", "2027-03-21T18:00:00.000Z") },
    { date: "2027-03-28", skipped: false, event: null },
    { date: "2027-04-04", skipped: true, event: null },
  ],
  canEditAdminFields: over.canEditAdminFields ?? true,
});

let calls: Call[];

/** Each key maps to one reply or a queue of replies (consumed in order, last one sticks). */
function stub(routes: Record<string, Reply | Reply[]>) {
  calls = [];
  const queues = new Map<string, Reply[]>(
    Object.entries(routes).map(([k, v]): [string, Reply[]] => [
      k,
      Array.isArray(v) ? (v as Reply[]) : [v],
    ]),
  );
  configureApiClient({
    fetch: vi.fn((input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = input.replace("/api/v1", "");
      calls.push({
        method,
        path,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        key: new Headers(init?.headers).get("Idempotency-Key"),
      });
      const queue = queues.get(`${method} ${path}`);
      if (!queue) return Promise.resolve(new Response("no stub", { status: 500 }));
      const reply = (queue.length > 1 ? queue.shift() : queue[0]) ?? {};
      const { status, body } =
        "status" in reply
          ? (reply as { status: number; body: unknown })
          : { status: 200, body: reply };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  });
}

const renderPage = (flags: Record<string, boolean> = { events: true }) =>
  render(
    <FeatureFlagsProvider flags={flags}>
      <ToastProvider>
        <SchedulePage />
      </ToastProvider>
    </FeatureFlagsProvider>,
  );

const sent = (method: string, path: string) =>
  calls.filter((c) => c.method === method && c.path === path);

beforeEach(() => {
  window.history.pushState({}, "", "/admin/terms/series/s1/schedule");
});

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("schedule route", () => {
  it("is registered", () => {
    expect(registeredFrontendRoutes().map((r) => r.path)).toContain(
      "/admin/terms/series/:id/schedule",
    );
  });

  it("stays dark while the events flag is off", () => {
    stub({});
    renderPage({});
    expect(screen.getByText(/not available yet/i)).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
});

describe("SchedulePage", () => {
  it("lists occurrences in Stockholm time with their state", async () => {
    stub({ "GET /series/s1/occurrences": listing() });
    renderPage();
    expect(await screen.findByRole("heading", { name: /Sunday XD Schedule/ })).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(within(items[0]!).getByText(/19:00/)).toBeTruthy();
    expect(within(items[0]!).getByText("Scheduled")).toBeTruthy();
    expect(within(items[1]!).getByText("Not Generated")).toBeTruthy();
    expect(within(items[2]!).getByText("Skipped")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  });

  it("shows custom titles only when differing from series name and highlights custom drop-in fees", async () => {
    stub({
      "GET /series/s1/occurrences": listing({
        series: { name: "Thursday Badminton", adhocFee: 100 },
        occurrences: [
          {
            date: "2027-03-18",
            skipped: false,
            event: ev("e1", "2027-03-18T18:00:00.000Z", {
              title: "Thursday Badminton",
              adhocFee: 100,
            }),
          },
          {
            date: "2027-03-25",
            skipped: false,
            event: ev("e2", "2027-03-25T18:00:00.000Z", {
              title: "Thursday Badminton (Feather)",
              adhocFee: 120,
            }),
          },
          {
            date: "2027-04-01",
            skipped: false,
            event: ev("e3", "2027-04-01T18:00:00.000Z", {
              title: "Thursday Badminton (Open)",
              adhocFee: 0,
            }),
          },
        ],
      }),
    });
    renderPage();
    expect(
      await screen.findByRole("heading", { name: /Thursday Badminton Schedule/ }),
    ).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);

    // Default title matches series name -> not repeated on card; default fee is plain text
    expect(within(items[0]!).queryByText("Thursday Badminton")).toBeNull();
    expect(items[0]!.textContent).toContain("Hall A · 16 spots · 100 kr");
    expect(items[0]!.querySelector(".bcq-occ-fee--custom")).toBeNull();

    // Custom title shown + differing fee highlighted
    expect(within(items[1]!).getByText("Thursday Badminton (Feather)")).toBeTruthy();
    const customFeeEl = items[1]!.querySelector(".bcq-occ-fee--custom");
    expect(customFeeEl?.textContent).toBe("120 kr");

    // 0 kr renders as Free and is highlighted because series default is 100
    expect(within(items[2]!).getByText("Thursday Badminton (Open)")).toBeTruthy();
    const freeFeeEl = items[2]!.querySelector(".bcq-occ-fee--custom");
    expect(freeFeeEl?.textContent).toBe("Free");
  });

  it("generates events and reloads", async () => {
    stub({
      "GET /series/s1/occurrences": listing(),
      "POST /series/s1/generate-events": { created: 1, events: [] },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Generate Events" }));
    await waitFor(() => {
      expect(sent("POST", "/series/s1/generate-events")).toHaveLength(1);
    });
    await waitFor(() => {
      expect(sent("GET", "/series/s1/occurrences").length).toBeGreaterThan(1);
    });
    expect(await screen.findByText(/1 event created/i)).toBeTruthy();
  });

  it("excludes skipped dates from the occurrence count and keeps their switches visible", async () => {
    stub({ "GET /series/s1/occurrences": listing() });
    renderPage();
    expect(await screen.findByRole("heading", { name: "Occurrences (2)" })).toBeTruthy();
    expect(screen.getByText("Skipped")).toBeTruthy();
    expect(screen.getByRole("switch", { name: /Skip .*4 Apr/ })).toHaveProperty("checked", true);
  });

  it("saves skip-dates from the switches", async () => {
    stub({
      "GET /series/s1/occurrences": listing(),
      "PUT /series/s1/skip-dates": { skipDates: ["2027-03-28", "2027-04-04"] },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("switch", { name: /Skip .*28/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save Skip-Dates" }));
    await waitFor(() => {
      expect(sent("PUT", "/series/s1/skip-dates")).toHaveLength(1);
    });
    expect(sent("PUT", "/series/s1/skip-dates")[0]!.body).toEqual({
      skipDates: ["2027-03-28", "2027-04-04"],
    });
  });

  it("confirms before removing a generated draft occurrence and shows it as skipped", async () => {
    const date = "2027-03-21";
    stub({
      "GET /series/s1/occurrences": [
        listing({
          occurrences: [
            { date, skipped: false, event: ev("e1", `${date}T18:00:00Z`), canSkipDraftEvent: true },
          ],
        }),
        listing({
          series: { skipDates: [date, "2027-04-04"] },
          occurrences: [{ date, skipped: true, event: null }],
        }),
      ],
      "PUT /series/s1/skip-dates": { skipDates: [date, "2027-04-04"] },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("switch", { name: /Skip .*21/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save Skip-Dates" }));
    const review = screen.getByRole("dialog", { name: "Remove Draft Occurrence?" });
    expect(within(review).getByText(/21 Mar/)).toBeTruthy();
    expect(sent("PUT", "/series/s1/skip-dates")).toHaveLength(0);
    fireEvent.click(within(review).getByRole("button", { name: "Remove and Skip" }));
    expect(await screen.findByText("Skipped")).toBeTruthy();
    const [request] = sent("PUT", "/series/s1/skip-dates");
    expect(request?.key).toBeTruthy();
    expect(request).toMatchObject({
      body: { skipDates: [date, "2027-04-04"], removeDraftEventIds: ["e1"] },
    });
  });

  it("hides Save Skip-Dates while locked and unmodified, and overrides via confirmation sheet", async () => {
    stub({
      "GET /series/s1/occurrences": listing({ series: { skipDatesLocked: true } }),
      "PUT /series/s1/skip-dates": [
        { status: 409, body: { error: "skip_dates_locked" } },
        { skipDates: ["2027-04-04"] },
      ],
    });
    renderPage();
    expect(await screen.findByText(/locked because passes are on sale/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save Skip-Dates" })).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: /Skip .*28/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save Skip-Dates" }));

    const confirm = await screen.findByRole("dialog", { name: "Override Locked Skip-Dates?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Save Anyway" }));
    await waitFor(() => {
      expect(sent("PUT", "/series/s1/skip-dates")).toHaveLength(2);
    });
    expect(sent("PUT", "/series/s1/skip-dates")[1]!.body).toMatchObject({ overrideLock: true });
  });

  it("edits an occurrence and asks before saving a capacity below passes sold", async () => {
    stub({
      "GET /series/s1/occurrences": listing(),
      "PATCH /series/s1/occurrences/e1": [
        { status: 409, body: { error: "cap_below_passes_sold", passCap: 4, passesSold: 5 } },
        { event: ev("e1", "2027-03-21T18:00:00.000Z", { capacity: 4 }) },
      ],
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /Edit .*21/ }));
    const dialog = screen.getByRole("dialog", { name: "Edit Occurrence" });
    fireEvent.change(within(dialog).getByLabelText("Capacity"), { target: { value: "4" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    const confirm = await screen.findByRole("dialog", { name: "Override Pass Cap?" });
    expect(confirm.textContent).toMatch(/4.*5 passes/);
    expect(sent("PATCH", "/series/s1/occurrences/e1")[0]!.body).toEqual({ capacity: 4 });
    fireEvent.click(within(confirm).getByRole("button", { name: "Save Anyway" }));
    await waitFor(() => {
      expect(sent("PATCH", "/series/s1/occurrences/e1")).toHaveLength(2);
    });
    expect(sent("PATCH", "/series/s1/occurrences/e1")[1]!.body).toEqual({
      capacity: 4,
      overrideCapBelowSold: true,
    });
  });

  it("lets admins edit Title and Drop-In Fee and sends only the changed fields", async () => {
    stub({
      "GET /series/s1/occurrences": listing({
        canEditAdminFields: true,
      }),
      "PATCH /series/s1/occurrences/e1": {
        event: ev("e1", "2027-03-21T18:00:00.000Z", {
          title: "Sunday XD (Feather)",
          adhocFee: 140,
        }),
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /Edit .*21/ }));
    const dialog = screen.getByRole("dialog", { name: "Edit Occurrence" });

    const titleInput = within(dialog).getByLabelText<HTMLInputElement>("Title");
    const feeInput = within(dialog).getByLabelText<HTMLInputElement>("Drop-In Fee (kr)");
    const saveBtn = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Save" });
    expect(titleInput.value).toBe("Sunday XD");
    expect(feeInput.value).toBe("100");
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(titleInput, { target: { value: "   " } });
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    expect(await screen.findByText(/Title must be 1 to 120 characters/i)).toBeTruthy();
    expect(sent("PATCH", "/series/s1/occurrences/e1")).toHaveLength(0);

    fireEvent.change(titleInput, { target: { value: "  Sunday XD (Feather)  " } });
    fireEvent.change(feeInput, { target: { value: "-5" } });
    fireEvent.click(saveBtn);
    expect(await screen.findByText(/whole number up to 100 000 kr/i)).toBeTruthy();
    expect(sent("PATCH", "/series/s1/occurrences/e1")).toHaveLength(0);

    fireEvent.change(feeInput, { target: { value: "140" } });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(sent("PATCH", "/series/s1/occurrences/e1")).toHaveLength(1);
    });
    expect(sent("PATCH", "/series/s1/occurrences/e1")[0]!.body).toEqual({
      title: "Sunday XD (Feather)",
      adhocFee: 140,
    });
  });

  it("hides Select and admin-only edit fields for captains", async () => {
    stub({
      "GET /series/s1/occurrences": listing({
        canEditAdminFields: false,
        occurrences: [
          { date: "2027-03-21", skipped: false, event: ev("e1", "2027-03-21T18:00:00.000Z") },
          { date: "2027-03-28", skipped: false, event: ev("e2", "2027-03-28T18:00:00.000Z") },
        ],
      }),
      "PATCH /series/s1/occurrences/e1": {
        event: ev("e1", "2027-03-21T18:00:00.000Z", { location: "Hall B" }),
      },
    });
    renderPage();
    await screen.findByRole("heading", { name: /Sunday XD Schedule/ });

    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Edit .*21/ }));
    const dialog = screen.getByRole("dialog", { name: "Edit Occurrence" });

    expect(within(dialog).getByLabelText("Location")).toBeTruthy();
    expect(within(dialog).getByLabelText("Guests Per Member")).toBeTruthy();
    expect(within(dialog).queryByLabelText("Title")).toBeNull();
    expect(within(dialog).queryByLabelText("Drop-In Fee (kr)")).toBeNull();
    expect(within(dialog).queryByLabelText("Start Time")).toBeNull();
    expect(within(dialog).queryByLabelText("Capacity")).toBeNull();

    fireEvent.change(within(dialog).getByLabelText("Location"), { target: { value: "Hall B" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(sent("PATCH", "/series/s1/occurrences/e1")).toHaveLength(1);
    });
    expect(sent("PATCH", "/series/s1/occurrences/e1")[0]!.body).toEqual({ location: "Hall B" });
  });

  it("supports multi-select batch edit for admins and sends only non-blank fields", async () => {
    stub({
      "GET /series/s1/occurrences": listing({
        canEditAdminFields: true,
        series: { name: "Thursday Badminton", adhocFee: 100 },
        occurrences: [
          {
            date: "2027-03-18",
            skipped: false,
            event: ev("e1", "2027-03-18T18:00:00.000Z", { title: "Thursday Badminton" }),
          },
          {
            date: "2027-03-25",
            skipped: false,
            event: ev("e2", "2027-03-25T18:00:00.000Z", { title: "Thursday Badminton" }),
          },
          { date: "2027-04-01", skipped: false, event: null },
        ],
      }),
      "PATCH /series/s1/occurrences/e1": {
        event: ev("e1", "2027-03-18T18:00:00.000Z", {
          title: "Thursday Badminton (Feather)",
          adhocFee: 120,
        }),
      },
      "PATCH /series/s1/occurrences/e2": {
        event: ev("e2", "2027-03-25T18:00:00.000Z", {
          title: "Thursday Badminton (Feather)",
          adhocFee: 120,
        }),
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Select" }));

    // Only the 2 scheduled nights are selectable checkboxes; Edit & Save Skip-Dates buttons are hidden
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /^Edit / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save Skip-Dates" })).toBeNull();

    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);

    const bar = screen.getByRole("region", { name: "Selected occurrences" });
    expect(within(bar).getByText("2 Nights Selected")).toBeTruthy();

    // Header toggles to Clear when all scheduled nights are selected
    expect(screen.getByRole("button", { name: "Clear" })).toBeTruthy();

    fireEvent.click(within(bar).getByRole("button", { name: "Edit Selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit 2 Nights" });
    const updateBtn = within(dialog).getByRole<HTMLButtonElement>("button", {
      name: "Update 2 Nights",
    });
    expect(updateBtn.disabled).toBe(true);

    fireEvent.change(within(dialog).getByLabelText("Title"), {
      target: { value: "Thursday Badminton (Feather)" },
    });
    fireEvent.change(within(dialog).getByLabelText("Drop-In Fee (kr)"), {
      target: { value: "100001" },
    });
    expect(updateBtn.disabled).toBe(false);

    fireEvent.click(updateBtn);
    expect(await screen.findByText(/whole number up to 100 000 kr/i)).toBeTruthy();
    expect(sent("PATCH", "/series/s1/occurrences/e1")).toHaveLength(0);
    expect(sent("PATCH", "/series/s1/occurrences/e2")).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("Drop-In Fee (kr)"), {
      target: { value: "120" },
    });
    fireEvent.click(updateBtn);

    await waitFor(() => {
      expect(sent("PATCH", "/series/s1/occurrences/e1")).toHaveLength(1);
      expect(sent("PATCH", "/series/s1/occurrences/e2")).toHaveLength(1);
    });
    expect(sent("PATCH", "/series/s1/occurrences/e1")[0]!.body).toEqual({
      title: "Thursday Badminton (Feather)",
      adhocFee: 120,
    });
    expect(sent("PATCH", "/series/s1/occurrences/e2")[0]!.body).toEqual({
      title: "Thursday Badminton (Feather)",
      adhocFee: 120,
    });
    await waitFor(() => {
      expect(sent("GET", "/series/s1/occurrences").length).toBeGreaterThan(1);
    });
    expect(await screen.findByText("Updated 2 nights")).toBeTruthy();
  });

  it("reports partial failures honestly during batch edit and reloads", async () => {
    stub({
      "GET /series/s1/occurrences": listing({
        canEditAdminFields: true,
        occurrences: [
          { date: "2027-03-21", skipped: false, event: ev("e1", "2027-03-21T18:00:00.000Z") },
          { date: "2027-03-28", skipped: false, event: ev("e2", "2027-03-28T18:00:00.000Z") },
        ],
      }),
      "PATCH /series/s1/occurrences/e1": {
        event: ev("e1", "2027-03-21T18:00:00.000Z", { adhocFee: 130 }),
      },
      "PATCH /series/s1/occurrences/e2": {
        status: 409,
        body: { error: "event_closed" },
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Selected" }));

    const dialog = screen.getByRole("dialog", { name: "Edit 2 Nights" });
    fireEvent.change(within(dialog).getByLabelText("Drop-In Fee (kr)"), {
      target: { value: "130" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Update 2 Nights" }));

    expect(await screen.findByText("Updated 1 of 2 nights; 1 couldn't be updated")).toBeTruthy();
    await waitFor(() => {
      expect(sent("GET", "/series/s1/occurrences").length).toBeGreaterThan(1);
    });
  });

  it("U-B3: sets My Series back target for captains and series name back target for admins", async () => {
    stub({ "GET /series/s1/occurrences": listing({ canEditAdminFields: false }) });
    render(
      <FeatureFlagsProvider flags={{ events: true }}>
        <ToastProvider>
          <AppShell path="/admin/terms/series/s1/schedule" isAdmin={false}>
            <SchedulePage />
          </AppShell>
        </ToastProvider>
      </FeatureFlagsProvider>,
    );
    expect(await screen.findByRole("heading", { name: /Sunday XD Schedule/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "My Series" })).toBeTruthy();
    cleanup();

    stub({ "GET /series/s1/occurrences": listing({ canEditAdminFields: true }) });
    render(
      <FeatureFlagsProvider flags={{ events: true }}>
        <ToastProvider>
          <AppShell path="/admin/terms/series/s1/schedule" isAdmin>
            <SchedulePage />
          </AppShell>
        </ToastProvider>
      </FeatureFlagsProvider>,
    );
    expect(await screen.findByRole("heading", { name: /Sunday XD Schedule/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sunday XD" })).toBeTruthy();
  });
});
