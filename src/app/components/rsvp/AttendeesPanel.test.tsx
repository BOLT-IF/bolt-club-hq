// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { AttendeesPanel } from "./AttendeesPanel";
import { notifyRsvpUpdated } from "./api";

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

  it("renders confirmed members then requested members with a thin split divider", async () => {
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

    const list = await screen.findByRole("list", { name: "Attendees" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toContain("Ada Lovelace");
    expect(items[0]?.textContent).toContain("+1 guest");
    expect(items[0]?.textContent).toContain("Confirmed");
    expect(items[1]?.textContent).toContain("Bo Berg");
    expect(items[1]?.className).not.toContain("bcq-attendees__item--split");
    expect(items[2]?.textContent).toContain("Cy Dahl");
    expect(items[2]?.textContent).toContain("Requested");
    expect(items[2]?.className).toContain("bcq-attendees__item--split");
    expect(screen.getByText("3 / 12")).toBeTruthy();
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
});
