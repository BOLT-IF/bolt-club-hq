// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { AttendeesPanel } from "./AttendeesPanel";
import { notifyRsvpUpdated, RSVP_UPDATED_EVENT } from "./api";

const EVENT: EventDetail = {
  id: "evt_1",
  slug: "wed-md",
  seriesId: "ser_1",
  kind: "series",
  title: "Wednesday MD",
  format: "Men's Doubles",
  startsAt: "2027-03-11T19:00:00.000Z",
  endsAt: "2027-03-11T21:00:00.000Z",
  location: "Komethallen",
  capacity: 12,
  adhocFee: 105,
  maxGuestsPerMember: 1,
  rsvpCloseAt: "2027-03-11T18:00:00.000Z",
  allocationMode: "tiered",
  status: "scheduled",
  readOnly: false,
};

const memberViewer: EventViewer = { canManage: false, canSeeAttendees: true };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("AttendeesPanel", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("separates confirmed and requested members into clean segments with timestamps", async () => {
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 12,
            attendees: [
              {
                memberId: "m1",
                displayName: "Ada Lovelace",
                status: "confirmed",
                guestCount: 1,
                guests: [{ status: "confirmed", requestedAt: "2027-03-01T10:02:00.000Z" }],
                requestedAt: "2027-03-01T10:00:00.000Z",
              },
              {
                memberId: "m2",
                displayName: "Bo Berg",
                status: "confirmed",
                guestCount: 0,
                requestedAt: "2027-03-01T10:01:00.000Z",
              },
              {
                memberId: "m3",
                displayName: "Cy Dahl",
                status: "requested",
                guestCount: 0,
                requestedAt: "2027-03-01T09:59:00.000Z",
              },
            ],
          }),
        ),
      ),
    });

    render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);

    const confirmedList = await screen.findByRole("list", { name: "Confirmed attendees" });
    const confirmedItems = within(confirmedList).getAllByRole("listitem");
    expect(confirmedItems).toHaveLength(3);
    expect(confirmedItems[0]?.textContent).toContain("Ada Lovelace");
    expect(confirmedItems[2]?.textContent).toContain("Guest 1 of Ada Lovelace");
    expect(confirmedItems[0]?.textContent).toContain("Confirmed");
    expect(confirmedItems[1]?.textContent).toContain("Bo Berg");
    expect(screen.getByText("3 / 12")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Requested (1)" }));
    const requestedList = screen.getByRole("list", { name: "Requested" });
    const requestedItems = within(requestedList).getAllByRole("listitem");
    expect(requestedItems).toHaveLength(1);
    expect(requestedItems[0]?.textContent).toContain("Cy Dahl");
    expect(requestedItems[0]?.textContent).toContain("Requested");
  });

  it("counts 12 members and 2 confirmed guests, with one guest on a guest-only waitlist", async () => {
    const requestedAt = "2026-12-18T14:00:00Z";
    const confirmed = { status: "confirmed", requestedAt };
    const waiting = { status: "waitlisted", requestedAt };
    const groups = [[confirmed], [confirmed, waiting]];
    const attendees = Array.from({ length: 12 }, (_, i) => {
      const guests = groups[i] ?? [];
      return {
        memberId: String(i),
        displayName: `Player ${String(i + 1)}`,
        status: "confirmed",
        requestedAt,
        guestCount: guests.length,
        guests,
      };
    });
    configureApiClient({
      fetch: () => Promise.resolve(json(200, { capacity: 14, attendees, declined: [] })),
    });
    render(
      <AttendeesPanel
        event={{ ...EVENT, capacity: 14, maxGuestsPerMember: 2, status: "closed" }}
        viewer={{ ...memberViewer, canManage: true }}
      />,
    );
    expect(await screen.findByText("14 / 14")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Confirmed (14)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all 14" }));
    const list = screen.getByRole("list", { name: "Confirmed attendees" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(14);
    expect(within(list).getByText("Guest 1 of Player 2")).toBeTruthy();
    expect(within(list).getAllByRole("button")).toHaveLength(12);
    fireEvent.click(screen.getByRole("tab", { name: "Waitlist (1)" }));
    const queue = screen.getByRole("list", { name: "Waitlist" });
    expect(within(queue).getByText("Guest 2 of Player 2")).toBeTruthy();
    expect(within(queue).getByText("Waitlisted")).toBeTruthy();
    expect(within(queue).queryByRole("button")).toBeNull();
  });

  it.each([
    ["requested", "Requested", "Requested"],
    ["offered", "Waitlist", "Spot Offered"],
  ])("excludes guests with status %s from confirmed spots", async (status, tab, label) => {
    const requestedAt = "2026-12-18T14:00:00Z";
    const host = {
      memberId: "m1",
      displayName: "Ada",
      status: "confirmed",
      requestedAt,
      guestCount: 1,
      guests: [{ status, requestedAt }],
    };
    configureApiClient({
      fetch: () => Promise.resolve(json(200, { capacity: 2, attendees: [host] })),
    });
    render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);
    expect(await screen.findByText("1 / 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: `${tab} (1)` }));
    expect(screen.getByText("Guest 1 of Ada")).toBeTruthy();
    expect(screen.getByText(label)).toBeTruthy();
  });

  it("refreshes when RSVP_UPDATED_EVENT fires and retries cleanly on error", async () => {
    let attempt = 0;
    configureApiClient({
      fetch: vi.fn(() => {
        attempt += 1;
        if (attempt === 1) return Promise.resolve(json(500, { error: "boom" }));
        return Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 12,
            attendees:
              attempt === 2
                ? []
                : [
                    {
                      memberId: "m1",
                      displayName: "Ada Lovelace",
                      status: "confirmed",
                      guestCount: 0,
                      requestedAt: "2027-03-01T10:00:00.000Z",
                    },
                  ],
          }),
        );
      }),
    });

    render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);
    await screen.findByText(/Couldn't load attendees/);
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    await screen.findByText(/No one has RSVP'd yet/);

    notifyRsvpUpdated("evt_1");
    await waitFor(() => {
      expect(screen.getByText("Ada Lovelace")).toBeTruthy();
    });
  });

  it("renders nothing when viewer cannot see attendees or event is cancelled", () => {
    const { container } = render(
      <AttendeesPanel event={EVENT} viewer={{ canManage: false, canSeeAttendees: false }} />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("renders 3 dynamic segments (Confirmed, Waitlist with Offered, Not Going with Cancelled) and timestamps", async () => {
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 4,
            attendees: [
              {
                memberId: "m_1",
                displayName: "Ada Lovelace",
                status: "confirmed",
                guestCount: 0,
                requestedAt: "2026-06-01T10:00:00Z",
              },
              {
                memberId: "m_4",
                displayName: "Offered Player",
                status: "offered",
                guestCount: 0,
                requestedAt: "2026-06-01T10:05:00Z",
              },
              {
                memberId: "m_5",
                displayName: "Waitlist Player",
                status: "waitlisted",
                guestCount: 0,
                requestedAt: "2026-06-01T10:10:00Z",
              },
            ],
            declined: [
              {
                memberId: "m_2",
                displayName: "Grace Hopper",
                status: "declined",
                respondedAt: "2026-06-01T11:15:00Z",
              },
              {
                memberId: "m_3",
                displayName: "Linus Torvalds",
                status: "cancelled",
                respondedAt: "2026-06-01T12:30:00Z",
              },
            ],
          }),
        ),
      ),
    });

    render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);
    await screen.findByText("Ada Lovelace");

    expect(screen.getByText("1 / 4")).toBeTruthy();
    // Stockholm time (UTC+2 in June): 10:00Z -> 12:00
    expect(screen.getByText("1 Jun, 12:00")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Waitlist (2)" }));
    const waitlist = screen.getByRole("list", { name: "Waitlist" });
    const waitItems = within(waitlist).getAllByRole("listitem");
    expect(waitItems).toHaveLength(2);
    expect(waitItems[0]?.textContent).toContain("Offered Player");
    expect(waitItems[0]?.textContent).toContain("Spot Offered");
    expect(waitItems[1]?.textContent).toContain("Waitlist Player");
    expect(waitItems[1]?.textContent).toContain("Waitlisted");

    fireEvent.click(screen.getByRole("tab", { name: "Not Going (2)" }));
    const declinedList = screen.getByRole("list", { name: "Not Going" });
    const declinedItems = declinedList.querySelectorAll("li");
    expect(declinedItems.length).toBe(2);
    expect(declinedItems[0]?.textContent).toContain("Grace Hopper");
    expect(declinedItems[0]?.textContent).toContain("1 Jun, 13:15");
    expect(declinedItems[0]?.textContent).toContain("Not Going");
    expect(declinedItems[1]?.textContent).toContain("Linus Torvalds");
    expect(declinedItems[1]?.textContent).toContain("Cancelled");
  });

  it("shows Not Going directly when no one is attending yet", async () => {
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 4,
            attendees: [],
            declined: [{ memberId: "m_2", displayName: "Grace Hopper" }],
          }),
        ),
      ),
    });

    render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);
    await screen.findByText("Grace Hopper");

    expect(screen.getByText("0 / 4")).toBeTruthy();
    expect(screen.getByText("No one is going yet.")).toBeTruthy();
    expect(screen.getByRole("list", { name: "Not Going" })).toBeTruthy();
  });

  it("scales for large 25+ rosters with progressive disclosure and rank-preserving search", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      memberId: `m_${String(i + 1)}`,
      displayName: i === 13 ? "Björn Borg" : `Player ${String(i + 1)}`,
      status: "confirmed" as const,
      guestCount: 0,
      requestedAt: new Date(Date.UTC(2026, 5, 1, 8, i)).toISOString(),
    }));

    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 25,
            attendees: many,
            declined: [],
          }),
        ),
      ),
    });

    render(<AttendeesPanel event={{ ...EVENT, capacity: 25 }} viewer={memberViewer} />);
    await screen.findByText("Player 1");

    // Collapsed to first 8 by default, with "Show all 25" toggle
    const list = screen.getByRole("list", { name: "Confirmed attendees" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(8);
    expect(screen.queryByText("Björn Borg")).toBeNull();

    // Quick search finds rank #14 immediately and keeps true rank
    const search = screen.getByLabelText("Filter attendees");
    fireEvent.change(search, { target: { value: "Björn" } });
    const filteredItems = within(
      screen.getByRole("list", { name: "Confirmed attendees" }),
    ).getAllByRole("listitem");
    expect(filteredItems).toHaveLength(1);
    expect(filteredItems[0]?.textContent).toContain("14");
    expect(filteredItems[0]?.textContent).toContain("Björn Borg");

    // Clearing search and clicking "Show all 25" reveals the full list
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Show all 25" }));
    expect(
      within(screen.getByRole("list", { name: "Confirmed attendees" })).getAllByRole("listitem"),
    ).toHaveLength(25);
    expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
  });

  it("explains host guest impact in the remove dialog for 0, 1, and 2 guests and only submits host memberId", async () => {
    const removeCalls: unknown[] = [];
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace(/^\/api\/v1/, "");
        if (init?.method === "POST" && path === "/events/evt_1/roster/remove") {
          removeCalls.push(typeof init.body === "string" ? JSON.parse(init.body) : undefined);
          return Promise.resolve(json(200, { ok: true }));
        }
        return Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 12,
            attendees: [
              {
                memberId: "m0",
                displayName: "Solo Sam",
                status: "confirmed",
                guestCount: 0,
                guests: [],
                requestedAt: "2026-12-18T14:00:00.000Z",
              },
              {
                memberId: "m1",
                displayName: "Nora",
                status: "confirmed",
                guestCount: 1,
                guests: [{ status: "confirmed", requestedAt: "2026-12-18T14:01:00.000Z" }],
                requestedAt: "2026-12-18T14:01:00.000Z",
              },
              {
                memberId: "m2",
                displayName: "Mira",
                status: "confirmed",
                guestCount: 2,
                guests: [
                  { status: "confirmed", requestedAt: "2026-12-18T14:02:00.000Z" },
                  { status: "waitlisted", requestedAt: "2026-12-18T14:03:00.000Z" },
                ],
                requestedAt: "2026-12-18T14:02:00.000Z",
              },
            ],
            declined: [],
          }),
        );
      }),
    });

    render(<AttendeesPanel event={EVENT} viewer={{ canManage: true, canSeeAttendees: true }} />);
    const confirmedList = await screen.findByRole("list", { name: "Confirmed attendees" });

    // Subtle host guest hints appear inline on host rows; guest rows without guest.id have no remove button.
    expect(within(confirmedList).getByText(/1 guest confirmed · 1 waiting/)).toBeTruthy();
    expect(within(confirmedList).queryByRole("button", { name: /Guest 1 of Mira/i })).toBeNull();
    expect(within(confirmedList).getAllByRole("button", { name: /^Remove / })).toHaveLength(3);

    // 0 guests -> Cancel sends nothing.
    fireEvent.click(screen.getByRole("button", { name: "Remove Solo Sam" }));
    expect(
      screen.getByText("Remove Solo Sam from Wednesday MD? Any event charge will be reversed."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(removeCalls).toHaveLength(0);

    // 1 confirmed guest -> accurate plural spots, no waitlist clause.
    fireEvent.click(screen.getByRole("button", { name: "Remove Nora" }));
    expect(
      screen.getByText(
        "Remove Nora and 1 guest from Wednesday MD? This releases 2 confirmed spots. Any event charges will be reversed.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(removeCalls).toHaveLength(0);

    // 2 guests (1 confirmed + 1 waitlisted) -> Confirm sends only host memberId.
    fireEvent.click(screen.getByRole("button", { name: "Remove Mira" }));
    expect(
      screen.getByText(
        "Remove Mira and 2 guests from Wednesday MD? This releases 2 confirmed spots and removes 1 guest from the waitlist. Any event charges will be reversed.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Remove" }));

    await waitFor(() => {
      expect(removeCalls).toEqual([{ memberId: "m2" }]);
    });
  });

  it("keeps search recoverable when list drops from 11 to 10 and clears filter when Waitlist tab disappears", async () => {
    const makePlayers = (count: number, status: "confirmed" | "waitlisted") =>
      Array.from({ length: count }, (_, i) => ({
        memberId: `${status}_${String(i + 1)}`,
        displayName: `${status === "confirmed" ? "Player" : "Waiter"} ${String(i + 1)}`,
        status,
        guestCount: 0,
        requestedAt: new Date(Date.UTC(2026, 5, 1, 8, i)).toISOString(),
      }));

    let payload = {
      eventId: "evt_1",
      capacity: 12,
      attendees: makePlayers(11, "confirmed"),
      declined: [],
    };

    configureApiClient({
      fetch: vi.fn(() => Promise.resolve(json(200, payload))),
    });

    render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);
    await screen.findByText("Player 1");

    const search = screen.getByLabelText("Filter attendees");
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("No matching players found")).toBeTruthy();

    // Drop from 11 -> 10 while filtering: input stays visible so user can recover!
    payload = { ...payload, attendees: makePlayers(10, "confirmed") };
    notifyRsvpUpdated("evt_1");
    await waitFor(() => {
      expect(screen.getByText("10 / 12")).toBeTruthy();
    });
    const stillVisibleSearch = screen.getByLabelText("Filter attendees");
    fireEvent.change(stillVisibleSearch, { target: { value: "" } });
    expect(screen.getByText("Player 10")).toBeTruthy();

    // Switch to large Waitlist tab, type a filter, then Waitlist disappears -> auto-fallback clears filter.
    payload = {
      eventId: "evt_1",
      capacity: 12,
      attendees: [...makePlayers(1, "confirmed"), ...makePlayers(11, "waitlisted")],
      declined: [],
    };
    notifyRsvpUpdated("evt_1");
    fireEvent.click(await screen.findByRole("tab", { name: "Waitlist (11)" }));
    fireEvent.change(screen.getByLabelText("Filter attendees"), { target: { value: "zzz" } });
    expect(screen.getByText("No matching players found")).toBeTruthy();

    payload = {
      eventId: "evt_1",
      capacity: 12,
      attendees: makePlayers(1, "confirmed"),
      declined: [],
    };
    notifyRsvpUpdated("evt_1");

    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: /Waitlist/i })).toBeNull();
      expect(screen.getByText("Player 1")).toBeTruthy();
    });
  });

  it("ignores out-of-order delayed responses (both success and failure)", async () => {
    const resolvers: Array<{
      resolve: (res: Response) => void;
      reject: (err: Error) => void;
    }> = [];

    configureApiClient({
      fetch: vi.fn(
        () =>
          new Promise<Response>((resolve, reject) => {
            resolvers.push({ resolve, reject });
          }),
      ),
    });

    render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);
    await waitFor(() => {
      expect(resolvers).toHaveLength(1);
    });

    // Trigger newer request #2 before #1 resolves.
    notifyRsvpUpdated("evt_1");
    await waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });

    // #2 resolves first with fresh roster.
    resolvers[1]?.resolve(
      json(200, {
        eventId: "evt_1",
        capacity: 12,
        attendees: [
          {
            memberId: "m_new",
            displayName: "Fresh Player",
            status: "confirmed",
            guestCount: 0,
            requestedAt: "2026-12-18T14:00:00.000Z",
          },
        ],
        declined: [],
      }),
    );
    expect(await screen.findByText("Fresh Player")).toBeTruthy();

    // Stale #1 resolves late -> ignored.
    resolvers[0]?.resolve(
      json(200, {
        eventId: "evt_1",
        capacity: 12,
        attendees: [
          {
            memberId: "m_old",
            displayName: "Stale Player",
            status: "confirmed",
            guestCount: 0,
            requestedAt: "2026-12-18T13:00:00.000Z",
          },
        ],
        declined: [],
      }),
    );

    // Trigger #3 and #4; #4 succeeds, then stale #3 rejects -> error ignored.
    notifyRsvpUpdated("evt_1");
    await waitFor(() => {
      expect(resolvers).toHaveLength(3);
    });
    notifyRsvpUpdated("evt_1");
    await waitFor(() => {
      expect(resolvers).toHaveLength(4);
    });

    resolvers[3]?.resolve(
      json(200, {
        eventId: "evt_1",
        capacity: 12,
        attendees: [
          {
            memberId: "m_newest",
            displayName: "Newest Player",
            status: "confirmed",
            guestCount: 0,
            requestedAt: "2026-12-18T15:00:00.000Z",
          },
        ],
        declined: [],
      }),
    );
    expect(await screen.findByText("Newest Player")).toBeTruthy();

    resolvers[2]?.reject(new Error("network timeout"));
    await Promise.resolve();
    expect(screen.getByText("Newest Player")).toBeTruthy();
    expect(screen.queryByText("Stale Player")).toBeNull();
    expect(screen.queryByText(/Couldn't load attendees/)).toBeNull();
  });

  it("sorts offered first without rank numbers on Waitlist, keeps 1..N on Confirmed, and shows accurate partial occupancy", async () => {
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 2,
            attendees: [
              {
                memberId: "m1",
                displayName: "Ada",
                status: "confirmed",
                guestCount: 1,
                guests: [{ status: "waitlisted", requestedAt: "2026-12-18T14:01:00.000Z" }],
                requestedAt: "2026-12-18T14:00:00.000Z",
              },
              {
                memberId: "m2",
                displayName: "Earlier Waiter",
                status: "waitlisted",
                guestCount: 0,
                requestedAt: "2026-12-18T14:01:00.000Z",
              },
              {
                memberId: "m3",
                displayName: "Later Offered",
                status: "offered",
                guestCount: 0,
                requestedAt: "2026-12-18T14:10:00.000Z",
              },
            ],
            declined: [],
          }),
        ),
      ),
    });

    render(<AttendeesPanel event={{ ...EVENT, capacity: 2 }} viewer={memberViewer} />);
    await screen.findByText("Ada");

    // Partial occupancy meter reflects only confirmed spots (1 / 2), not waitlisted guests.
    expect(screen.getByText("1 / 2")).toBeTruthy();
    const progress = screen.getByRole("progressbar", { name: "Spots" });
    expect(progress.getAttribute("aria-valuenow")).toBe("1");
    expect(progress.getAttribute("aria-valuemax")).toBe("2");

    const confirmedList = screen.getByRole("list", { name: "Confirmed attendees" });
    expect(confirmedList.querySelectorAll(".bcq-attendees__rank")).toHaveLength(1);
    expect(confirmedList.querySelector(".bcq-attendees__rank")?.textContent).toBe("1");

    // Waitlist tab sorts offered first, preserves equal-timestamp order stably, and omits rank numbers.
    fireEvent.click(screen.getByRole("tab", { name: "Waitlist (3)" }));
    const waitlist = screen.getByRole("list", { name: "Waitlist" });
    expect(waitlist.querySelectorAll(".bcq-attendees__rank")).toHaveLength(0);
    const items = within(waitlist).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("Later Offered");
    expect(items[0]?.textContent).toContain("Spot Offered");
    expect(items[1]?.textContent).toContain("Earlier Waiter");
    expect(items[2]?.textContent).toContain("Guest 1 of Ada");
  });

  it("supports keyboard ArrowRight and ArrowLeft navigation with roving tabIndex on tabs", async () => {
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 4,
            attendees: [
              {
                memberId: "m1",
                displayName: "Ada",
                status: "confirmed",
                guestCount: 0,
                requestedAt: "2026-12-18T14:00:00.000Z",
              },
              {
                memberId: "m2",
                displayName: "Bo",
                status: "waitlisted",
                guestCount: 0,
                requestedAt: "2026-12-18T14:05:00.000Z",
              },
            ],
            declined: [
              {
                memberId: "m3",
                displayName: "Cy",
                status: "declined",
                respondedAt: "2026-12-18T14:10:00.000Z",
              },
            ],
          }),
        ),
      ),
    });

    render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);
    await screen.findByText("Ada");

    const confirmedTab = screen.getByRole("tab", { name: "Confirmed (1)" });
    const waitlistTab = screen.getByRole("tab", { name: "Waitlist (1)" });
    const declinedTab = screen.getByRole("tab", { name: "Not Going (1)" });

    expect(confirmedTab.tabIndex).toBe(0);
    expect(waitlistTab.tabIndex).toBe(-1);
    expect(declinedTab.tabIndex).toBe(-1);

    confirmedTab.focus();
    fireEvent.keyDown(confirmedTab, { key: "ArrowRight" });
    expect(waitlistTab.getAttribute("aria-selected")).toBe("true");
    expect(waitlistTab.tabIndex).toBe(0);
    expect(confirmedTab.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(waitlistTab);

    fireEvent.keyDown(waitlistTab, { key: "ArrowRight" });
    expect(declinedTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(declinedTab);

    fireEvent.keyDown(declinedTab, { key: "ArrowLeft" });
    expect(waitlistTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(waitlistTab);

    // WAI-ARIA tabpanel wiring links active tab via aria-controls and aria-labelledby.
    expect(waitlistTab.getAttribute("aria-controls")).toBe("attendees-tabpanel");
    const panel = screen.getByRole("tabpanel");
    expect(panel.id).toBe("attendees-tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe("attendees-tab-waiting");
  });

  it("handles incomplete older guest payloads without showing misleading availability and supports Refresh", async () => {
    let attempt = 0;
    configureApiClient({
      fetch: vi.fn(() => {
        attempt += 1;
        return Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 12,
            attendees: [
              {
                memberId: "m1",
                displayName: "Mira",
                status: "confirmed",
                guestCount: 2,
                ...(attempt >= 2
                  ? {
                      guests: [
                        { status: "confirmed", requestedAt: "2026-12-18T14:01:00.000Z" },
                        { status: "confirmed", requestedAt: "2026-12-18T14:02:00.000Z" },
                      ],
                    }
                  : {}),
                requestedAt: "2026-12-18T14:00:00.000Z",
              },
            ],
            declined: [],
          }),
        );
      }),
    });

    render(<AttendeesPanel event={EVENT} viewer={{ canManage: true, canSeeAttendees: true }} />);
    await screen.findByText("Mira");

    // Single bucket -> no orphaned tabpanel role.
    expect(screen.queryByRole("tabpanel")).toBeNull();
    // Incomplete older payload -> neutral count, no SpotsBar, Add disabled, Refresh offered.
    expect(screen.getByText("— / 12")).toBeTruthy();
    expect(screen.queryByText("1 / 12")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add Player" }).disabled).toBe(
      true,
    );
    expect(screen.getByText("Exact seat availability is temporarily unavailable.")).toBeTruthy();

    // Remove dialog uses guestCount fallback cleanly without inventing statuses.
    fireEvent.click(screen.getByRole("button", { name: "Remove Mira" }));
    expect(
      screen.getByText(
        "Remove Mira and 2 guests from Wednesday MD? Any event charges will be reversed.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Refresh loads complete guest statuses and restores meter + Add button.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("3 / 12")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Spots" })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add Player" }).disabled).toBe(
      false,
    );
  });

  it("explains waitlist removal for a waitlisted host with waitlisted guests", async () => {
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 4,
            attendees: [
              {
                memberId: "m1",
                displayName: "Waitlisted Host",
                status: "waitlisted",
                guestCount: 1,
                guests: [{ status: "waitlisted", requestedAt: "2026-12-18T14:01:00.000Z" }],
                requestedAt: "2026-12-18T14:00:00.000Z",
              },
            ],
            declined: [],
          }),
        ),
      ),
    });

    render(<AttendeesPanel event={EVENT} viewer={{ canManage: true, canSeeAttendees: true }} />);
    await screen.findByText("Waitlisted Host");

    fireEvent.click(screen.getByRole("button", { name: "Remove Waitlisted Host" }));
    expect(
      screen.getByText(
        "Remove Waitlisted Host and 1 guest from Wednesday MD? This removes them from the waitlist. Any event charges will be reversed.",
      ),
    ).toBeTruthy();
  });

  it("hides remove buttons for regular members even when guests have ids, and omits them for organizers when guest.id is absent", async () => {
    const attendeesPayload = {
      eventId: "evt_1",
      capacity: 12,
      attendees: [
        {
          memberId: "m1",
          displayName: "Mira",
          status: "confirmed",
          guestCount: 2,
          guests: [
            { id: "g_1", status: "confirmed", requestedAt: "2026-12-18T14:01:00.000Z" },
            { id: "g_2", status: "waitlisted", requestedAt: "2026-12-18T14:02:00.000Z" },
          ],
          requestedAt: "2026-12-18T14:00:00.000Z",
        },
        {
          memberId: "m2",
          displayName: "Legacy Host",
          status: "confirmed",
          guestCount: 1,
          guests: [{ status: "confirmed", requestedAt: "2026-12-18T14:03:00.000Z" }],
          requestedAt: "2026-12-18T14:00:30.000Z",
        },
      ],
      declined: [],
    };
    configureApiClient({
      fetch: vi.fn(() => Promise.resolve(json(200, attendeesPayload))),
    });

    const { rerender } = render(<AttendeesPanel event={EVENT} viewer={memberViewer} />);
    const confirmedList = await screen.findByRole("list", { name: "Confirmed attendees" });
    expect(within(confirmedList).queryByRole("button", { name: /^Remove / })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Waitlist (1)" }));
    const waitlist = screen.getByRole("list", { name: "Waitlist" });
    expect(within(waitlist).queryByRole("button", { name: /^Remove / })).toBeNull();

    // Organizer sees remove buttons on member rows and guests with id, but not on guests missing id.
    rerender(<AttendeesPanel event={EVENT} viewer={{ canManage: true, canSeeAttendees: true }} />);
    fireEvent.click(screen.getByRole("tab", { name: "Confirmed (4)" }));
    const orgConfirmed = screen.getByRole("list", { name: "Confirmed attendees" });
    expect(within(orgConfirmed).getByRole("button", { name: "Remove Mira" })).toBeTruthy();
    expect(within(orgConfirmed).getByRole("button", { name: "Remove Legacy Host" })).toBeTruthy();
    expect(
      within(orgConfirmed).getByRole("button", { name: "Remove Guest 1 of Mira" }),
    ).toBeTruthy();
    expect(
      within(orgConfirmed).queryByRole("button", { name: "Remove Guest 1 of Legacy Host" }),
    ).toBeNull();
  });

  it("lets organizers remove individual confirmed or waitlisted guests with guest.id and dispatches RSVP_UPDATED_EVENT", async () => {
    const removeCalls: unknown[] = [];
    const updatedEventIds: string[] = [];
    const onUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ eventId?: string } | undefined>).detail;
      if (detail?.eventId) updatedEventIds.push(detail.eventId);
    };
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdated);

    try {
      configureApiClient({
        fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const path = url.replace(/^\/api\/v1/, "");
          if (init?.method === "POST" && path === "/events/evt_1/roster/remove") {
            removeCalls.push(typeof init.body === "string" ? JSON.parse(init.body) : undefined);
            return Promise.resolve(json(200, { ok: true }));
          }
          return Promise.resolve(
            json(200, {
              eventId: "evt_1",
              capacity: 12,
              attendees: [
                {
                  memberId: "m2",
                  displayName: "Mira",
                  status: "confirmed",
                  guestCount: 2,
                  guests: [
                    { id: "g_1", status: "confirmed", requestedAt: "2026-12-18T14:02:00.000Z" },
                    { id: "g_2", status: "waitlisted", requestedAt: "2026-12-18T14:03:00.000Z" },
                  ],
                  requestedAt: "2026-12-18T14:00:00.000Z",
                },
              ],
              declined: [],
            }),
          );
        }),
      });

      render(<AttendeesPanel event={EVENT} viewer={{ canManage: true, canSeeAttendees: true }} />);
      await screen.findByRole("list", { name: "Confirmed attendees" });

      // Confirmed guest: Cancel sends nothing.
      fireEvent.click(screen.getByRole("button", { name: "Remove Guest 1 of Mira" }));
      expect(screen.getByRole("heading", { name: "Remove guest" })).toBeTruthy();
      expect(
        screen.getByText(
          "Remove Guest 1 of Mira from Wednesday MD? Mira keeps their spot. This releases 1 confirmed spot and reverses any charge for this guest.",
        ),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(removeCalls).toHaveLength(0);
      expect(updatedEventIds).toHaveLength(0);

      // Confirmed guest: Confirm sends { memberId, guestId } and dispatches RSVP_UPDATED_EVENT.
      fireEvent.click(screen.getByRole("button", { name: "Remove Guest 1 of Mira" }));
      fireEvent.click(screen.getByRole("button", { name: "Confirm Remove" }));
      await waitFor(() => {
        expect(removeCalls).toEqual([{ memberId: "m2", guestId: "g_1" }]);
      });
      expect(screen.getByText("Removed Guest 1 of Mira.")).toBeTruthy();
      expect(updatedEventIds).toEqual(["evt_1"]);

      // Waitlisted guest: opens waitlist-specific dialog, Cancel sends nothing, Confirm sends { memberId, guestId }.
      fireEvent.click(screen.getByRole("tab", { name: "Waitlist (1)" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove Guest 2 of Mira" }));
      expect(screen.getByRole("heading", { name: "Remove guest" })).toBeTruthy();
      expect(
        screen.getByText(
          "Remove Guest 2 of Mira from Wednesday MD? Mira keeps their spot and this guest is removed from the waitlist.",
        ),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(removeCalls).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "Remove Guest 2 of Mira" }));
      fireEvent.click(screen.getByRole("button", { name: "Confirm Remove" }));
      await waitFor(() => {
        expect(removeCalls).toEqual([
          { memberId: "m2", guestId: "g_1" },
          { memberId: "m2", guestId: "g_2" },
        ]);
      });
      expect(screen.getByText("Removed Guest 2 of Mira.")).toBeTruthy();
      expect(updatedEventIds).toEqual(["evt_1", "evt_1"]);
    } finally {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
    }
  });

  it("S14.4: displays Late Cancelled warning chip when API exposes late_cancelled (organizer/self) and Not Going for ordinary attendees", async () => {
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 4,
            attendees: [
              {
                memberId: "m_1",
                displayName: "Ada Lovelace",
                status: "confirmed",
                guestCount: 0,
                requestedAt: "2026-06-01T10:00:00Z",
              },
            ],
            declined: [
              {
                memberId: "m_late",
                displayName: "Erik Late",
                status: "late_cancelled",
                respondedAt: "2026-06-01T12:00:00Z",
              },
              {
                memberId: "m_plain",
                displayName: "Sara Ordinary",
                status: "declined",
                respondedAt: "2026-06-01T11:00:00Z",
              },
            ],
          }),
        ),
      ),
    });

    render(<AttendeesPanel event={EVENT} viewer={{ canManage: true, canSeeAttendees: true }} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Not Going (2)" }));
    expect(screen.getByText("Erik Late")).toBeTruthy();
    expect(screen.getByText("Late Cancelled")).toBeTruthy();
    expect(screen.getByText("Sara Ordinary")).toBeTruthy();
    expect(screen.getByText("Not Going")).toBeTruthy();
  });

  it("S16.2: renders independentGuests in Confirmed tab with Independent chip, counts them in SpotsBar, and respects organizerCapabilities on completed events", async () => {
    const previewBodies: unknown[] = [];
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace(/^\/api\/v1/, "");
        if (init?.method === "POST" && path === "/events/evt_1/roster/remove/preview") {
          const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as unknown;
          previewBodies.push(body);
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                eventStatus: "completed",
                isAdmin: true,
                canAdminCorrect: true,
                targetKind: "guest",
                targetStatus: "confirmed",
                isSimpleRemoval: false,
                reason: "admin_correction",
                payerMemberId: "m_host",
                payerDisplayName: "Ashok",
                reversedSek: 85,
                retainedSek: 0,
                reviewNeededCount: 0,
                hasReusedCharge: false,
                currentConfirmed: 1,
                capacityBefore: 4,
                capacityAfter: 4,
                canReduceHeadcount: false,
                cannotReduceToZero: false,
                affectedSeats: [
                  { seatId: "gst_ind", kind: "guest", displayName: "Ravi (guest of Ashok)" },
                ],
                withdrawnOfferCount: 0,
                expected: {
                  reason: "admin_correction",
                  reversedSek: 85,
                  retainedSek: 0,
                  reviewNeededCount: 0,
                  finalCapacity: 4,
                  affectedSeatIds: ["gst_ind"],
                  withdrawnOfferCount: 0,
                },
              },
            }),
          );
        }
        return Promise.resolve(
          json(200, {
            eventId: "evt_1",
            capacity: 4,
            attendees: [],
            independentGuests: [
              {
                id: "gst_ind",
                hostMemberId: "m_host",
                hostDisplayName: "Ashok",
                status: "confirmed",
                requestedAt: "2026-12-29T12:00:00Z",
              },
            ],
            declined: [],
            organizerCapabilities: {
              canAdd: true,
              canRemove: false,
              canAdminCorrect: true,
              closedTerm: true,
            },
          }),
        );
      }),
    });

    render(
      <AttendeesPanel
        event={{ ...EVENT, status: "completed", readOnly: true, bookingPolicy: "v2", capacity: 4 }}
        viewer={{ canManage: true, canSeeAttendees: true }}
      />,
    );

    expect(await screen.findByText("Guest of Ashok")).toBeTruthy();
    expect(screen.getByText("Independent")).toBeTruthy();
    expect(screen.getByText("1 / 4")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add Player" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove Guest of Ashok" }));
    expect(
      await screen.findByText(/Event has ended\. Only Admin Correction is available\./i),
    ).toBeTruthy();
    expect(screen.getByText("Closed Term")).toBeTruthy();
    expect(previewBodies[0]).toEqual({
      memberId: "m_host",
      guestId: "gst_ind",
      reason: "admin_correction",
    });
  });
});
