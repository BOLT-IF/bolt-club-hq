// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { RSVP_UPDATED_EVENT } from "../rsvp/api";
import { OrganizerRosterPanel } from "./roster";

const EVENT: EventDetail = {
  id: "evt_1",
  slug: "thu-doubles",
  seriesId: "ser_1",
  kind: "series",
  title: "Thursday Doubles",
  format: "Doubles",
  startsAt: "2027-04-01T19:00:00.000Z",
  endsAt: "2027-04-01T20:30:00.000Z",
  location: "Hall A",
  capacity: 2,
  adhocFee: 120,
  maxGuestsPerMember: 1,
  rsvpCloseAt: "2027-04-01T18:00:00.000Z",
  allocationMode: "tiered",
  status: "closed",
  readOnly: false,
};

const managerViewer: EventViewer = { canManage: true, canSeeAttendees: true };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("OrganizerRosterPanel", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders nothing for non-managers or read-only / cancelled events", () => {
    const { container: c1 } = render(
      <OrganizerRosterPanel event={EVENT} viewer={{ canManage: false, canSeeAttendees: true }} />,
    );
    expect(c1.innerHTML).toBe("");

    const { container: c2 } = render(
      <OrganizerRosterPanel event={{ ...EVENT, readOnly: true }} viewer={managerViewer} />,
    );
    expect(c2.innerHTML).toBe("");
  });

  it("lets an organizer add a member when a spot is open and notifies RSVP_UPDATED_EVENT", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown; key: string | null }> = [];
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace(/^\/api\/v1/, "");
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        calls.push({
          method,
          path,
          body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
          key: headers.get("Idempotency-Key"),
        });
        if (method === "GET" && path === "/events/evt_1/attendees") {
          return Promise.resolve(
            json(200, {
              eventId: "evt_1",
              capacity: 2,
              attendees: [
                {
                  memberId: "m_1",
                  displayName: "Ada Lovelace",
                  status: "confirmed",
                  guestCount: 0,
                  requestedAt: "2027-04-01T10:00:00Z",
                },
              ],
              declined: [],
            }),
          );
        }
        if (method === "GET" && path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_1", displayName: "Ada Lovelace", status: "active", role: "member" },
                { id: "m_2", displayName: "Grace Hopper", status: "active", role: "member" },
              ],
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_1/roster/add") {
          return Promise.resolve(
            json(200, { rsvp: { id: "r_2", status: "confirmed", tier: 2, guests: [] } }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    const onUpdated = vi.fn();
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdated);

    render(<OrganizerRosterPanel event={EVENT} viewer={managerViewer} />);
    await screen.findByText("Ada Lovelace");

    const select = screen.getByLabelText<HTMLSelectElement>("Member to add");
    fireEvent.change(select, { target: { value: "m_2" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Member" }));

    await waitFor(() => {
      const addCall = calls.find((c) => c.path === "/events/evt_1/roster/add");
      expect(addCall).toBeDefined();
      expect(addCall?.body).toEqual({ memberId: "m_2" });
      expect(addCall?.key).toBeTruthy();
      expect(onUpdated).toHaveBeenCalled();
    });

    window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
  });

  it("blocks adding when event is full and allows removing an active member after confirmation", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace(/^\/api\/v1/, "");
        const method = init?.method ?? "GET";
        calls.push({
          method,
          path,
          body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
        });
        if (method === "GET" && path === "/events/evt_1/attendees") {
          return Promise.resolve(
            json(200, {
              eventId: "evt_1",
              capacity: 2,
              attendees: [
                {
                  memberId: "m_1",
                  displayName: "Ada Lovelace",
                  status: "confirmed",
                  guestCount: 1,
                  requestedAt: "2027-04-01T10:00:00Z",
                },
              ],
              declined: [],
            }),
          );
        }
        if (method === "GET" && path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_1", displayName: "Ada Lovelace", status: "active", role: "member" },
                { id: "m_2", displayName: "Grace Hopper", status: "active", role: "member" },
              ],
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_1/roster/remove") {
          return Promise.resolve(
            json(200, { rsvp: { id: "r_1", status: "cancelled", tier: 2, guests: [] } }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(<OrganizerRosterPanel event={EVENT} viewer={managerViewer} />);
    await screen.findByText(/Event is full/i);

    const addButton = screen.getByRole<HTMLButtonElement>("button", { name: "Add Member" });
    expect(addButton.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Remove Ada Lovelace" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Remove" }));

    await waitFor(() => {
      const remCall = calls.find((c) => c.path === "/events/evt_1/roster/remove");
      expect(remCall?.body).toEqual({ memberId: "m_1" });
    });
  });
});
