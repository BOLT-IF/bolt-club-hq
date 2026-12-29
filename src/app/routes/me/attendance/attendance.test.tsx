import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import { registeredFrontendRoutes } from "../../registry";
import type { MemberAttendanceHistory } from "./api";

const sampleHistory: MemberAttendanceHistory = {
  items: [
    {
      eventId: "evt_2",
      title: "Friday Open",
      startsAt: "2027-04-02T18:00:00.000Z",
      endsAt: "2027-04-02T19:30:00.000Z",
      location: "Hall B",
      shareSlug: "fri-open",
      eventStatus: "closed",
      adhocFee: 100,
      kind: "admin_oneoff",
      rsvp: {
        id: "rsvp_2",
        status: "late_cancelled",
        tier: 2,
        requestedAt: "2027-04-01T10:00:00.000Z",
        confirmedAt: "2027-04-02T12:00:00.000Z",
        cancelledAt: "2027-04-02T13:00:00.000Z",
        refilled: true,
        attendance: "unknown",
        effectiveAttendance: null,
      },
      guests: [],
      ledgerEntries: [
        {
          id: "led_1",
          kind: "charge",
          reason: "adhoc",
          amountSek: 100,
          note: "",
          createdAt: "2027-04-02T12:00:00.000Z",
          guestId: null,
          reversesEntryId: null,
        },
        {
          id: "led_2",
          kind: "reversal",
          reason: "adhoc",
          amountSek: -100,
          note: "Spot refilled",
          createdAt: "2027-04-02T14:00:00.000Z",
          guestId: null,
          reversesEntryId: "led_1",
        },
      ],
      netChargedSek: 0,
      why: "Late-cancelled, spot refilled — charge reversed.",
    },
    {
      eventId: "evt_1",
      title: "Thursday XD",
      startsAt: "2027-04-01T18:00:00.000Z",
      endsAt: "2027-04-01T19:30:00.000Z",
      location: "Hall A",
      shareSlug: "thu-xd",
      eventStatus: "closed",
      adhocFee: 120,
      kind: "series",
      rsvp: {
        id: "rsvp_1",
        status: "confirmed",
        tier: 1,
        requestedAt: "2027-03-30T10:00:00.000Z",
        confirmedAt: "2027-03-30T10:00:00.000Z",
        cancelledAt: null,
        refilled: false,
        attendance: "no_show",
        effectiveAttendance: "no_show",
      },
      guests: [
        {
          id: "gst_1",
          name: "Sam Guest",
          status: "confirmed",
          tier: 3,
          requestedAt: "2027-03-30T10:01:00.000Z",
          refilled: false,
          attendance: "attended",
          effectiveAttendance: "attended",
        },
      ],
      ledgerEntries: [
        {
          id: "led_3",
          kind: "charge",
          reason: "guest",
          amountSek: 120,
          note: "",
          createdAt: "2027-04-01T12:00:00.000Z",
          guestId: "gst_1",
          reversesEntryId: null,
        },
      ],
      netChargedSek: 120,
      why: "Covered by season pass (marked no-show, no extra fee).",
    },
  ],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderHistory(url = "/history") {
  window.history.replaceState(null, "", url);
  const route = registeredFrontendRoutes().find((r) => r.path === "/history");
  if (!route) throw new Error("/history route not registered");
  const Page = route.component;
  return render(<Page />);
}

describe("AttendanceHistoryPage (/history, S8.2)", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/history");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    configureApiClient({});
  });

  it("renders attendance & why history, links to events and back to /money, and is axe-clean", async () => {
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL) => {
        if (typeof input === "string" && input === "/api/v1/me/attendance") {
          return Promise.resolve(json(sampleHistory));
        }
        return Promise.resolve(json({ error: "not_found" }, 404));
      }),
    });

    const { container } = renderHistory();
    await waitFor(() => {
      expect(screen.getByText("Friday Open")).toBeTruthy();
    });

    expect(screen.getByText("Thursday XD")).toBeTruthy();
    expect(screen.getByText("1 Late Cancelled · 1 No Show")).toBeTruthy();
    expect(screen.getByText("Spot Refilled")).toBeTruthy();
    expect(screen.getByText("No Show")).toBeTruthy();
    expect(screen.getByText("Late-cancelled, spot refilled — charge reversed.")).toBeTruthy();
    expect(screen.getByText("Covered by season pass (marked no-show, no extra fee).")).toBeTruthy();
    expect(screen.getByText(/Sam Guest/)).toBeTruthy();
    expect(screen.queryByText("Back to Money")).toBeNull();
    expect(screen.queryByText(/Net:/)).toBeNull();
    expect(container.querySelectorAll(".bcq-history__chevron")).toHaveLength(2);

    // Links to the event pages
    const thuLink = screen.getByRole("link", { name: "Thursday XD" });
    expect(thuLink.getAttribute("href")).toBe("/events/thu-xd");

    // Every event with ledger entries links back to /money
    const moneyLinks = screen.getAllByRole("link", { name: /money/i });
    expect(moneyLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of moneyLinks) {
      expect(link.getAttribute("href")).toBe("/money");
    }

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("highlights the linked event when ?eventId= is present", async () => {
    configureApiClient({
      fetch: vi.fn(() => Promise.resolve(json(sampleHistory))),
    });

    renderHistory("/history?eventId=evt_1");
    await waitFor(() => {
      expect(screen.getByText("Thursday XD")).toBeTruthy();
    });

    const highlighted = document.querySelector("[data-highlighted='true']");
    expect(highlighted).toBeTruthy();
    expect(highlighted?.textContent).toContain("Thursday XD");
  });

  it("S14.4: keeps Late Cancelled distinct from No Show, counts once with return coexistence, hides Spot Refilled on v2, and excludes upcoming confirmations from attendance stats", async () => {
    const v2History: MemberAttendanceHistory = {
      items: [
        {
          eventId: "evt_fut",
          title: "Next Week Doubles",
          startsAt: "2099-05-01T18:00:00.000Z",
          endsAt: "2099-05-01T19:30:00.000Z",
          location: "Hall A",
          shareSlug: "next-week",
          eventStatus: "closed",
          adhocFee: 85,
          kind: "series",
          bookingPolicy: "v2",
          isUpcoming: true,
          rsvp: {
            id: "r_fut",
            status: "confirmed",
            tier: 2,
            requestedAt: "2027-04-01T10:00:00.000Z",
            confirmedAt: "2027-04-01T12:00:00.000Z",
            cancelledAt: null,
            firstLateCancelledAt: null,
            refilled: false,
            attendance: "unknown",
            effectiveAttendance: null,
          },
          guests: [],
          ledgerEntries: [],
          netChargedSek: 85,
          why: "Confirmed spot — 85 kr drop-in fee.",
        },
        {
          eventId: "evt_ret",
          title: "Returned Session",
          startsAt: "2027-03-20T18:00:00.000Z",
          endsAt: "2027-03-20T19:30:00.000Z",
          location: "Hall B",
          shareSlug: "returned-session",
          eventStatus: "closed",
          adhocFee: 85,
          kind: "series",
          bookingPolicy: "v2",
          isUpcoming: false,
          rsvp: {
            id: "r_ret",
            status: "confirmed",
            tier: 2,
            requestedAt: "2027-03-19T10:00:00.000Z",
            confirmedAt: "2027-03-20T16:00:00.000Z",
            cancelledAt: null,
            firstLateCancelledAt: "2027-03-20T11:00:00.000Z",
            refilled: true,
            attendance: "attended",
            effectiveAttendance: "attended",
          },
          guests: [],
          ledgerEntries: [],
          netChargedSek: 85,
          why: "Returned after late cancellation — original 85 kr charge applied (no extra fee).",
        },
        {
          eventId: "evt_ns",
          title: "Missed Session",
          startsAt: "2027-03-15T18:00:00.000Z",
          endsAt: "2027-03-15T19:30:00.000Z",
          location: "Hall C",
          shareSlug: "missed-session",
          eventStatus: "closed",
          adhocFee: 85,
          kind: "series",
          bookingPolicy: "v2",
          isUpcoming: false,
          rsvp: {
            id: "r_ns",
            status: "confirmed",
            tier: 2,
            requestedAt: "2027-03-14T10:00:00.000Z",
            confirmedAt: "2027-03-15T10:00:00.000Z",
            cancelledAt: null,
            firstLateCancelledAt: null,
            refilled: false,
            attendance: "no_show",
            effectiveAttendance: "no_show",
          },
          guests: [],
          ledgerEntries: [],
          netChargedSek: 85,
          why: "Confirmed spot, marked no-show — 85 kr charge stands.",
        },
      ],
    };

    configureApiClient({ fetch: vi.fn(() => Promise.resolve(json(v2History))) });
    renderHistory();

    await screen.findByText("Returned Session");
    expect(screen.getByText("1 Attended · 1 Late Cancelled · 1 No Show · 1 Upcoming")).toBeTruthy();
    expect(screen.queryByText("Spot Refilled")).toBeNull();
    expect(screen.getByText("Confirmed")).toBeTruthy();
    expect(screen.getByText("Attended")).toBeTruthy();
    expect(screen.getByText("Late Cancelled")).toBeTruthy();
    expect(screen.getByText("No Show")).toBeTruthy();
  });

  it("S16.3: renders restricted absent-payer guest-only card without broken event link or inflated attendance counts, and renders cancelled guest reversal cleanly", async () => {
    const guestOnlyHistory: MemberAttendanceHistory = {
      items: [
        {
          eventId: "evt_restricted_guest",
          title: "Restricted Thursday #1",
          startsAt: "2027-03-25T17:00:00.000Z",
          endsAt: "2027-03-25T18:30:00.000Z",
          location: "Hall A",
          shareSlug: "restricted-thu-1",
          eventStatus: "closed",
          adhocFee: 85,
          kind: "series",
          bookingPolicy: "v2",
          isUpcoming: false,
          canOpenEvent: false,
          rsvp: null,
          guests: [
            {
              id: "gst_ind_1",
              name: "Guest Mia",
              status: "confirmed",
              tier: 3,
              requestedAt: "2027-03-24T10:00:00.000Z",
              refilled: false,
              attendance: "attended",
              effectiveAttendance: "attended",
              isIndependent: true,
            },
          ],
          ledgerEntries: [
            {
              id: "led_g1",
              kind: "charge",
              reason: "guest",
              amountSek: 85,
              note: "",
              createdAt: "2027-03-24T10:00:00.000Z",
              guestId: "gst_ind_1",
              reversesEntryId: null,
            },
          ],
          netChargedSek: 85,
          why: "Guest charge — you did not attend.",
        },
      ],
    };

    configureApiClient({ fetch: vi.fn(() => Promise.resolve(json(guestOnlyHistory))) });
    const { container, unmount } = renderHistory("/history?eventId=evt_restricted_guest");

    await screen.findByText("Restricted Thursday #1");
    expect(screen.getByText("1 Guest Event")).toBeTruthy();
    expect(screen.getByText("Guest Only")).toBeTruthy();
    expect(screen.getByText("Independent")).toBeTruthy();
    expect(screen.getByText("Guest billing record · Event roster is restricted")).toBeTruthy();
    expect(screen.getByText("Guest charge — you did not attend.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Restricted Thursday #1" })).toBeNull();
    expect(container.querySelectorAll(".bcq-history__chevron")).toHaveLength(0);
    const moneyLink = screen.getByRole("link", { name: /View in Money/i });
    expect(moneyLink.getAttribute("href")).toBe("/money");

    unmount();

    const cancelledGuestHistory: MemberAttendanceHistory = {
      items: [
        {
          eventId: "evt_cancelled_guest",
          title: "Cancelled Guest Session",
          startsAt: "2027-03-20T17:00:00.000Z",
          endsAt: "2027-03-20T18:30:00.000Z",
          location: "Hall B",
          shareSlug: "cancelled-guest",
          eventStatus: "closed",
          adhocFee: 85,
          kind: "series",
          bookingPolicy: "v2",
          isUpcoming: false,
          canOpenEvent: true,
          rsvp: null,
          guests: [
            {
              id: "gst_ind_2",
              name: "Wrong Payer Guest",
              status: "cancelled",
              tier: 3,
              requestedAt: "2027-03-19T10:00:00.000Z",
              refilled: false,
              attendance: "unknown",
              effectiveAttendance: null,
              isIndependent: true,
            },
          ],
          ledgerEntries: [
            {
              id: "led_g2",
              kind: "charge",
              reason: "guest",
              amountSek: 85,
              note: "",
              createdAt: "2027-03-19T10:00:00.000Z",
              guestId: "gst_ind_2",
              reversesEntryId: null,
            },
            {
              id: "led_g3",
              kind: "reversal",
              reason: "guest",
              amountSek: -85,
              note: "Admin correction",
              createdAt: "2027-03-19T11:00:00.000Z",
              guestId: "gst_ind_2",
              reversesEntryId: "led_g2",
            },
          ],
          netChargedSek: 0,
          why: "Guest entry cancelled — charge reversed.",
        },
      ],
    };

    configureApiClient({ fetch: vi.fn(() => Promise.resolve(json(cancelledGuestHistory))) });
    renderHistory();
    await screen.findByText("Cancelled Guest Session");
    expect(screen.getByText("Guest Only")).toBeTruthy();
    expect(screen.getByText("Guest entry cancelled — charge reversed.")).toBeTruthy();
  });

  it("shows empty state when there is no history and error state with retry on failure", async () => {
    let fail = true;
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(fail ? json({ error: "boom" }, 500) : json({ items: [] })),
      ),
    });

    renderHistory();
    await waitFor(() => {
      expect(screen.getByText(/Couldn't Load Attendance History/i)).toBeTruthy();
    });

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => {
      expect(screen.getByText(/No attendance history yet/i)).toBeTruthy();
    });
  });

  it("Gate C: uses Event roster is restricted subtitle for member-only restricted items and scrolls deep link into view", async () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    const historyData: MemberAttendanceHistory = {
      items: [
        {
          eventId: "evt_member_restricted",
          title: "Restricted Member Session",
          startsAt: "2027-03-10T18:00:00.000Z",
          endsAt: "2027-03-10T19:30:00.000Z",
          location: "Hall R",
          shareSlug: "restricted-member",
          eventStatus: "closed",
          adhocFee: 85,
          kind: "series",
          bookingPolicy: "v2",
          isUpcoming: false,
          canOpenEvent: false,
          rsvp: {
            id: "r_mr",
            status: "confirmed",
            tier: 2,
            requestedAt: "2027-03-09T10:00:00.000Z",
            confirmedAt: "2027-03-09T12:00:00.000Z",
            cancelledAt: null,
            firstLateCancelledAt: null,
            refilled: false,
            attendance: "attended",
            effectiveAttendance: "attended",
          },
          guests: [],
          ledgerEntries: [],
          netChargedSek: 85,
          why: "Confirmed spot — 85 kr drop-in fee.",
        },
      ],
    };

    configureApiClient({ fetch: vi.fn(() => Promise.resolve(json(historyData))) });
    renderHistory("/history?eventId=evt_member_restricted");
    await screen.findByText("Restricted Member Session");
    expect(screen.getByText("Event roster is restricted")).toBeTruthy();
    expect(screen.queryByText(/Guest billing record/i)).toBeNull();
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: "nearest" });
    });
  });
});
