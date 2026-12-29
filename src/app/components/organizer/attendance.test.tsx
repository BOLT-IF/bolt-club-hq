import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { AttendancePanel } from "./attendance";

const baseEvent: EventDetail = {
  id: "evt_1",
  slug: "thu-mix-1",
  seriesId: "ser_1",
  kind: "series",
  title: "Thursday Mixed #1",
  format: "Mixed Doubles",
  startsAt: "2027-04-01T18:00:00.000Z",
  endsAt: "2027-04-01T19:30:00.000Z",
  location: "Hall X",
  capacity: 12,
  adhocFee: 100,
  maxGuestsPerMember: 1,
  rsvpCloseAt: "2027-04-01T12:00:00.000Z",
  allocationMode: "tiered",
  status: "closed",
  readOnly: false,
};

const managerViewer: EventViewer = { canManage: true, canSeeAttendees: true };

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("AttendancePanel (S8.1)", () => {
  it("defaults everyone confirmed to attended and lets the organizer flip no-shows and save", async () => {
    let savedBody: unknown = null;
    configureApiClient({
      fetch: (input, init) => {
        if (
          input === "/api/v1/events/evt_1/attendance" &&
          (!init?.method || init.method === "GET")
        ) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                eventId: "evt_1",
                lockedForOrganizer: false,
                canEdit: true,
                hasUnmarked: true,
                attendees: [
                  {
                    kind: "member",
                    id: "rsvp_1",
                    memberId: "mem_1",
                    name: "Alice",
                    tier: 1,
                    attendance: "unknown",
                    effectiveAttendance: "attended",
                  },
                  {
                    kind: "guest",
                    id: "gst_1",
                    rsvpId: "rsvp_1",
                    hostName: "Alice",
                    name: "Bob (guest)",
                    tier: 3,
                    attendance: "unknown",
                    effectiveAttendance: "attended",
                  },
                ],
              }),
              { status: 200 },
            ),
          );
        }
        if (input === "/api/v1/events/evt_1/attendance" && init?.method === "PUT") {
          savedBody = JSON.parse(typeof init.body === "string" ? init.body : "{}");
          return Promise.resolve(
            new Response(
              JSON.stringify({
                eventId: "evt_1",
                lockedForOrganizer: false,
                canEdit: true,
                hasUnmarked: false,
                attendees: [
                  {
                    kind: "member",
                    id: "rsvp_1",
                    memberId: "mem_1",
                    name: "Alice",
                    tier: 1,
                    attendance: "attended",
                    effectiveAttendance: "attended",
                  },
                  {
                    kind: "guest",
                    id: "gst_1",
                    rsvpId: "rsvp_1",
                    hostName: "Alice",
                    name: "Bob (guest)",
                    tier: 3,
                    attendance: "no_show",
                    effectiveAttendance: "no_show",
                  },
                ],
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
        );
      },
    });

    render(<AttendancePanel event={baseEvent} viewer={managerViewer} />);

    expect(await screen.findByText("Alice")).toBeTruthy();
    const bobButton = screen.getByRole("button", { name: /Bob \(guest\)/i });
    fireEvent.click(bobButton);

    const saveButton = screen.getByRole("button", { name: /Save attendance/i });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(savedBody).toEqual({
        rsvps: [{ id: "rsvp_1", attendance: "attended" }],
        guests: [{ id: "gst_1", attendance: "no_show" }],
      });
    });
  });

  it("disables editing when locked and canEdit is false", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              eventId: "evt_1",
              lockedForOrganizer: true,
              canEdit: false,
              hasUnmarked: false,
              attendees: [
                {
                  kind: "member",
                  id: "rsvp_1",
                  memberId: "mem_1",
                  name: "Alice",
                  tier: 1,
                  attendance: "attended",
                  effectiveAttendance: "attended",
                },
              ],
            }),
            { status: 200 },
          ),
        ),
    });

    render(<AttendancePanel event={baseEvent} viewer={managerViewer} />);

    expect(await screen.findByText(/Ask an admin if a correction is needed/i)).toBeTruthy();
    const saveButton = screen.queryByRole("button", { name: /Save attendance/i });
    expect(saveButton).toBeNull();
  });

  it("S16.2: shows + Add Player when canAddPlayer is true, displays Independent guest cue, sends expectedRosterVersion, and keeps unsaved no_show marks across 409 roster_changed", async () => {
    const putCalls: Array<{ body: Record<string, unknown>; key: string | null }> = [];
    const onOpenAddPlayer = vi.fn();

    configureApiClient({
      fetch: (input, init) => {
        if (
          input === "/api/v1/events/evt_1/attendance" &&
          (!init?.method || init.method === "GET")
        ) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                eventId: "evt_1",
                rosterVersion: "g:gst_ind,m:rsvp_1",
                lockedForOrganizer: false,
                canEdit: true,
                canAddPlayer: true,
                closedTerm: false,
                hasUnmarked: true,
                attendees: [
                  {
                    kind: "member",
                    id: "rsvp_1",
                    memberId: "mem_1",
                    name: "Alice",
                    tier: 1,
                    attendance: "unknown",
                    effectiveAttendance: "attended",
                  },
                  {
                    kind: "guest",
                    id: "gst_ind",
                    hostMemberId: "mem_2",
                    hostName: "Ashok",
                    isIndependent: true,
                    name: "Ravi",
                    tier: 3,
                    attendance: "unknown",
                    effectiveAttendance: "attended",
                  },
                ],
              }),
              { status: 200 },
            ),
          );
        }
        if (input === "/api/v1/events/evt_1/attendance" && init?.method === "PUT") {
          const headers = new Headers(init.headers);
          putCalls.push({
            body: JSON.parse(typeof init.body === "string" ? init.body : "{}") as Record<
              string,
              unknown
            >,
            key: headers.get("Idempotency-Key"),
          });
          if (putCalls.length === 1) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  error: "roster_changed",
                  attendance: {
                    eventId: "evt_1",
                    rosterVersion: "g:gst_ind,m:rsvp_1,m:rsvp_2",
                    lockedForOrganizer: false,
                    canEdit: true,
                    canAddPlayer: true,
                    closedTerm: false,
                    hasUnmarked: true,
                    attendees: [
                      {
                        kind: "member",
                        id: "rsvp_1",
                        memberId: "mem_1",
                        name: "Alice",
                        tier: 1,
                        attendance: "unknown",
                        effectiveAttendance: "attended",
                      },
                      {
                        kind: "member",
                        id: "rsvp_2",
                        memberId: "mem_3",
                        name: "Newcomer Bo",
                        tier: 2,
                        attendance: "unknown",
                        effectiveAttendance: "attended",
                      },
                      {
                        kind: "guest",
                        id: "gst_ind",
                        hostMemberId: "mem_2",
                        hostName: "Ashok",
                        isIndependent: true,
                        name: "Ravi",
                        tier: 3,
                        attendance: "unknown",
                        effectiveAttendance: "attended",
                      },
                    ],
                  },
                }),
                { status: 409 },
              ),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                eventId: "evt_1",
                rosterVersion: "g:gst_ind,m:rsvp_1,m:rsvp_2",
                lockedForOrganizer: false,
                canEdit: true,
                canAddPlayer: true,
                closedTerm: false,
                hasUnmarked: false,
                attendees: [
                  {
                    kind: "member",
                    id: "rsvp_1",
                    memberId: "mem_1",
                    name: "Alice",
                    tier: 1,
                    attendance: "no_show",
                    effectiveAttendance: "no_show",
                  },
                  {
                    kind: "member",
                    id: "rsvp_2",
                    memberId: "mem_3",
                    name: "Newcomer Bo",
                    tier: 2,
                    attendance: "attended",
                    effectiveAttendance: "attended",
                  },
                  {
                    kind: "guest",
                    id: "gst_ind",
                    hostMemberId: "mem_2",
                    hostName: "Ashok",
                    isIndependent: true,
                    name: "Ravi",
                    tier: 3,
                    attendance: "attended",
                    effectiveAttendance: "attended",
                  },
                ],
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
        );
      },
    });

    render(
      <AttendancePanel
        event={baseEvent}
        viewer={managerViewer}
        onOpenAddPlayer={onOpenAddPlayer}
      />,
    );

    expect(await screen.findByText("Ravi")).toBeTruthy();
    expect(screen.getByText(/Guest of Ashok/)).toBeTruthy();
    expect(screen.getByText(/Independent/)).toBeTruthy();

    const addPlayerBtn = screen.getByRole("button", { name: /\+ Add Player/i });
    fireEvent.click(addPlayerBtn);
    expect(onOpenAddPlayer).toHaveBeenCalledTimes(1);

    // Mark Alice as No-Show, save -> hits 409 roster_changed -> Newcomer Bo appears, Alice stays No-Show!
    fireEvent.click(screen.getByRole("button", { name: /Alice: Attended/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save attendance/i }));

    expect(await screen.findByText("Newcomer Bo")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/roster changed/i);
    expect(screen.getByRole("button", { name: /Alice: No-Show/i })).toBeTruthy();

    // Resaving uses fresh rosterVersion and rotated idempotency key while keeping Alice's No-Show mark!
    fireEvent.click(screen.getByRole("button", { name: /Save attendance/i }));
    await waitFor(() => {
      expect(putCalls).toHaveLength(2);
      expect(putCalls[0]?.body.expectedRosterVersion).toBe("g:gst_ind,m:rsvp_1");
      expect(putCalls[1]?.body).toEqual({
        rsvps: [
          { id: "rsvp_1", attendance: "no_show" },
          { id: "rsvp_2", attendance: "attended" },
        ],
        guests: [{ id: "gst_ind", attendance: "attended" }],
        expectedRosterVersion: "g:gst_ind,m:rsvp_1,m:rsvp_2",
      });
      expect(putCalls[1]?.key).not.toBe(putCalls[0]?.key);
    });
  });

  it("Gate C: shows Unsaved (N) instead of Locked after 7 days when admin can edit", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              eventId: "evt_1",
              lockedForOrganizer: true,
              canEdit: true,
              hasUnmarked: true,
              rosterVersion: "m:rsvp_1",
              attendees: [
                {
                  kind: "member",
                  id: "rsvp_1",
                  memberId: "mem_1",
                  name: "Alice",
                  tier: 1,
                  attendance: "unknown",
                  effectiveAttendance: "attended",
                },
              ],
            }),
            { status: 200 },
          ),
        ),
    });

    render(<AttendancePanel event={baseEvent} viewer={managerViewer} />);
    await screen.findByText("Alice");
    expect(screen.queryByText("Locked after 7 days")).toBeNull();
    expect(screen.getByText("Default: Attended")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Alice: Attended/i }));
    expect(screen.getByText("Unsaved (1)")).toBeTruthy();
    expect(screen.queryByText("Locked after 7 days")).toBeNull();
  });
});
