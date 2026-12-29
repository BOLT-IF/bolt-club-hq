// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { AttendeesPanel } from "../rsvp/AttendeesPanel";
import { CapacityPanel } from "../rsvp/claim-capacity";
import { AddMemberSheet } from "./AddMemberSheet";
import { RosterRemoveSheet } from "./RosterRemoveSheet";

const v2Event = (over: Partial<EventDetail> = {}): EventDetail => ({
  id: "evt_v2",
  slug: "thu-v2",
  seriesId: "ser_1",
  kind: "series",
  title: "Thursday Doubles",
  format: "Doubles",
  startsAt: "2099-04-01T18:00:00.000Z",
  endsAt: "2099-04-01T19:30:00.000Z",
  location: "Hall A",
  capacity: 12,
  adhocFee: 85,
  maxGuestsPerMember: 2,
  rsvpCloseAt: "2020-04-01T09:00:00.000Z",
  allocationMode: "tiered",
  bookingPolicy: "v2",
  status: "closed",
  readOnly: false,
  ...over,
});

const managerViewer: EventViewer = { canManage: true, canSeeAttendees: true };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const reqPath = (input: RequestInfo | URL): string =>
  (typeof input === "string" ? input : input instanceof URL ? input.href : input.url).replace(
    /^\/api\/v1/,
    "",
  );

const parseBody = (init?: RequestInit): Record<string, unknown> =>
  typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};

describe("S14.3 organizer UI (real /members shape, previews, removal sheet, capacity preview)", () => {
  afterEach(() => {
    cleanup();
    configureApiClient({});
    vi.restoreAllMocks();
  });

  it("populates AddMemberSheet from real /members response (no status field), disables waiter before start, shows displacement preview, and handles 409 stale_action", async () => {
    const addCalls: unknown[] = [];
    let attempt = 0;
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = reqPath(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && path === "/events/evt_v2/attendees") {
          return Promise.resolve(
            json(200, {
              eventId: "evt_v2",
              capacity: 2,
              attendees: [
                {
                  memberId: "m_1",
                  displayName: "Confirmed Carl",
                  status: "confirmed",
                  guestCount: 0,
                  requestedAt: "2099-04-01T08:00:00Z",
                },
                {
                  memberId: "m_wait",
                  displayName: "Waiting Wendy",
                  status: "offered",
                  guestCount: 0,
                  requestedAt: "2099-04-01T08:01:00Z",
                },
              ],
            }),
          );
        }
        if (method === "GET" && path === "/members") {
          // Real /members response has NO status field.
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_1", displayName: "Confirmed Carl", rosterName: "Carl" },
                { id: "m_wait", displayName: "Waiting Wendy", rosterName: "Wendy" },
                { id: "m_new", displayName: "Newcomer Nora", rosterName: null },
              ],
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_v2/roster/add/preview") {
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                eventStatus: "closed",
                memberId: "m_new",
                memberDisplayName: "Newcomer Nora",
                existingStatus: null,
                alreadyConfirmed: false,
                payerMemberId: "m_new",
                payerDisplayName: "Newcomer Nora",
                chargeSek: 85,
                coveredByPass: false,
                hasRetainedCharge: false,
                currentConfirmed: 1,
                currentCapacity: 2,
                finalConfirmed: 2,
                finalCapacity: 2,
                isFull: false,
                beforeStart: true,
                requiresWaiterClaim: false,
                eligibleQueueCount: 1,
                requiresOverride: true,
                displacedOfferCount: 1,
                displacedSeats: [{ seatId: "r_w", kind: "member", displayName: "Waiting Wendy" }],
                expected: {
                  chargeSek: 85,
                  finalCapacity: 2,
                  displacedOfferCount: 1,
                  displacedSeatIds: ["r_w"],
                  currentConfirmed: 1,
                },
              },
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_v2/roster/add") {
          attempt++;
          addCalls.push(parseBody(init));
          if (attempt === 1) {
            return Promise.resolve(
              json(409, {
                error: "stale_action",
                reason: "consequence_changed",
                preview: {
                  policy: "v2",
                  eventStatus: "closed",
                  memberId: "m_new",
                  memberDisplayName: "Newcomer Nora",
                  existingStatus: null,
                  alreadyConfirmed: false,
                  payerMemberId: "m_new",
                  payerDisplayName: "Newcomer Nora",
                  chargeSek: 85,
                  coveredByPass: false,
                  hasRetainedCharge: false,
                  currentConfirmed: 1,
                  currentCapacity: 2,
                  finalConfirmed: 2,
                  finalCapacity: 2,
                  isFull: false,
                  beforeStart: true,
                  requiresWaiterClaim: false,
                  eligibleQueueCount: 2,
                  requiresOverride: true,
                  displacedOfferCount: 2,
                  displacedSeats: [
                    { seatId: "r_w", kind: "member", displayName: "Waiting Wendy" },
                    { seatId: "g_1", kind: "guest", displayName: "Guest of Carl" },
                  ],
                  expected: {
                    chargeSek: 85,
                    finalCapacity: 2,
                    displacedOfferCount: 2,
                    displacedSeatIds: ["g_1", "r_w"],
                    currentConfirmed: 1,
                  },
                },
              }),
            );
          }
          return Promise.resolve(
            json(200, { rsvp: { id: "r_n", status: "confirmed", tier: 2, guests: [] } }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(<AttendeesPanel event={v2Event({ capacity: 2 })} viewer={managerViewer} />);
    await screen.findByText("Confirmed Carl");

    fireEvent.click(screen.getByRole("button", { name: "Add Player" }));

    // Waiting player disabled before start with clear cue.
    const waiterBtn = await screen.findByRole<HTMLButtonElement>("button", {
      name: /Waiting Wendy/i,
    });
    expect(waiterBtn.disabled).toBe(true);
    expect(screen.getByText(/must claim own spot/i)).toBeTruthy();

    // Selecting Newcomer Nora opens in-sheet preview with displacement warning.
    fireEvent.click(screen.getByRole("button", { name: /Newcomer Nora/i }));
    expect(await screen.findByText(/85 kr/)).toBeTruthy();
    expect(screen.getByText(/Waiting Wendy/)).toBeTruthy();

    // First submit hits stale_action -> updates preview inline with Guest of Carl!
    fireEvent.click(screen.getByRole("button", { name: /Add & Displace/i }));
    expect(await screen.findByText(/Guest of Carl/)).toBeTruthy();

    // Renewed confirm succeeds with refreshed expected.
    fireEvent.click(screen.getByRole("button", { name: /Add & Displace/i }));
    await waitFor(() => {
      expect(addCalls).toHaveLength(2);
      expect(addCalls[1]).toMatchObject({
        memberId: "m_new",
        overrideQueue: true,
        expected: { displacedOfferCount: 2, displacedSeatIds: ["g_1", "r_w"] },
      });
    });
  });

  it("shows Player Cancelled vs Reduce Headcount, disables last seat reduction, shows admin-only Correction with note, and handles simple waiting removal", async () => {
    const removeCalls: unknown[] = [];
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = reqPath(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && path === "/events/evt_v2/attendees") {
          return Promise.resolve(
            json(200, {
              eventId: "evt_v2",
              capacity: 2,
              attendees: [
                {
                  memberId: "m_1",
                  displayName: "Alice",
                  status: "confirmed",
                  guestCount: 0,
                  requestedAt: "2099-04-01T08:00:00Z",
                },
                {
                  memberId: "m_wait",
                  displayName: "Bob",
                  status: "waitlisted",
                  guestCount: 0,
                  requestedAt: "2099-04-01T08:01:00Z",
                },
              ],
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_v2/roster/remove/preview") {
          const body = parseBody(init) as { memberId: string; reason?: string };
          if (body.memberId === "m_wait") {
            return Promise.resolve(
              json(200, {
                preview: {
                  policy: "v2",
                  eventStatus: "closed",
                  isAdmin: true,
                  canAdminCorrect: true,
                  targetKind: "member",
                  targetStatus: "waitlisted",
                  isSimpleRemoval: true,
                  reason: "simple",
                  payerMemberId: "m_wait",
                  payerDisplayName: "Bob",
                  reversedSek: 0,
                  retainedSek: 0,
                  reviewNeededCount: 0,
                  hasReusedCharge: false,
                  currentConfirmed: 1,
                  capacityBefore: 2,
                  capacityAfter: 2,
                  canReduceHeadcount: false,
                  cannotReduceToZero: false,
                  affectedSeats: [{ seatId: "r_w", kind: "member", displayName: "Bob" }],
                  withdrawnOfferCount: 0,
                  expected: {
                    reason: "simple",
                    reversedSek: 0,
                    retainedSek: 0,
                    reviewNeededCount: 0,
                    finalCapacity: 2,
                    affectedSeatIds: ["r_w"],
                    withdrawnOfferCount: 0,
                  },
                },
              }),
            );
          }
          const reason = body.reason ?? "player_cancelled";
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                eventStatus: "closed",
                isAdmin: true,
                canAdminCorrect: true,
                targetKind: "member",
                targetStatus: "confirmed",
                isSimpleRemoval: false,
                reason,
                payerMemberId: "m_1",
                payerDisplayName: "Alice",
                reversedSek: reason === "admin_correction" ? 85 : 0,
                retainedSek: reason === "player_cancelled" ? 85 : 0,
                reviewNeededCount: 0,
                hasReusedCharge: false,
                currentConfirmed: 1,
                capacityBefore: 2,
                capacityAfter: 2,
                canReduceHeadcount: false,
                cannotReduceToZero: true,
                affectedSeats: [{ seatId: "r_1", kind: "member", displayName: "Alice" }],
                withdrawnOfferCount: 0,
                expected: {
                  reason,
                  reversedSek: reason === "admin_correction" ? 85 : 0,
                  retainedSek: reason === "player_cancelled" ? 85 : 0,
                  reviewNeededCount: 0,
                  finalCapacity: 2,
                  affectedSeatIds: ["r_1"],
                  withdrawnOfferCount: 0,
                },
              },
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_v2/roster/remove") {
          removeCalls.push(parseBody(init));
          return Promise.resolve(
            json(200, { rsvp: { id: "r_1", status: "cancelled", tier: 2, guests: [] } }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(<AttendeesPanel event={v2Event({ capacity: 2 })} viewer={managerViewer} />);
    await screen.findByText("Alice");

    // Confirmed member opens RosterRemoveSheet with 2 choices + disabled last-seat Reduce Headcount + admin Correction.
    fireEvent.click(screen.getByRole("button", { name: "Remove Alice" }));
    expect(await screen.findByRole("button", { name: /Player Cancelled/i })).toBeTruthy();
    const reduceBtn = screen.getByRole<HTMLButtonElement>("button", { name: /Reduce Headcount/i });
    expect(reduceBtn.disabled).toBe(true);
    expect(screen.getByText(/last remaining confirmed seat/i)).toBeTruthy();

    // Admin correction requires note + shows zero-PII cue.
    fireEvent.click(screen.getByRole("button", { name: /Admin Correction/i }));
    expect(await screen.findByText(/Do not include names or emails\./i)).toBeTruthy();
    const confirmBtn = await screen.findByRole<HTMLButtonElement>("button", {
      name: /Apply Fix/i,
    });
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Correction Note/i), {
      target: { value: "Duplicate entry" },
    });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(removeCalls[0]).toMatchObject({
        memberId: "m_1",
        reason: "admin_correction",
        note: "Duplicate entry",
      });
    });

    // Waiting player opens simple removal view (0 kr).
    fireEvent.click(screen.getByRole("tab", { name: /Waitlist/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove Bob" }));
    expect((await screen.findAllByText(/0 kr/)).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("button", { name: /Reduce Headcount/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Remove" }));
    await waitFor(() => {
      expect(removeCalls[1]).toMatchObject({ memberId: "m_wait", reason: "simple" });
    });
  });

  it("renders inline capacity preview inside CapacityPanel without nesting a second BottomSheet", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = reqPath(input);
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, body });
        if (path === "/events/evt_v2/capacity/preview") {
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                currentCapacity: 4,
                finalCapacity: 2,
                confirmedCount: 3,
                bumpedSeats: [
                  { seatId: "r_3", kind: "member", memberId: "m_3", displayName: "Late Liam" },
                ],
                bumpedSeatCount: 1,
                reversedSek: 85,
                retainedSek: 0,
                reviewNeededCount: 0,
                withdrawnOfferCount: 1,
                offersToIssueCount: 0,
                freeSpotsAfter: 0,
                requiresOverride: true,
                canOverride: true,
                expected: {
                  currentCapacity: 4,
                  finalCapacity: 2,
                  bumpedSeatCount: 1,
                  bumpedSeatIds: ["r_3"],
                  reversedSek: 85,
                  reviewNeededCount: 0,
                  withdrawnOfferCount: 1,
                },
              },
            }),
          );
        }
        return Promise.resolve(
          json(200, { capacity: 2, waitlistedCount: 1, promotedCount: 0, offeredCount: 0 }),
        );
      }),
    });

    render(<CapacityPanel event={v2Event({ capacity: 4 })} viewer={managerViewer} />);
    fireEvent.change(screen.getByLabelText(/New Capacity/i), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview Change" }));

    expect(await screen.findByText(/Late Liam/)).toBeTruthy();
    expect(screen.getByText(/85 kr/)).toBeTruthy();
    // No nested BottomSheet dialog rendered.
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Override$/i }));
    await waitFor(() => {
      const patch = calls.find((c) => c.path === "/events/evt_v2/capacity");
      expect(patch?.body).toEqual({
        capacity: 2,
        override: true,
        expected: {
          currentCapacity: 4,
          finalCapacity: 2,
          bumpedSeatCount: 1,
          bumpedSeatIds: ["r_3"],
          reversedSek: 85,
          reviewNeededCount: 0,
          withdrawnOfferCount: 1,
        },
      });
    });
  });

  it("S15.2: labels non-series members with This Event Only on restricted series, runs preview pre-close, and sends singleEventAccess: true", async () => {
    const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = reqPath(input);
        const method = init?.method ?? "GET";
        calls.push({ method, path, body: parseBody(init) });
        if (method === "GET" && path === "/events/evt_rest/attendees") {
          return Promise.resolve(json(200, { eventId: "evt_rest", capacity: 8, attendees: [] }));
        }
        if (method === "GET" && path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_inv", displayName: "Invited Iris" },
                { id: "m_out", displayName: "Outside Otto" },
              ],
            }),
          );
        }
        if (method === "GET" && path === "/series/ser_rest/invitations") {
          return Promise.resolve(
            json(200, {
              series: {
                id: "ser_rest",
                name: "Invite-Only Night",
                termId: "t1",
                accessMode: "restricted",
                isClosed: false,
              },
              invited: [{ memberId: "m_inv", displayName: "Invited Iris", status: "active" }],
              automaticAccess: { passHolders: [], captains: [] },
              candidates: [],
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_rest/roster/add/preview") {
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                eventStatus: "scheduled",
                memberId: "m_out",
                memberDisplayName: "Outside Otto",
                existingStatus: null,
                alreadyConfirmed: false,
                payerMemberId: "m_out",
                payerDisplayName: "Outside Otto",
                chargeSek: 0,
                coveredByPass: false,
                hasRetainedCharge: false,
                currentConfirmed: 0,
                currentCapacity: 8,
                finalConfirmed: 1,
                finalCapacity: 8,
                isFull: false,
                beforeStart: true,
                requiresWaiterClaim: false,
                eligibleQueueCount: 0,
                requiresOverride: false,
                displacedOfferCount: 0,
                displacedSeats: [],
                singleEventAccess: true,
                expected: {
                  chargeSek: 0,
                  finalCapacity: 8,
                  displacedOfferCount: 0,
                  displacedSeatIds: [],
                  currentConfirmed: 0,
                },
              },
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_rest/roster/add") {
          return Promise.resolve(
            json(200, { rsvp: { id: "r_out", status: "requested", tier: 2, guests: [] } }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(
      <AttendeesPanel
        event={v2Event({
          id: "evt_rest",
          seriesId: "ser_rest",
          seriesAccessMode: "restricted",
          status: "scheduled",
          rsvpCloseAt: "2099-04-01T09:00:00.000Z",
        })}
        viewer={managerViewer}
      />,
    );
    await screen.findByText(/0 \/ 8/);
    fireEvent.click(screen.getByRole("button", { name: "Add Player" }));

    const outsiderBtn = await screen.findByRole("button", { name: /Outside Otto/i });
    expect(outsiderBtn.textContent).toContain("This Event Only");
    const invitedBtn = screen.getByRole("button", { name: /Invited Iris/i });
    expect(invitedBtn.textContent).not.toContain("This Event Only");

    fireEvent.click(outsiderBtn);
    expect(await screen.findByText("This Event Only")).toBeTruthy();
    expect(screen.getByText(/Not on Invited Players/i)).toBeTruthy();
    const confirmBtn = screen.getByRole("button", { name: "Add for Event" });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      const prev = calls.find((c) => c.path === "/events/evt_rest/roster/add/preview");
      expect(prev?.body).toMatchObject({ memberId: "m_out", singleEventAccess: true });
      const add = calls.find((c) => c.path === "/events/evt_rest/roster/add");
      expect(add?.body).toMatchObject({
        memberId: "m_out",
        singleEventAccess: true,
        expected: {
          chargeSek: 0,
          finalCapacity: 8,
          displacedOfferCount: 0,
          displacedSeatIds: [],
          currentConfirmed: 0,
        },
      });
    });
  });
});

describe("S16.2 AddPlayerSheet (Member/Guest tabs, full 8/8 bump, closedTerm, stale & network retry, post-start)", () => {
  afterEach(() => {
    cleanup();
    configureApiClient({});
    vi.restoreAllMocks();
  });

  it("pre-close event renders Member picker only (no Guest tab)", async () => {
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL) => {
        const path = reqPath(input);
        if (path === "/members") {
          return Promise.resolve(
            json(200, { members: [{ id: "m_1", displayName: "Alice", rosterName: "Alice" }] }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(
      <AddMemberSheet
        open
        event={v2Event({
          status: "scheduled",
          rsvpCloseAt: "2099-04-01T09:00:00.000Z",
          startsAt: "2099-04-01T18:00:00.000Z",
        })}
        attendees={[]}
        confirmedSpots={0}
        capacity={8}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByRole("dialog", { name: "Add Player" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /Alice/i })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Guest" })).toBeNull();
  });

  it("post-close Guest flow on full 8/8 event shows payer cues, switch, confirmation, closedTerm banner, 409 stale_action refresh, and preserves key on network retry", async () => {
    const guestAddCalls: Array<{ body: Record<string, unknown>; key: string | null }> = [];
    let attempt = 0;

    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = reqPath(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_play", displayName: "Playing Petra", rosterName: "Petra" },
                { id: "m_absent", displayName: "Ashok", rosterName: "Ashok" },
              ],
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_v2/roster/add-guest/preview") {
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                eventStatus: "closed",
                guestName: "Ravi",
                payerMemberId: "m_absent",
                payerDisplayName: "Ashok",
                payerHasRsvp: false,
                chargeSek: 85,
                currentConfirmed: 8,
                currentCapacity: 8,
                isFull: true,
                finalConfirmed: 9,
                finalCapacity: 9,
                requiresCapacityBump: true,
                beforeStart: true,
                closedTerm: true,
                eligibleQueueCount: 0,
                requiresOverride: false,
                displacedOfferCount: 0,
                displacedSeats: [],
                expected: {
                  chargeSek: 85,
                  currentCapacity: 8,
                  finalCapacity: 9,
                  currentConfirmed: 8,
                  displacedOfferCount: 0,
                  displacedSeatIds: [],
                },
              },
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_v2/roster/add-guest") {
          attempt++;
          const headers = new Headers(init?.headers);
          guestAddCalls.push({
            body: parseBody(init),
            key: headers.get("Idempotency-Key"),
          });
          if (attempt === 1) {
            return Promise.resolve(
              json(409, {
                error: "stale_action",
                reason: "consequence_changed",
                preview: {
                  policy: "v2",
                  eventStatus: "closed",
                  guestName: "Ravi",
                  payerMemberId: "m_absent",
                  payerDisplayName: "Ashok",
                  payerHasRsvp: false,
                  chargeSek: 85,
                  currentConfirmed: 9,
                  currentCapacity: 9,
                  isFull: true,
                  finalConfirmed: 10,
                  finalCapacity: 10,
                  requiresCapacityBump: true,
                  beforeStart: true,
                  closedTerm: true,
                  eligibleQueueCount: 0,
                  requiresOverride: false,
                  displacedOfferCount: 0,
                  displacedSeats: [],
                  expected: {
                    chargeSek: 85,
                    currentCapacity: 9,
                    finalCapacity: 10,
                    currentConfirmed: 9,
                    displacedOfferCount: 0,
                    displacedSeatIds: [],
                  },
                },
              }),
            );
          }
          if (attempt === 2) {
            return Promise.reject(new TypeError("Failed to fetch"));
          }
          return Promise.resolve(
            json(200, {
              guest: { id: "gst_1", hostMemberId: "m_absent", status: "confirmed" },
              chargedSek: 85,
              capacityBefore: 9,
              capacityAfter: 10,
            }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    const onAdded = vi.fn();
    const onClose = vi.fn();

    render(
      <AddMemberSheet
        open
        event={v2Event({ capacity: 8, status: "closed" })}
        attendees={[
          {
            memberId: "m_play",
            displayName: "Playing Petra",
            status: "confirmed",
            guestCount: 0,
            requestedAt: "2026-12-29T10:00:00Z",
          },
        ]}
        confirmedSpots={8}
        capacity={8}
        onClose={onClose}
        onAdded={onAdded}
      />,
    );

    expect(await screen.findByRole("dialog", { name: "Add Player" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Member" })).toBeTruthy();
    const guestTab = screen.getByRole("tab", { name: "Guest" });
    fireEvent.click(guestTab);

    expect(
      await screen.findByText(/This first name will be shown on the event roster\./i),
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Guest Name/i), { target: { value: "Ravi" } });

    const absentPayerBtn = await screen.findByRole("button", { name: /Ashok/i });
    expect(absentPayerBtn.textContent).toContain("Not playing");
    const playingPayerBtn = screen.getByRole("button", { name: /Playing Petra/i });
    expect(playingPayerBtn.textContent).not.toContain("Not playing");

    fireEvent.click(absentPayerBtn);

    const switchEl = screen.getByRole("switch", { name: /Payer Agreed to Cover Fee/i });
    expect(switchEl.getAttribute("aria-checked")).toBe("false");
    const reviewBtn = screen.getByRole<HTMLButtonElement>("button", { name: "Review & Add" });
    expect(reviewBtn.disabled).toBe(true);

    fireEvent.click(switchEl);
    expect(switchEl.getAttribute("aria-checked")).toBe("true");
    expect(reviewBtn.disabled).toBe(false);

    fireEvent.click(reviewBtn);

    expect(await screen.findByText(/Ravi · Guest of Ashok/)).toBeTruthy();
    expect(screen.getByText(/Ashok will be charged 85 kr now\./)).toBeTruthy();
    expect(screen.getByText(/8\/8 → 9\/9/)).toBeTruthy();
    expect(screen.getByText("Closed Term")).toBeTruthy();

    const raiseNineBtn = screen.getByRole("button", { name: "Raise to 9 & Add" });
    fireEvent.click(raiseNineBtn);

    // 409 stale_action -> refreshes preview in place to 9/9 -> 10/10 and rotates key.
    expect(await screen.findByText(/9\/9 → 10\/10/)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/roster changed/i);
    const raiseTenBtn = screen.getByRole("button", { name: "Raise to 10 & Add" });

    // Network error -> preserves the SAME idempotency key for retry!
    fireEvent.click(raiseTenBtn);
    expect(await screen.findByText(/Connection lost/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Raise to 10 & Add" }));
    await waitFor(() => {
      expect(guestAddCalls).toHaveLength(3);
      expect(guestAddCalls[0]?.key).toBeTruthy();
      expect(guestAddCalls[1]?.key).not.toBe(guestAddCalls[0]?.key);
      expect(guestAddCalls[2]?.key).toBe(guestAddCalls[1]?.key);
      expect(guestAddCalls[2]?.body).toMatchObject({
        hostMemberId: "m_absent",
        guestName: "Ravi",
        bumpCapacity: true,
        expected: { currentCapacity: 9, finalCapacity: 10, currentConfirmed: 9 },
      });
      expect(onAdded).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });

  it("post-start Member tab enables waitlisted and offered players", async () => {
    const addCalls: Record<string, unknown>[] = [];
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = reqPath(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && path === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_wait", displayName: "Waiting Wendy", rosterName: "Wendy" },
                { id: "m_off", displayName: "Offered Otto", rosterName: "Otto" },
              ],
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_v2/roster/add/preview") {
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                eventStatus: "closed",
                memberId: "m_wait",
                memberDisplayName: "Waiting Wendy",
                existingStatus: "waitlisted",
                alreadyConfirmed: false,
                payerMemberId: "m_wait",
                payerDisplayName: "Waiting Wendy",
                chargeSek: 85,
                coveredByPass: false,
                hasRetainedCharge: false,
                currentConfirmed: 8,
                currentCapacity: 8,
                finalConfirmed: 9,
                finalCapacity: 9,
                isFull: true,
                requiresCapacityBump: true,
                beforeStart: false,
                closedTerm: false,
                requiresWaiterClaim: false,
                eligibleQueueCount: 1,
                requiresOverride: false,
                displacedOfferCount: 0,
                displacedSeats: [],
                expected: {
                  chargeSek: 85,
                  currentCapacity: 8,
                  finalCapacity: 9,
                  displacedOfferCount: 0,
                  displacedSeatIds: [],
                  currentConfirmed: 8,
                },
              },
            }),
          );
        }
        if (method === "POST" && path === "/events/evt_v2/roster/add") {
          addCalls.push(parseBody(init));
          return Promise.resolve(
            json(200, { rsvp: { id: "r_w", status: "confirmed", tier: 2, guests: [] } }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    render(
      <AddMemberSheet
        open
        event={v2Event({
          startsAt: "2020-04-01T18:00:00.000Z",
          endsAt: "2099-04-01T19:30:00.000Z",
          status: "closed",
          capacity: 8,
        })}
        attendees={[
          {
            memberId: "m_wait",
            displayName: "Waiting Wendy",
            status: "waitlisted",
            guestCount: 0,
            requestedAt: "2020-04-01T08:00:00Z",
          },
          {
            memberId: "m_off",
            displayName: "Offered Otto",
            status: "offered",
            guestCount: 0,
            requestedAt: "2020-04-01T08:01:00Z",
          },
        ]}
        confirmedSpots={8}
        capacity={8}
        onClose={() => {}}
      />,
    );

    const wendyBtn = await screen.findByRole<HTMLButtonElement>("button", {
      name: /Waiting Wendy/i,
    });
    const ottoBtn = screen.getByRole<HTMLButtonElement>("button", { name: /Offered Otto/i });
    expect(wendyBtn.disabled).toBe(false);
    expect(ottoBtn.disabled).toBe(false);
    expect(screen.queryByText(/Must claim own spot/i)).toBeNull();

    fireEvent.click(wendyBtn);
    const raiseBtn = await screen.findByRole("button", { name: "Raise to 9 & Add" });
    fireEvent.click(raiseBtn);

    await waitFor(() => {
      expect(addCalls).toHaveLength(1);
      expect(addCalls[0]).toMatchObject({
        memberId: "m_wait",
        bumpCapacity: true,
      });
    });
  });

  it("Gate C: RosterRemoveSheet exposes Restore Capacity switch for attributable admin_correction and resets on stale_action", async () => {
    const previewCalls: Array<Record<string, unknown>> = [];
    const removeCalls: Array<Record<string, unknown>> = [];
    let removeAttempt = 0;

    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = reqPath(input);
        const body = parseBody(init);
        if (path === "/events/evt_v2/roster/remove/preview") {
          previewCalls.push(body);
          const restoring = body.restoreCapacity === true;
          return Promise.resolve(
            json(200, {
              preview: {
                policy: "v2",
                eventStatus: "closed",
                isAdmin: true,
                canAdminCorrect: true,
                canRestoreCapacity: true,
                targetKind: "guest",
                targetStatus: "confirmed",
                isSimpleRemoval: false,
                reason: "admin_correction",
                payerMemberId: "m_payer",
                payerDisplayName: "Ashok",
                reversedSek: 85,
                retainedSek: 0,
                reviewNeededCount: 0,
                hasReusedCharge: false,
                currentConfirmed: 9,
                capacityBefore: 9,
                capacityAfter: restoring ? 8 : 9,
                canReduceHeadcount: true,
                cannotReduceToZero: false,
                affectedSeats: [{ seatId: "g_1", kind: "guest", displayName: "Ravi (Ashok)" }],
                withdrawnOfferCount: 0,
                expected: {
                  reason: "admin_correction",
                  reversedSek: 85,
                  retainedSek: 0,
                  reviewNeededCount: 0,
                  finalCapacity: restoring ? 8 : 9,
                  affectedSeatIds: ["g_1"],
                  withdrawnOfferCount: 0,
                },
              },
            }),
          );
        }
        if (path === "/events/evt_v2/roster/remove") {
          removeAttempt++;
          removeCalls.push(body);
          if (removeAttempt === 1) {
            return Promise.resolve(
              json(409, {
                error: "stale_action",
                reason: "consequence_changed",
                preview: {
                  policy: "v2",
                  eventStatus: "closed",
                  isAdmin: true,
                  canAdminCorrect: true,
                  canRestoreCapacity: false,
                  targetKind: "guest",
                  targetStatus: "confirmed",
                  isSimpleRemoval: false,
                  reason: "admin_correction",
                  payerMemberId: "m_payer",
                  payerDisplayName: "Ashok",
                  reversedSek: 85,
                  retainedSek: 0,
                  reviewNeededCount: 0,
                  hasReusedCharge: false,
                  currentConfirmed: 9,
                  capacityBefore: 9,
                  capacityAfter: 9,
                  canReduceHeadcount: true,
                  cannotReduceToZero: false,
                  affectedSeats: [{ seatId: "g_1", kind: "guest", displayName: "Ravi (Ashok)" }],
                  withdrawnOfferCount: 0,
                  expected: {
                    reason: "admin_correction",
                    reversedSek: 85,
                    retainedSek: 0,
                    reviewNeededCount: 0,
                    finalCapacity: 9,
                    affectedSeatIds: ["g_1"],
                    withdrawnOfferCount: 0,
                  },
                },
              }),
            );
          }
          return Promise.resolve(
            json(200, {
              guest: { id: "g_1", status: "cancelled" },
              capacityBefore: 9,
              capacityAfter: 9,
            }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    const onRemoved = vi.fn();
    const { rerender } = render(
      <RosterRemoveSheet
        open
        event={v2Event({ status: "closed", capacity: 9 })}
        target={{
          memberId: "m_payer",
          guestId: "g_1",
          label: "Ravi · Guest of Ashok",
          status: "confirmed",
        }}
        onClose={() => {}}
        onRemoved={onRemoved}
      />,
    );

    const toggle = await screen.findByRole<HTMLInputElement>("switch", {
      name: /Restore Capacity \(9 → 8\)/i,
    });
    expect(toggle.checked).toBe(false);
    expect(screen.getByText("9 → 9")).toBeTruthy();

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(screen.getByText("9 → 8")).toBeTruthy();
      expect(previewCalls.at(-1)).toMatchObject({
        reason: "admin_correction",
        restoreCapacity: true,
      });
    });

    // Re-rendering with a fresh inline target object literal preserves toggle & does not re-fetch preview.
    const previewCountBeforeRerender = previewCalls.length;
    rerender(
      <RosterRemoveSheet
        open
        event={v2Event({ status: "closed", capacity: 9 })}
        target={{
          memberId: "m_payer",
          guestId: "g_1",
          label: "Ravi · Guest of Ashok",
          status: "confirmed",
        }}
        onClose={() => {}}
        onRemoved={onRemoved}
      />,
    );
    expect(
      screen.getByRole<HTMLInputElement>("switch", { name: /Restore Capacity \(9 → 8\)/i }).checked,
    ).toBe(true);
    expect(previewCalls.length).toBe(previewCountBeforeRerender);

    fireEvent.change(screen.getByPlaceholderText(/Describe the mistaken entry/i), {
      target: { value: "Wrong payer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply Fix" }));

    // First submit returns stale_action with canRestoreCapacity: false -> toggle hides and resets.
    await waitFor(() => {
      expect(removeCalls[0]).toMatchObject({
        reason: "admin_correction",
        restoreCapacity: true,
      });
      expect(screen.queryByRole("switch", { name: /Restore Capacity/i })).toBeNull();
      expect(screen.getByText("9 → 9")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Apply Fix" }));
    await waitFor(() => {
      expect(removeCalls[1]).toBeTruthy();
      expect(removeCalls[1]?.restoreCapacity).toBeUndefined();
      expect(onRemoved).toHaveBeenCalledTimes(1);
    });
  });

  it("Gate C: AddPlayerSheet shows attendees loading/error retry, selected payer cue when filtered out, and tab arrow-key switching", async () => {
    const onRetryAttendees = vi.fn();
    configureApiClient({
      fetch: vi.fn((input: RequestInfo | URL) => {
        if (reqPath(input) === "/members") {
          return Promise.resolve(
            json(200, {
              members: [
                { id: "m_1", displayName: "Ashok Rao" },
                { id: "m_2", displayName: "Beatrice Lind" },
              ],
            }),
          );
        }
        return Promise.resolve(json(404, {}));
      }),
    });

    const { rerender } = render(
      <AddMemberSheet
        open
        event={v2Event({ status: "closed", capacity: 8 })}
        attendees={[]}
        confirmedSpots={0}
        capacity={8}
        attendeesLoading
        onClose={() => {}}
        onRetryAttendees={onRetryAttendees}
      />,
    );

    expect(screen.getByText(/Loading roster/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Ashok Rao/i })).toBeNull();

    rerender(
      <AddMemberSheet
        open
        event={v2Event({ status: "closed", capacity: 8 })}
        attendees={[]}
        confirmedSpots={0}
        capacity={8}
        attendeesError="Couldn't load roster. Please try again."
        onClose={() => {}}
        onRetryAttendees={onRetryAttendees}
      />,
    );
    expect(screen.getByRole("alert").textContent).toMatch(/Couldn't load roster/i);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryAttendees).toHaveBeenCalledTimes(1);

    rerender(
      <AddMemberSheet
        open
        event={v2Event({ status: "closed", capacity: 8 })}
        attendees={[]}
        confirmedSpots={0}
        capacity={8}
        onClose={() => {}}
      />,
    );

    const memberTab = screen.getByRole("tab", { name: "Member" });
    memberTab.focus();
    fireEvent.keyDown(memberTab, { key: "ArrowRight" });
    const guestTab = screen.getByRole("tab", { name: "Guest" });
    expect(guestTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(await screen.findByRole("button", { name: /Ashok Rao/i }));
    fireEvent.change(screen.getByLabelText("Search payers"), { target: { value: "Beatrice" } });
    expect(document.querySelector("[data-selected-payer='true']")?.textContent).toBe(
      "Selected payer: Ashok Rao",
    );

    fireEvent.keyDown(guestTab, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "Member" }).getAttribute("aria-selected")).toBe("true");
  });
});
