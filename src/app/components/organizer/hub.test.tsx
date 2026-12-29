// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { AttendeesPanel } from "../rsvp/AttendeesPanel";
import { RSVP_UPDATED_EVENT } from "../rsvp/api";
import { ToastProvider } from "../ui";
import { OrganizerToolsHub } from "./hub";

const EVENT: EventDetail = {
  id: "evt_1",
  slug: "thu-doubles",
  seriesId: "ser_1",
  kind: "series",
  title: "Thursday Doubles",
  format: "Mixed Doubles",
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

describe("OrganizerToolsHub & integrated AttendeesPanel roster controls", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("hides OrganizerToolsHub for plain members and cancelled events", () => {
    const { container: c1 } = render(
      <OrganizerToolsHub event={EVENT} viewer={{ canManage: false, canSeeAttendees: true }} />,
    );
    expect(c1.innerHTML).toBe("");

    const { container: c2 } = render(
      <OrganizerToolsHub event={{ ...EVENT, status: "cancelled" }} viewer={managerViewer} />,
    );
    expect(c2.innerHTML).toBe("");
  });

  it("renders a compact grouped list and opens Bottom Sheets for each tool", async () => {
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace(/^\/api\/v1/, "");
        if (path === "/events/evt_1/attendance") {
          return Promise.resolve(
            json(200, {
              eventId: "evt_1",
              lockedForOrganizer: false,
              canEdit: true,
              hasUnmarked: false,
              attendees: [],
            }),
          );
        }
        return Promise.resolve(json(200, { players: [], url: null }));
      }),
    });

    render(<OrganizerToolsHub event={EVENT} viewer={managerViewer} />);
    expect(screen.getByText("Organizer Tools")).toBeTruthy();
    expect(screen.getByText("2 spots")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Event Capacity/i }));
    expect(await screen.findByRole("dialog", { name: "Event Capacity" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update Capacity" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: /Roster & Draw Link/i }));
    expect(await screen.findByRole("dialog", { name: "Roster & Draw" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /Copy list/i })).toBeTruthy();
  });

  it("lets an organizer add a member from the searchable Add Member sheet inside AttendeesPanel", async () => {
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
            }),
          );
        }
        if (method === "GET" && path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_1", displayName: "Ada Lovelace", status: "active" },
                { id: "m_2", displayName: "Grace Hopper", status: "active" },
                { id: "m_3", displayName: "Linus Torvalds", status: "active" },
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

    render(<AttendeesPanel event={EVENT} viewer={managerViewer} />);
    await screen.findByText("Ada Lovelace");

    fireEvent.click(screen.getByRole("button", { name: "Add Player" }));
    const search = await screen.findByLabelText("Search members");
    fireEvent.change(search, { target: { value: "Grace" } });

    expect(screen.queryByText("Linus Torvalds")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /Grace Hopper/i }));

    await waitFor(() => {
      const addCall = calls.find((c) => c.path === "/events/evt_1/roster/add");
      expect(addCall?.body).toEqual({ memberId: "m_2" });
      expect(addCall?.key).toBeTruthy();
      expect(onUpdated).toHaveBeenCalled();
    });

    window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
  });

  it("shows full notice in Add Member sheet when full and supports inline Remove with confirmation", async () => {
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
                  guests: [{ status: "confirmed", requestedAt: "2027-04-01T10:00:00Z" }],
                  requestedAt: "2027-04-01T10:00:00Z",
                },
              ],
            }),
          );
        }
        if (method === "GET" && path === "/members") {
          return Promise.resolve(json(200, { members: [] }));
        }
        if (method === "POST" && path === "/events/evt_1/roster/remove") {
          return Promise.resolve(
            json(200, { rsvp: { id: "r_1", status: "cancelled", tier: 2, guests: [] } }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(
      <AttendeesPanel
        event={{ ...EVENT, status: "scheduled", rsvpCloseAt: "2099-04-01T18:00:00.000Z" }}
        viewer={managerViewer}
      />,
    );
    await screen.findByText("Ada Lovelace");

    fireEvent.click(screen.getByRole("button", { name: "Add Player" }));
    expect(await screen.findByText(/Event is full/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: "Remove Ada Lovelace" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Remove" }));

    await waitFor(() => {
      const remCall = calls.find((c) => c.path === "/events/evt_1/roster/remove");
      expect(remCall?.body).toEqual({ memberId: "m_1" });
    });
  });

  it("allows adding a member in AddMemberSheet when 1 of 2 spots is confirmed and 1 guest is waitlisted", async () => {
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
                  guests: [{ status: "waitlisted", requestedAt: "2027-04-01T10:01:00Z" }],
                  requestedAt: "2027-04-01T10:00:00Z",
                },
              ],
            }),
          );
        }
        if (method === "GET" && path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_1", displayName: "Ada Lovelace", status: "active" },
                { id: "m_2", displayName: "Grace Hopper", status: "active" },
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

    render(<AttendeesPanel event={EVENT} viewer={managerViewer} />);
    await screen.findByText("1 / 2");

    fireEvent.click(screen.getByRole("button", { name: "Add Player" }));
    const graceBtn = await screen.findByRole("button", { name: /Grace Hopper/i });
    expect(screen.queryByText(/Event is full/i)).toBeNull();
    fireEvent.click(graceBtn);

    await waitFor(() => {
      const addCall = calls.find((c) => c.path === "/events/evt_1/roster/add");
      expect(addCall?.body).toEqual({ memberId: "m_2" });
    });
  });

  it("renders Invited Players row in OrganizerToolsHub for restricted series events and opens InvitedPlayersSheet", async () => {
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace(/^\/api\/v1/, "");
        if (path === "/series/ser_1/invitations") {
          return Promise.resolve(
            json(200, {
              series: {
                id: "ser_1",
                name: "Thursday Doubles",
                termId: "t1",
                accessMode: "restricted",
                isClosed: false,
              },
              invited: [],
              automaticAccess: { passHolders: [], captains: [] },
              candidates: [],
            }),
          );
        }
        return Promise.resolve(json(200, { attendees: [] }));
      }),
    });

    render(
      <ToastProvider>
        <OrganizerToolsHub
          event={{ ...EVENT, seriesAccessMode: "restricted" }}
          viewer={managerViewer}
        />
      </ToastProvider>,
    );
    const btn = screen.getByRole("button", { name: /Invited Players/i });
    fireEvent.click(btn);
    expect(await screen.findByRole("dialog", { name: "Invited Players" })).toBeTruthy();
  });

  it("S16.2: preserves unsaved no_show marks across + Add Player -> Back, error, and successful add (with reload)", async () => {
    let addedGuest = false;
    let previewShouldFail = true;

    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace(/^\/api\/v1/, "");
        const method = init?.method ?? "GET";

        if (method === "GET" && path === "/events/evt_1/attendance") {
          return Promise.resolve(
            json(200, {
              eventId: "evt_1",
              rosterVersion: addedGuest ? "g:gst_new,m:rsvp_1" : "m:rsvp_1",
              lockedForOrganizer: false,
              canEdit: true,
              canAddPlayer: true,
              closedTerm: false,
              hasUnmarked: true,
              attendees: addedGuest
                ? [
                    {
                      kind: "member",
                      id: "rsvp_1",
                      memberId: "m_1",
                      name: "Ada Lovelace",
                      tier: 1,
                      attendance: "unknown",
                      effectiveAttendance: "attended",
                    },
                    {
                      kind: "guest",
                      id: "gst_new",
                      hostMemberId: "m_1",
                      hostName: "Ada Lovelace",
                      isIndependent: true,
                      name: "Ravi",
                      tier: 3,
                      attendance: "unknown",
                      effectiveAttendance: "attended",
                    },
                  ]
                : [
                    {
                      kind: "member",
                      id: "rsvp_1",
                      memberId: "m_1",
                      name: "Ada Lovelace",
                      tier: 1,
                      attendance: "unknown",
                      effectiveAttendance: "attended",
                    },
                  ],
            }),
          );
        }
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
              independentGuests: addedGuest
                ? [
                    {
                      id: "gst_new",
                      hostMemberId: "m_1",
                      hostDisplayName: "Ada Lovelace",
                      status: "confirmed",
                      requestedAt: "2027-04-01T19:05:00Z",
                    },
                  ]
                : [],
              declined: [],
            }),
          );
        }
        if (method === "GET" && path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [{ id: "m_1", displayName: "Ada Lovelace", rosterName: "Ada" }],
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_1/roster/add-guest/preview") {
          if (previewShouldFail) {
            previewShouldFail = false;
            return Promise.resolve(json(500, { error: "server_error" }));
          }
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                eventStatus: "closed",
                guestName: "Ravi",
                payerMemberId: "m_1",
                payerDisplayName: "Ada Lovelace",
                payerHasRsvp: true,
                chargeSek: 120,
                currentConfirmed: 1,
                currentCapacity: 2,
                isFull: false,
                finalConfirmed: 2,
                finalCapacity: 2,
                requiresCapacityBump: false,
                beforeStart: false,
                closedTerm: false,
                eligibleQueueCount: 0,
                requiresOverride: false,
                displacedOfferCount: 0,
                displacedSeats: [],
                expected: {
                  chargeSek: 120,
                  currentCapacity: 2,
                  finalCapacity: 2,
                  currentConfirmed: 1,
                  displacedOfferCount: 0,
                  displacedSeatIds: [],
                },
              },
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_1/roster/add-guest") {
          addedGuest = true;
          return Promise.resolve(
            json(200, {
              guest: { id: "gst_new", hostMemberId: "m_1", status: "confirmed" },
              chargedSek: 120,
              capacityBefore: 2,
              capacityAfter: 2,
            }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(<OrganizerToolsHub event={{ ...EVENT, bookingPolicy: "v2" }} viewer={managerViewer} />);

    // Open Attendance and mark Ada Lovelace as No-Show (unsaved).
    fireEvent.click(screen.getByRole("button", { name: /Attendance/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Ada Lovelace: Attended/i }));
    expect(screen.getByRole("button", { name: /Ada Lovelace: No-Show/i })).toBeTruthy();

    // 1. Click + Add Player -> swaps to Add Player sheet -> Back reopens Attendance with No-Show intact.
    fireEvent.click(screen.getByRole("button", { name: /\+ Add Player/i }));
    expect(await screen.findByRole("dialog", { name: "Add Player" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("dialog", { name: "Attendance" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /Ada Lovelace: No-Show/i })).toBeTruthy();

    // 2. Click + Add Player -> Guest tab -> trigger preview error -> Back still keeps No-Show intact.
    fireEvent.click(screen.getByRole("button", { name: /\+ Add Player/i }));
    fireEvent.click(await screen.findByRole("tab", { name: "Guest" }));
    fireEvent.change(screen.getByLabelText(/Guest Name/i), { target: { value: "Ravi" } });
    fireEvent.click(await screen.findByRole("button", { name: /Ada Lovelace/i }));
    fireEvent.click(screen.getByRole("switch", { name: /Payer Agreed to Cover Fee/i }));
    fireEvent.click(screen.getByRole("button", { name: "Review & Add" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("button", { name: /Ada Lovelace: No-Show/i })).toBeTruthy();

    // 3. Click + Add Player -> Guest tab -> successful add reopens Attendance with live Ravi row AND Ada still No-Show!
    fireEvent.click(screen.getByRole("button", { name: /\+ Add Player/i }));
    fireEvent.click(await screen.findByRole("tab", { name: "Guest" }));
    fireEvent.change(screen.getByLabelText(/Guest Name/i), { target: { value: "Ravi" } });
    fireEvent.click(await screen.findByRole("button", { name: /Ada Lovelace/i }));
    fireEvent.click(screen.getByRole("switch", { name: /Payer Agreed to Cover Fee/i }));
    fireEvent.click(screen.getByRole("button", { name: "Review & Add" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add Guest" }));

    expect(await screen.findByRole("dialog", { name: "Attendance" })).toBeTruthy();
    expect(await screen.findByText("Ravi")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Ada Lovelace: No-Show/i })).toBeTruthy();
  });

  it("Gate C: waits for getEventAttendees before showing Add Player candidates and surfaces retryable errors", async () => {
    let attendeesCalls = 0;
    let rejectFirst: ((err: Error) => void) | null = null;
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace(/^\/api\/v1/, "");
        if (path === "/events/evt_1/attendance") {
          return Promise.resolve(
            json(200, {
              eventId: "evt_1",
              lockedForOrganizer: false,
              canEdit: true,
              canAddPlayer: true,
              closedTerm: false,
              hasUnmarked: false,
              rosterVersion: "m:r_1",
              attendees: [
                {
                  kind: "member",
                  id: "r_1",
                  memberId: "m_1",
                  name: "Ada Lovelace",
                  tier: 1,
                  attendance: "unknown",
                  effectiveAttendance: "attended",
                },
              ],
            }),
          );
        }
        if (path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_1", displayName: "Ada Lovelace" },
                { id: "m_2", displayName: "Grace Hopper" },
              ],
            }),
          );
        }
        if (path === "/events/evt_1/attendees") {
          attendeesCalls++;
          if (attendeesCalls === 1) {
            return new Promise<Response>((_resolve, reject) => {
              rejectFirst = reject;
            });
          }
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
            }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(<OrganizerToolsHub event={{ ...EVENT, bookingPolicy: "v2" }} viewer={managerViewer} />);
    fireEvent.click(screen.getByRole("button", { name: /Attendance/i }));
    fireEvent.click(await screen.findByRole("button", { name: /\+ Add Player/i }));

    expect(await screen.findByRole("dialog", { name: "Add Player" })).toBeTruthy();
    expect(screen.getByText(/Loading roster/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Grace Hopper/i })).toBeNull();

    // Fail the first attendees load -> shows error + Retry button.
    rejectFirst!(new Error("offline"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("button", { name: /Grace Hopper/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Ada Lovelace/i })).toBeNull();
  });
});
