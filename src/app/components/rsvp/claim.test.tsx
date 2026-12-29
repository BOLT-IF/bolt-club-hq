import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { Slot } from "../../routes/events/slots";
import { ToastProvider } from "../ui";
import type { RsvpView } from "./api";
import { CapacityPanel } from "./claim-capacity";
import "./register";

const closedEvent = (over: Partial<EventDetail> = {}): EventDetail => ({
  id: "evt_1",
  slug: "k3f9xq2m",
  seriesId: "ser_1",
  kind: "series",
  title: "Thu",
  format: "Mixed Doubles",
  startsAt: "2099-03-11T18:00:00.000Z",
  endsAt: "2099-03-11T19:30:00.000Z",
  location: "Hall X",
  capacity: 12,
  adhocFee: 120,
  maxGuestsPerMember: 2,
  rsvpCloseAt: "2020-03-10T18:00:00.000Z",
  allocationMode: "tiered",
  status: "closed",
  readOnly: false,
  ...over,
});

const viewer: EventViewer = { canManage: false, canSeeAttendees: true };
const managerViewer: EventViewer = { canManage: true, canSeeAttendees: true };

const view = (over: Partial<RsvpView> = {}): RsvpView => ({
  id: "rsv_1",
  status: "offered",
  tier: 2,
  guests: [],
  ...over,
});

interface Call {
  method: string;
  path: string;
  body: unknown;
  key: string | null;
}

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("CapacityPanel & RsvpSlot claim (S4.4b)", () => {
  it("claims an offered spot with Idempotency-Key", async () => {
    const calls: Call[] = [];
    configureApiClient({
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        const call: Call = {
          method: init?.method ?? "GET",
          path: input.replace("/api/v1", ""),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          key: headers.get("Idempotency-Key"),
        };
        calls.push(call);
        if (call.method === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                rsvp: view({ status: "offered" }),
                freeSpots: 1,
                waitlistCount: 1,
                isPastCutoff: true,
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ rsvp: view({ status: "confirmed" }) }), { status: 200 }),
        );
      },
    });

    render(
      <ToastProvider>
        <Slot name="RsvpSlot" event={closedEvent()} viewer={viewer} />
      </ToastProvider>,
    );
    const btn = await screen.findByRole("button", { name: "Claim Spot" });
    fireEvent.click(btn);

    await waitFor(() => {
      const post = calls.find((c) => c.method === "POST");
      expect(post?.path).toBe("/events/evt_1/claim");
      expect(post?.key).toBeTruthy();
      expect(screen.getByText(/spot claimed/i)).toBeTruthy();
    });
  });

  it("shows capacity_below_confirmed override dialog and retries with override: true", async () => {
    const calls: Call[] = [];
    configureApiClient({
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        const call: Call = {
          method: init?.method ?? "GET",
          path: input.replace("/api/v1", ""),
          body,
          key: headers.get("Idempotency-Key"),
        };
        calls.push(call);
        if ((body as { override?: boolean } | undefined)?.override) {
          return Promise.resolve(
            new Response(JSON.stringify({ capacity: 2, waitlistedCount: 1 }), { status: 200 }),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ error: "capacity_below_confirmed", confirmedCount: 3, capacity: 2 }),
            { status: 409 },
          ),
        );
      },
    });

    render(<CapacityPanel event={closedEvent({ capacity: 4 })} viewer={managerViewer} />);
    const input = screen.getByLabelText(/new capacity/i);
    fireEvent.change(input, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Update Capacity" }));

    expect(await screen.findByText(/3 confirmed/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /override/i }));

    await waitFor(() => {
      expect(calls).toHaveLength(2);
      expect(calls[1]?.body).toEqual({ capacity: 2, override: true });
      expect(screen.getByText(/capacity updated to 2/i)).toBeTruthy();
    });
  });

  it("renders only one authoritative RsvpSlot card when status is offered, and refreshes on claim", async () => {
    let currentStatus: RsvpView["status"] = "offered";
    configureApiClient({
      fetch: (input, init) => {
        const method = init?.method ?? "GET";
        if (method === "POST" && input.endsWith("/claim")) {
          currentStatus = "confirmed";
          return Promise.resolve(
            new Response(JSON.stringify({ rsvp: view({ status: "confirmed" }) }), { status: 200 }),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rsvp: view({ status: currentStatus }),
              freeSpots: currentStatus === "offered" ? 1 : 0,
              waitlistCount: 1,
              isPastCutoff: true,
            }),
            { status: 200 },
          ),
        );
      },
    });

    const { container } = render(
      <ToastProvider>
        <Slot name="RsvpSlot" event={closedEvent()} viewer={viewer} />
      </ToastProvider>,
    );
    const claimBtn = await screen.findByRole("button", { name: "Claim Spot" });

    // Only one authoritative RsvpPanel renders during offered state (no duplicate/conflicting card).
    expect(container.querySelectorAll(".bcq-rsvp")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Leave Waitlist" })).toBeTruthy();

    fireEvent.click(claimBtn);
    await waitFor(() => {
      expect(screen.getByText(/spot claimed/i)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Late Cancel" })).toBeTruthy();
    });
    expect(screen.queryByText("Spot offered")).toBeNull();
  });

  it("uses settledShareSek instead of adhocFee for total-mode events", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              rsvp: view({
                status: "offered",
                guests: [{ id: "g1", name: "Kim", status: "offered" }],
              }),
              freeSpots: 1,
              waitlistCount: 0,
              isPastCutoff: false,
              unitFeeSek: 14,
              guestUnitFeeSek: 14,
              seatFeeSek: 14,
            }),
            { status: 200 },
          ),
        ),
    });

    render(
      <ToastProvider>
        <Slot
          name="RsvpSlot"
          event={closedEvent({
            kind: "admin_oneoff",
            seriesId: null,
            adhocFee: 200,
            adhocFeeMode: "total",
            settledShareSek: 14,
          })}
          viewer={viewer}
        />
      </ToastProvider>,
    );

    const charges = await screen.findAllByText(/Claiming charges 14 kr/i);
    expect(charges).toHaveLength(2);
    expect(screen.queryByText(/200 kr/)).toBeNull();
  });

  it("S16.2: blocks capacity reduction below independentGuestCount in preview and maps 409 error", async () => {
    configureApiClient({
      fetch: (input) => {
        if (input.endsWith("/capacity/preview")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                preview: {
                  policy: "v2",
                  currentCapacity: 4,
                  finalCapacity: 1,
                  confirmedCount: 2,
                  bumpedSeats: [],
                  bumpedSeatCount: 0,
                  reversedSek: 0,
                  retainedSek: 0,
                  reviewNeededCount: 0,
                  withdrawnOfferCount: 0,
                  offersToIssueCount: 0,
                  freeSpotsAfter: 0,
                  requiresOverride: true,
                  canOverride: true,
                  blockedByIndependentGuests: true,
                  independentGuestCount: 2,
                  expected: {
                    currentCapacity: 4,
                    finalCapacity: 1,
                    bumpedSeatCount: 0,
                    bumpedSeatIds: [],
                    reversedSek: 0,
                    reviewNeededCount: 0,
                    withdrawnOfferCount: 0,
                  },
                },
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
      <CapacityPanel
        event={closedEvent({ capacity: 4, bookingPolicy: "v2" })}
        viewer={managerViewer}
      />,
    );
    fireEvent.change(screen.getByLabelText(/new capacity/i), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview Change" }));

    expect(
      await screen.findByText(
        /Remove independent guests from Attendees before reducing capacity below 2\./i,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Moved to waitlist:/i)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /override/i }).disabled).toBe(
      true,
    );
  });
});
