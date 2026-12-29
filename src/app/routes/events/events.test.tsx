import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { registeredFrontendRoutes } from "../registry";
import { EventDetailPage } from "./EventDetailPage";
import { EventListPage } from "./EventListPage";
import { clearSlots, registerSlot } from "./slots";

const detail = (over: Partial<EventDetail> = {}): EventDetail => ({
  id: "evt_1",
  slug: "k3f9xq2m",
  seriesId: "ser_1",
  kind: "series",
  title: "Thu Mixed Doubles",
  format: "Mixed Doubles",
  startsAt: "2027-03-11T18:00:00.000Z",
  endsAt: "2027-03-11T19:30:00.000Z",
  location: "Hall X",
  capacity: 12,
  adhocFee: 0,
  maxGuestsPerMember: 1,
  rsvpCloseAt: "2027-03-10T18:00:00.000Z",
  allocationMode: "tiered",
  status: "scheduled",
  readOnly: false,
  ...over,
});

function stubApi(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: string[] = [];
  configureApiClient({
    fetch: (input) => {
      calls.push(input);
      const hit = routes[input.replace("/api/v1", "")];
      return Promise.resolve(
        new Response(JSON.stringify(hit?.body ?? { error: "not_found" }), {
          status: hit?.status ?? (hit ? 200 : 404),
        }),
      );
    },
  });
  return calls;
}

beforeEach(() => {
  window.history.replaceState({}, "", "/events/k3f9xq2m");
});

afterEach(() => {
  cleanup();
  clearSlots();
  configureApiClient({});
});

describe("events routes registration", () => {
  it("registers the list and the detail pattern", () => {
    const paths = registeredFrontendRoutes().map((r) => r.path);
    expect(paths).toContain("/events");
    expect(paths).toContain("/events/:slug");
  });
});

describe("EventListPage", () => {
  it("lists upcoming events as links to their page", async () => {
    stubApi({
      "/events": {
        body: { events: [detail(), detail({ id: "evt_2", slug: "zz9y8x7w", title: "Sat Open" })] },
      },
    });
    render(<EventListPage />);
    const link = await screen.findByRole("link", { name: /Thu Mixed Doubles/ });
    expect(link.getAttribute("href")).toBe("/events/k3f9xq2m");
    expect(screen.getByRole("link", { name: /Sat Open/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: "New Event" }).getAttribute("href")).toBe(
      "/events/new",
    );
  });

  it("shows an empty state, and an error with retry", async () => {
    stubApi({ "/events": { body: { events: [] } } });
    render(<EventListPage />);
    expect(await screen.findByText(/no upcoming events/i)).toBeTruthy();
    cleanup();

    stubApi({ "/events": { status: 500, body: { error: "boom" } } });
    render(<EventListPage />);
    expect(await screen.findByRole("button", { name: /try again/i })).toBeTruthy();
  });

  it("shows This Week and Next Week by default and collapses Later into month sections", async () => {
    stubApi({
      "/events": {
        body: {
          now: "2027-03-08T10:00:00.000Z", // Mon 8 Mar 2027 (Stockholm)
          myPassSeriesIds: [],
          events: [
            detail({
              id: "e1",
              slug: "e1",
              title: "Thu This Week",
              startsAt: "2027-03-11T18:00:00.000Z",
              endsAt: "2027-03-11T19:30:00.000Z",
            }),
            detail({
              id: "e2",
              slug: "e2",
              title: "Tue Next Week",
              startsAt: "2027-03-16T18:00:00.000Z",
              endsAt: "2027-03-16T19:30:00.000Z",
            }),
            detail({
              id: "e3",
              slug: "e3",
              title: "April Smash",
              startsAt: "2027-04-08T18:00:00.000Z",
              endsAt: "2027-04-08T19:30:00.000Z",
            }),
            detail({
              id: "e4",
              slug: "e4",
              title: "May Finals",
              startsAt: "2027-05-06T18:00:00.000Z",
              endsAt: "2027-05-06T19:30:00.000Z",
            }),
          ],
        },
      },
    });

    const { container } = render(<EventListPage />);
    expect(await screen.findByRole("heading", { level: 2, name: "This Week" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Next Week" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Thu This Week/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Tue Next Week/ })).toBeTruthy();

    expect(screen.queryByRole("link", { name: /April Smash/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /May Finals/ })).toBeNull();

    const toggle = screen.getByRole("button", { name: /Show Later \(2\)/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    const collapsedAxe = await axe.run(container);
    expect(collapsedAxe.violations).toEqual([]);

    fireEvent.click(toggle);

    const hideToggle = screen.getByRole("button", { name: /Hide Later \(2\)/ });
    expect(hideToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("heading", { level: 2, name: "April 2027" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "May 2027" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /April Smash/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /May Finals/ })).toBeTruthy();

    const expandedAxe = await axe.run(container);
    expect(expandedAxe.violations).toEqual([]);

    fireEvent.click(hideToggle);
    expect(screen.getByRole("button", { name: /Show Later \(2\)/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /April Smash/ })).toBeNull();
  });

  it("renders inline RSVP status chips and gives Cancelled event precedence over confirmed RSVP", async () => {
    stubApi({
      "/events": {
        body: {
          now: "2027-03-08T10:00:00.000Z",
          myPassSeriesIds: [],
          events: [
            detail({
              id: "e_conf",
              slug: "e_conf",
              title: "Session Confirmed",
              myRsvpStatus: "confirmed",
            }),
            detail({
              id: "e_req",
              slug: "e_req",
              title: "Session Requested",
              myRsvpStatus: "requested",
            }),
            detail({
              id: "e_wait",
              slug: "e_wait",
              title: "Session Waitlisted",
              myRsvpStatus: "waitlisted",
            }),
            detail({
              id: "e_off",
              slug: "e_off",
              title: "Session Offered",
              myRsvpStatus: "offered",
            }),
            detail({
              id: "e_dec",
              slug: "e_dec",
              title: "Session Declined",
              myRsvpStatus: "declined",
            }),
            detail({
              id: "e_canc_evt",
              slug: "e_canc_evt",
              title: "Session Cancelled",
              status: "cancelled",
              myRsvpStatus: "confirmed",
            }),
            detail({
              id: "e_none",
              slug: "e_none",
              title: "Session Unanswered",
              myRsvpStatus: null,
            }),
            detail({
              id: "e_canc_rsvp",
              slug: "e_canc_rsvp",
              title: "Session Withdrawn",
              myRsvpStatus: "cancelled",
            }),
            detail({
              id: "e_late",
              slug: "e_late",
              title: "Session Late Withdraw",
              myRsvpStatus: "late_cancelled",
            }),
          ],
        },
      },
    });

    const { container } = render(<EventListPage />);
    await screen.findByRole("link", { name: /Session Confirmed/ });

    expect(
      within(screen.getByRole("link", { name: /Session Confirmed/ })).getByText("Confirmed"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("link", { name: /Session Requested/ })).getByText("Requested"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("link", { name: /Session Waitlisted/ })).getByText("Waitlisted"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("link", { name: /Session Offered/ })).getByText("Spot Offered"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("link", { name: /Session Declined/ })).getByText("Declined"),
    ).toBeTruthy();

    const cancelledLink = screen.getByRole("link", { name: /Session Cancelled/ });
    expect(within(cancelledLink).getByText("Cancelled")).toBeTruthy();
    expect(within(cancelledLink).queryByText("Confirmed")).toBeNull();

    for (const title of ["Session Unanswered", "Session Withdrawn", "Session Late Withdraw"]) {
      const link = screen.getByRole("link", { name: new RegExp(title) });
      expect(link.querySelector(".bcq-chip")).toBeNull();
    }

    const result = await axe.run(container);
    expect(result.violations).toEqual([]);
  });

  it("shows All / My Passes toggle only when it actually filters, and filters accurately", async () => {
    stubApi({
      "/events": {
        body: {
          now: "2027-03-08T10:00:00.000Z",
          myPassSeriesIds: ["ser_pass"],
          events: [
            detail({ id: "e1", slug: "e1", seriesId: "ser_pass", title: "My Pass Session" }),
            detail({ id: "e2", slug: "e2", seriesId: "ser_other", title: "Other Series Session" }),
            detail({
              id: "e3",
              slug: "e3",
              seriesId: null,
              kind: "member_oneoff",
              title: "Weekend One-off",
            }),
          ],
        },
      },
    });

    const { container } = render(<EventListPage />);
    const radiogroup = await screen.findByRole("radiogroup", { name: "Filter events" });
    const allRadio = within(radiogroup).getByRole("radio", { name: "All" });
    const passesRadio = within(radiogroup).getByRole("radio", { name: "My Passes" });

    expect(allRadio.getAttribute("aria-checked")).toBe("true");
    expect(passesRadio.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("link", { name: /My Pass Session/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Other Series Session/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Weekend One-off/ })).toBeTruthy();

    const result = await axe.run(container);
    expect(result.violations).toEqual([]);

    fireEvent.click(passesRadio);
    expect(passesRadio.getAttribute("aria-checked")).toBe("true");
    expect(allRadio.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("link", { name: /My Pass Session/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Other Series Session/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Weekend One-off/ })).toBeNull();

    cleanup();

    // Hidden when user has no passes
    stubApi({
      "/events": {
        body: {
          now: "2027-03-08T10:00:00.000Z",
          myPassSeriesIds: [],
          events: [
            detail({ id: "e1", slug: "e1", seriesId: "ser_1", title: "Only Event" }),
            detail({ id: "e2", slug: "e2", seriesId: "ser_2", title: "Second Event" }),
          ],
        },
      },
    });
    render(<EventListPage />);
    await screen.findByRole("link", { name: /Only Event/ });
    expect(screen.queryByRole("radiogroup", { name: "Filter events" })).toBeNull();

    cleanup();

    // Hidden when all events already belong to the user's passes (no-op)
    stubApi({
      "/events": {
        body: {
          now: "2027-03-08T10:00:00.000Z",
          myPassSeriesIds: ["ser_pass"],
          events: [
            detail({ id: "e1", slug: "e1", seriesId: "ser_pass", title: "Pass Event 1" }),
            detail({ id: "e2", slug: "e2", seriesId: "ser_pass", title: "Pass Event 2" }),
          ],
        },
      },
    });
    render(<EventListPage />);
    await screen.findByRole("link", { name: /Pass Event 1/ });
    expect(screen.queryByRole("radiogroup", { name: "Filter events" })).toBeNull();
  });
});

describe("EventDetailPage", () => {
  const viewer = (over: Partial<EventViewer> = {}): EventViewer => ({
    canManage: false,
    canSeeAttendees: true,
    ...over,
  });

  it("shows the event, and renders each registered slot", async () => {
    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: { event: detail(), viewer: viewer({ canManage: true }) },
      },
    });
    registerSlot("RsvpSlot", () => <p>rsvp panel</p>);
    registerSlot("ShareSlot", () => <p>share button</p>);
    registerSlot("OrganizerToolsSlot", () => <p>organizer tools</p>);
    registerSlot("AttendeesSlot", () => <p>attendee list</p>);

    render(<EventDetailPage />);
    expect(await screen.findByRole("heading", { name: "Thu Mixed Doubles" })).toBeTruthy();
    expect(screen.getByText(/Hall X/)).toBeTruthy();
    for (const text of ["rsvp panel", "share button", "organizer tools", "attendee list"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
  });

  it("hides organizer tools from a plain member", async () => {
    stubApi({ "/events/by-slug/k3f9xq2m": { body: { event: detail(), viewer: viewer() } } });
    registerSlot("OrganizerToolsSlot", () => <p>organizer tools</p>);
    registerSlot("RsvpSlot", () => <p>rsvp panel</p>);
    render(<EventDetailPage />);
    await screen.findByText("rsvp panel");
    expect(screen.queryByText("organizer tools")).toBeNull();
  });

  it("a pending member sees no attendees, even if the slot is filled", async () => {
    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: { event: detail(), viewer: viewer({ canSeeAttendees: false }) },
      },
    });
    registerSlot("AttendeesSlot", () => <p>attendee list</p>);
    registerSlot("RsvpSlot", () => <p>rsvp panel</p>);
    render(<EventDetailPage />);
    await screen.findByText("rsvp panel");
    expect(screen.queryByText("attendee list")).toBeNull();
  });

  it("marks a past event read-only while keeping organizer tools available", async () => {
    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: {
          event: detail({ readOnly: true, status: "completed" }),
          viewer: viewer({ canManage: true }),
        },
      },
    });
    registerSlot("OrganizerToolsSlot", () => <p>organizer tools</p>);
    render(<EventDetailPage />);
    expect(await screen.findByText(/past event/i)).toBeTruthy();
    expect(screen.getByText("organizer tools")).toBeTruthy();
  });

  it("shows a friendly not-found for an unknown slug, and a blocked state for a 403", async () => {
    stubApi({});
    render(<EventDetailPage />);
    expect(await screen.findByText(/couldn.t find that event/i)).toBeTruthy();
    cleanup();

    stubApi({ "/events/by-slug/k3f9xq2m": { status: 403, body: { error: "forbidden" } } });
    render(<EventDetailPage />);
    await waitFor(() => {
      expect(screen.getByText(/approved members/i)).toBeTruthy();
    });
    expect(screen.getByRole("link", { name: "Request to join" }).getAttribute("href")).toBe(
      "/join/event/k3f9xq2m",
    );
  });

  it("shows total cost split copy without per-head estimate before close for club total events", async () => {
    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: {
          event: detail({
            kind: "admin_oneoff",
            seriesId: null,
            capacity: 15,
            adhocFee: 200,
            adhocFeeMode: "total",
            settledShareSek: null,
          }),
          viewer: viewer(),
        },
      },
    });
    const { container } = render(<EventDetailPage />);
    expect(await screen.findByText("Cost: 200 kr total, split among attendees")).toBeTruthy();
    expect(screen.getByText("Billed via BOLT HQ when RSVPs close")).toBeTruthy();
    expect(screen.queryByText(/Each attendee pays/i)).toBeNull();
    expect(screen.queryByText(/14 kr|13 kr/i)).toBeNull();
    const result = await axe.run(container);
    expect(result.violations).toEqual([]);
  });

  it("shows settled share after close for club total events", async () => {
    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: {
          event: detail({
            kind: "admin_oneoff",
            seriesId: null,
            status: "closed",
            capacity: 15,
            adhocFee: 200,
            adhocFeeMode: "total",
            settledShareSek: 14,
          }),
          viewer: viewer(),
        },
      },
    });
    const { container } = render(<EventDetailPage />);
    expect(await screen.findByText("Each attendee pays 14 kr")).toBeTruthy();
    expect(screen.getByText("200 kr total · Billed via BOLT HQ")).toBeTruthy();
    const result = await axe.run(container);
    expect(result.violations).toEqual([]);
  });

  it("shows outside-app framing for member total events before and after close", async () => {
    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: {
          event: detail({
            kind: "member_oneoff",
            seriesId: null,
            capacity: 15,
            adhocFee: 200,
            adhocFeeMode: "total",
            settledShareSek: null,
          }),
          viewer: viewer(),
        },
      },
    });
    render(<EventDetailPage />);
    expect(await screen.findByText("Cost: 200 kr total, split among attendees")).toBeTruthy();
    expect(screen.getByText("Settled outside the app")).toBeTruthy();
    cleanup();

    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: {
          event: detail({
            kind: "member_oneoff",
            seriesId: null,
            status: "closed",
            capacity: 15,
            adhocFee: 200,
            adhocFeeMode: "total",
            settledShareSek: 14,
          }),
          viewer: viewer(),
        },
      },
    });
    render(<EventDetailPage />);
    expect(await screen.findByText("Each attendee pays 14 kr")).toBeTruthy();
    expect(screen.getByText("200 kr total · Settled outside the app")).toBeTruthy();
  });

  it("shows accurate non-stale sub-copy when a total event closes with 0 attendees or is cancelled", async () => {
    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: {
          event: detail({
            kind: "admin_oneoff",
            seriesId: null,
            status: "closed",
            capacity: 15,
            adhocFee: 200,
            adhocFeeMode: "total",
            settledShareSek: null,
          }),
          viewer: viewer(),
        },
      },
    });
    render(<EventDetailPage />);
    expect(await screen.findByText("Cost: 200 kr total, split among attendees")).toBeTruthy();
    expect(screen.getByText("No attendees confirmed — no charges")).toBeTruthy();
    expect(screen.queryByText(/when RSVPs close/i)).toBeNull();
    cleanup();

    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: {
          event: detail({
            kind: "member_oneoff",
            seriesId: null,
            status: "closed",
            capacity: 15,
            adhocFee: 200,
            adhocFeeMode: "total",
            settledShareSek: null,
          }),
          viewer: viewer(),
        },
      },
    });
    render(<EventDetailPage />);
    expect(
      await screen.findByText("No attendees confirmed · Settled outside the app"),
    ).toBeTruthy();
    cleanup();

    stubApi({
      "/events/by-slug/k3f9xq2m": {
        body: {
          event: detail({
            kind: "admin_oneoff",
            seriesId: null,
            status: "cancelled",
            capacity: 15,
            adhocFee: 200,
            adhocFeeMode: "total",
            settledShareSek: null,
          }),
          viewer: viewer(),
        },
      },
    });
    render(<EventDetailPage />);
    expect(await screen.findByText("Event cancelled")).toBeTruthy();
    expect(screen.queryByText(/when RSVPs close/i)).toBeNull();
  });

  it("S15.2: shows Back to Events on 403 not_eligible and renders/clears bcq:events-notice on EventListPage with History link", async () => {
    stubApi({
      "/events/by-slug/k3f9xq2m": { status: 403, body: { error: "not_eligible" } },
    });
    render(<EventDetailPage />);
    expect(await screen.findByText(/invite-only/i)).toBeTruthy();
    const backBtn = screen.getByRole("button", { name: /Back to Events/i });
    expect(backBtn).toBeTruthy();
    cleanup();

    window.sessionStorage.setItem(
      "bcq:events-notice",
      JSON.stringify({
        message: "You cancelled your booking and no longer have access to that invite-only event.",
        eventTitle: "Invite-Only Thursday",
      }),
    );
    stubApi({ "/events": { body: { events: [] } } });
    render(<EventListPage />);
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Invite-Only Thursday");
    expect(status.textContent).toContain("no longer have access");
    expect(
      within(status)
        .getByRole("link", { name: /Attendance History/i })
        .getAttribute("href"),
    ).toBe("/history");
    expect(within(status).getByRole("link", { name: /Attendance History/i }).className).toContain(
      "bcq-chevron-link",
    );
    expect(window.sessionStorage.getItem("bcq:events-notice")).toBeNull();
    fireEvent.click(within(status).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
    cleanup();

    window.sessionStorage.setItem(
      "bcq:events-notice",
      JSON.stringify({
        message: "You no longer have access to Invite-Only Thursday (invite-only).",
        eventTitle: "Invite-Only Thursday",
        reason: "revoked",
      }),
    );
    render(<EventListPage />);
    const revokedStatus = await screen.findByRole("status");
    expect(revokedStatus.textContent).toContain(
      "You no longer have access to Invite-Only Thursday",
    );
    expect(revokedStatus.textContent).not.toContain("You cancelled your booking");
  });
});
