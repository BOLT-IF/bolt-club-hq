import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { Slot } from "../../routes/events/slots";
import { ToastProvider } from "../ui";
import { AttendeesPanel } from "./AttendeesPanel";
import { RSVP_UPDATED_EVENT, type RsvpView } from "./api";
import { ClaimSpotPanel } from "./claim";
import { PostCloseRsvpPanel } from "./postclose";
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

const view = (over: Partial<RsvpView> = {}): RsvpView => ({
  id: "rsv_1",
  status: "confirmed",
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

function stub(
  initial: {
    rsvp: RsvpView | null;
    freeSpots: number;
    waitlistCount: number;
    isPastCutoff?: boolean;
  },
  respond?: (call: Call) => { status?: number; body: unknown },
) {
  const calls: Call[] = [];
  let current = initial;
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
          new Response(JSON.stringify({ isPastCutoff: false, ...current }), { status: 200 }),
        );
      }
      const res = respond?.(call) ?? { body: { rsvp: current.rsvp } };
      if ((res.status ?? 200) < 400) {
        const nextRsvp = (res.body as { rsvp: RsvpView | null }).rsvp;
        current = { ...current, rsvp: nextRsvp };
      }
      return Promise.resolve(new Response(JSON.stringify(res.body), { status: res.status ?? 200 }));
    },
  });
  return calls;
}

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("PostCloseRsvpPanel (S4.4a)", () => {
  it("is registered in RsvpSlot and renders when event is closed", async () => {
    stub({ rsvp: null, freeSpots: 2, waitlistCount: 0 });
    render(
      <ToastProvider>
        <Slot name="RsvpSlot" event={closedEvent()} viewer={viewer} />
      </ToastProvider>,
    );
    expect(await screen.findByRole("button", { name: "Join late" })).toBeTruthy();
  });

  it("shows the host each saved guest's status after close", async () => {
    stub({
      rsvp: view({
        guests: [
          { id: "g1", name: "Kim", status: "confirmed" },
          { id: "g2", name: "Alex", status: "waitlisted" },
        ],
      }),
      freeSpots: 0,
      waitlistCount: 1,
    });
    render(<PostCloseRsvpPanel event={closedEvent()} viewer={viewer} />);
    const list = await screen.findByRole("list", { name: "Your guests" });
    expect(list.children[0]?.textContent).toContain("Kim Confirmed");
    expect(list.children[1]?.textContent).toContain("Alex Waitlisted");
  });

  it("refreshes the roster after a late guest edit and reloads the host only once", async () => {
    const calls = stub({ rsvp: view(), freeSpots: 0, waitlistCount: 0 }, () => ({
      body: { rsvp: view({ guests: [{ id: "g1", name: "Guest", status: "waitlisted" }] }) },
    }));
    const updates: string[] = [];
    const onUpdated = (e: Event) =>
      updates.push((e as CustomEvent<{ eventId: string }>).detail.eventId);
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdated);
    try {
      render(<PostCloseRsvpPanel event={closedEvent()} viewer={viewer} />);
      fireEvent.click(await screen.findByRole("button", { name: "Increase guests" }));
      fireEvent.click(screen.getByRole("button", { name: "Save guests" }));
      expect(await screen.findByText("Waitlisted")).toBeTruthy();
      expect(updates).toEqual(["evt_1"]);
      expect(calls.map((c) => c.method)).toEqual(["GET", "PUT", "GET"]);
    } finally {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
    }
  });

  it("renders nothing for an open scheduled event", () => {
    const calls = stub({ rsvp: null, freeSpots: 2, waitlistCount: 0 });
    const { container } = render(
      <PostCloseRsvpPanel
        event={closedEvent({ status: "scheduled", rsvpCloseAt: "2099-03-10T18:00:00.000Z" })}
        viewer={viewer}
      />,
    );
    expect(container.firstChild).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("submits late RSVP with Idempotency-Key and shows Join waitlist when full", async () => {
    const calls = stub({ rsvp: null, freeSpots: 0, waitlistCount: 1 }, () => ({
      body: { rsvp: view({ status: "waitlisted" }) },
    }));
    render(<PostCloseRsvpPanel event={closedEvent()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Join waitlist" }));

    await waitFor(() => {
      const put = calls.find((c) => c.method === "PUT");
      expect(put).toBeTruthy();
      expect(put?.path).toBe("/events/evt_1/rsvp/late");
      expect(put?.key).toBeTruthy();
    });
  });

  it("asks confirmation before late-cancelling a confirmed RSVP and sends POST late-cancel", async () => {
    const calls = stub(
      { rsvp: view({ status: "confirmed" }), freeSpots: 0, waitlistCount: 0 },
      () => ({
        body: { rsvp: view({ status: "late_cancelled" }) },
      }),
    );
    render(<PostCloseRsvpPanel event={closedEvent()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Late cancel" }));

    expect(
      await screen.findByText(/120 kr charge stands unless your spot is refilled/i),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm late cancel" }));

    await waitFor(() => {
      const post = calls.find((c) => c.method === "POST");
      expect(post?.path).toBe("/events/evt_1/rsvp/late-cancel");
      expect(post?.key).toBeTruthy();
    });
  });

  it("does not render duplicate RsvpPanel alongside PostCloseRsvpPanel for closed tiered or past-close scheduled events", async () => {
    const calls = stub({ rsvp: view({ status: "confirmed" }), freeSpots: 0, waitlistCount: 0 });
    const { container } = render(
      <ToastProvider>
        <Slot name="RsvpSlot" event={closedEvent({ allocationMode: "tiered" })} viewer={viewer} />
      </ToastProvider>,
    );
    expect(await screen.findByRole("button", { name: "Late cancel" })).toBeTruthy();
    expect(container.querySelectorAll(".bcq-rsvp")).toHaveLength(1);
    expect(calls.some((c) => c.path === "/events/evt_1/rsvp")).toBe(false);

    cleanup();
    const calls2 = stub({ rsvp: view({ status: "confirmed" }), freeSpots: 0, waitlistCount: 0 });
    const { container: c2 } = render(
      <ToastProvider>
        <Slot
          name="RsvpSlot"
          event={closedEvent({ status: "scheduled", rsvpCloseAt: "2020-03-10T18:00:00.000Z" })}
          viewer={viewer}
        />
      </ToastProvider>,
    );
    expect(await screen.findByRole("button", { name: "Late cancel" })).toBeTruthy();
    expect(c2.querySelectorAll(".bcq-rsvp")).toHaveLength(1);
    expect(calls2.some((c) => c.path === "/events/evt_1/rsvp")).toBe(false);
  });

  it("freezes new joins inside cutoff and names the series captains to contact", async () => {
    stub({
      rsvp: null,
      freeSpots: 2,
      waitlistCount: 0,
      isPastCutoff: true,
      contactNames: ["Astrid", "Björn"],
    } as Parameters<typeof stub>[0]);

    render(
      <ToastProvider>
        <PostCloseRsvpPanel event={closedEvent()} viewer={viewer} />
      </ToastProvider>,
    );

    expect(
      await screen.findByText(/Late RSVPs are closed — contact Astrid or Björn/i),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Join/i })).toBeNull();
  });

  it("uses settledShareSek instead of adhocFee in late-cancel confirmation for total-mode events", async () => {
    stub({ rsvp: view({ status: "confirmed" }), freeSpots: 0, waitlistCount: 0 });
    render(
      <PostCloseRsvpPanel
        event={closedEvent({
          kind: "admin_oneoff",
          seriesId: null,
          adhocFee: 200,
          adhocFeeMode: "total",
          settledShareSek: 14,
        })}
        viewer={viewer}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Late cancel" }));
    expect(
      await screen.findByText("Your 14 kr charge stands unless your spot is refilled."),
    ).toBeTruthy();
    expect(screen.queryByText(/200 kr/)).toBeNull();
  });

  it("numbers unnamed saved guests distinctly and labels the saved guest list", async () => {
    stub({
      rsvp: view({
        guests: [
          { id: "g1", name: "Guest", status: "confirmed" },
          { id: "g2", name: "Guest", status: "offered" },
        ],
      }),
      freeSpots: 1,
      waitlistCount: 1,
    });
    render(<PostCloseRsvpPanel event={closedEvent()} viewer={viewer} />);
    expect(await screen.findByText("Saved Guests")).toBeTruthy();
    const list = screen.getByRole("list", { name: "Your guests" });
    expect(list.children[0]?.textContent).toBe("Guest 1 Confirmed");
    expect(list.children[1]?.textContent).toBe("Guest 2 Spot Offered");
  });

  it("applies the saved write immediately when follow-up refresh fails, and Refresh retries only the read", async () => {
    let getCount = 0;
    let putCount = 0;
    let savedRsvp: RsvpView = view({ guests: [] });

    configureApiClient({
      fetch: (input, init) => {
        const method = init?.method ?? "GET";
        const path = input.replace("/api/v1", "");
        if (method === "PUT" && path === "/events/evt_1/rsvp/late") {
          putCount += 1;
          savedRsvp = view({
            guests: [{ id: "g1", name: "Robin", status: "waitlisted" }],
          });
          return Promise.resolve(
            new Response(JSON.stringify({ rsvp: savedRsvp }), { status: 200 }),
          );
        }
        if (method === "GET" && path === "/events/evt_1/rsvp/postclose") {
          getCount += 1;
          if (getCount === 2) {
            return Promise.resolve(
              new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                rsvp: savedRsvp,
                freeSpots: getCount === 1 ? 1 : 0,
                waitlistCount: getCount === 1 ? 0 : 1,
                isPastCutoff: false,
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
      },
    });

    render(<PostCloseRsvpPanel event={closedEvent()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Increase guests" }));
    fireEvent.change(screen.getByLabelText("Guest 1 name"), { target: { value: "Robin" } });
    fireEvent.click(screen.getByRole("button", { name: "Save guests" }));

    expect(
      await screen.findByText("Your change was saved, but we couldn't refresh live availability."),
    ).toBeTruthy();
    const list = screen.getByRole("list", { name: "Your guests" });
    expect(list.children[0]?.textContent).toContain("Guest 1 · Robin Waitlisted");
    expect(putCount).toBe(1);
    expect(getCount).toBe(2);

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Event is full (1 on waitlist)")).toBeTruthy();
    expect(
      screen.queryByText("Your change was saved, but we couldn't refresh live availability."),
    ).toBeNull();
    expect(putCount).toBe(1);
    expect(getCount).toBe(3);
  });

  it("syncs PostCloseRsvpPanel, ClaimSpotPanel, and AttendeesPanel across add, rename, remove, and claim", async () => {
    let currentRsvp: RsvpView = view({ status: "confirmed", guests: [] });

    configureApiClient({
      fetch: (input, init) => {
        const method = init?.method ?? "GET";
        const path = input.replace("/api/v1", "");
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as { guests?: string[]; guestId?: string })
            : undefined;

        if (method === "PUT" && path === "/events/evt_1/rsvp/late") {
          const names = body?.guests ?? [];
          currentRsvp = view({
            status: "confirmed",
            guests: names.map((raw, i) => ({
              id: `g${String(i + 1)}`,
              name: raw.trim() || "Guest",
              status: "offered",
            })),
          });
          return Promise.resolve(
            new Response(JSON.stringify({ rsvp: currentRsvp }), { status: 200 }),
          );
        }

        if (method === "POST" && path === "/events/evt_1/claim") {
          currentRsvp = view({
            status: currentRsvp.status,
            guests: currentRsvp.guests.map((g) =>
              g.id === body?.guestId ? { ...g, status: "confirmed" } : g,
            ),
          });
          return Promise.resolve(
            new Response(JSON.stringify({ rsvp: currentRsvp }), { status: 200 }),
          );
        }

        if (method === "GET" && path === "/events/evt_1/rsvp/postclose") {
          const confirmedGuests = currentRsvp.guests.filter((g) => g.status === "confirmed").length;
          const waitingGuests = currentRsvp.guests.length - confirmedGuests;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                rsvp: currentRsvp,
                freeSpots: Math.max(0, 1 - confirmedGuests),
                waitlistCount: waitingGuests,
                isPastCutoff: false,
              }),
              { status: 200 },
            ),
          );
        }

        if (method === "GET" && path === "/events/evt_1/attendees") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                eventId: "evt_1",
                capacity: 2,
                attendees: [
                  {
                    memberId: "m1",
                    displayName: "Mira",
                    status: "confirmed",
                    guestCount: currentRsvp.guests.length,
                    guests: currentRsvp.guests.map((g) => ({
                      status: g.status,
                      requestedAt: "2026-12-18T14:05:00.000Z",
                    })),
                    requestedAt: "2026-12-18T14:00:00.000Z",
                  },
                ],
                declined: [],
              }),
              { status: 200 },
            ),
          );
        }

        return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
      },
    });

    const evt = closedEvent({ capacity: 2 });
    render(
      <>
        <PostCloseRsvpPanel event={evt} viewer={viewer} />
        <ClaimSpotPanel event={evt} viewer={viewer} />
        <AttendeesPanel event={evt} viewer={viewer} />
      </>,
    );

    // 1. Add offered guest -> Claim button appears immediately without page reload.
    fireEvent.click(await screen.findByRole("button", { name: "Increase guests" }));
    fireEvent.change(screen.getByLabelText("Guest 1 name"), { target: { value: "Robin" } });
    fireEvent.click(screen.getByRole("button", { name: "Save guests" }));

    expect(await screen.findByRole("button", { name: "Claim spot for Robin" })).toBeTruthy();
    expect(await screen.findByRole("tab", { name: "Waitlist (1)" })).toBeTruthy();

    // 2. Rename guest -> Claim button updates immediately.
    fireEvent.change(screen.getByLabelText("Guest 1 name"), { target: { value: "Sam" } });
    fireEvent.click(screen.getByRole("button", { name: "Save guests" }));

    expect(await screen.findByRole("button", { name: "Claim spot for Sam" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim spot for Robin" })).toBeNull();

    // 3. Remove guest -> Claim button disappears immediately.
    fireEvent.click(screen.getByRole("button", { name: "Decrease guests" }));
    fireEvent.click(screen.getByRole("button", { name: "Save guests" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Claim spot/i })).toBeNull();
      expect(screen.queryByRole("tab", { name: /Waitlist/i })).toBeNull();
    });

    // 4. Re-add offered guest and claim -> moves from Waitlist to Confirmed across all 3 panels.
    fireEvent.click(screen.getByRole("button", { name: "Increase guests" }));
    fireEvent.change(screen.getByLabelText("Guest 1 name"), { target: { value: "Taylor" } });
    fireEvent.click(screen.getByRole("button", { name: "Save guests" }));

    const claimBtn = await screen.findByRole("button", { name: "Claim spot for Taylor" });
    expect(await screen.findByRole("tab", { name: "Waitlist (1)" })).toBeTruthy();

    fireEvent.click(claimBtn);

    await waitFor(() => {
      expect(screen.getByText("Spot claimed for Taylor.")).toBeTruthy();
      expect(screen.getByText("2 / 2")).toBeTruthy();
      expect(screen.queryByRole("tab", { name: /Waitlist/i })).toBeNull();
    });
    const savedList = screen.getByRole("list", { name: "Your guests" });
    expect(within(savedList).getByText("Guest 1 · Taylor")).toBeTruthy();
    expect(within(savedList).getByText("Confirmed")).toBeTruthy();
    const confirmedList = screen.getByRole("list", { name: "Confirmed attendees" });
    expect(within(confirmedList).getByText("Guest 1 of Mira")).toBeTruthy();
  });

  it("shows non-offered active guests inside ClaimSpotPanel when the member's own spot is offered", async () => {
    stub({
      rsvp: view({
        status: "offered",
        guests: [{ id: "g1", name: "Alex", status: "waitlisted" }],
      }),
      freeSpots: 1,
      waitlistCount: 2,
    });

    render(
      <>
        <PostCloseRsvpPanel event={closedEvent()} viewer={viewer} />
        <ClaimSpotPanel event={closedEvent()} viewer={viewer} />
      </>,
    );

    expect(await screen.findByRole("button", { name: "Claim spot" })).toBeTruthy();
    const list = screen.getByRole("list", { name: "Your guests" });
    expect(list.children[0]?.textContent).toBe("Guest 1 · Alex Waitlisted");
  });

  it("disambiguates unnamed and duplicate offered guests in ClaimSpotPanel", async () => {
    stub(
      {
        rsvp: view({
          status: "confirmed",
          guests: [
            { id: "g1", name: "Guest", status: "confirmed" },
            { id: "g2", name: "Guest", status: "offered" },
          ],
        }),
        freeSpots: 1,
        waitlistCount: 1,
      },
      () => ({
        body: {
          rsvp: view({
            status: "confirmed",
            guests: [
              { id: "g1", name: "Guest", status: "confirmed" },
              { id: "g2", name: "Guest", status: "confirmed" },
            ],
          }),
        },
      }),
    );

    const { unmount } = render(<ClaimSpotPanel event={closedEvent()} viewer={viewer} />);
    const unnamedBtn = await screen.findByRole("button", { name: "Claim spot for Guest 2" });
    expect(screen.getByText(/for your guest Guest 2 —/)).toBeTruthy();
    fireEvent.click(unnamedBtn);
    expect(await screen.findByText("Spot claimed for Guest 2.")).toBeTruthy();
    unmount();

    stub(
      {
        rsvp: view({
          status: "confirmed",
          guests: [
            { id: "g1", name: "Alex", status: "confirmed" },
            { id: "g2", name: "Alex", status: "offered" },
          ],
        }),
        freeSpots: 1,
        waitlistCount: 1,
      },
      () => ({
        body: {
          rsvp: view({
            status: "confirmed",
            guests: [
              { id: "g1", name: "Alex", status: "confirmed" },
              { id: "g2", name: "Alex", status: "confirmed" },
            ],
          }),
        },
      }),
    );

    render(<ClaimSpotPanel event={closedEvent()} viewer={viewer} />);
    const dupBtn = await screen.findByRole("button", { name: "Claim spot for Guest 2 · Alex" });
    expect(screen.getByText(/for your guest Guest 2 · Alex —/)).toBeTruthy();
    fireEvent.click(dupBtn);
    expect(await screen.findByText("Spot claimed for Guest 2 · Alex.")).toBeTruthy();
  });
});
