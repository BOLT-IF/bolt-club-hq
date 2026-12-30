import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import axe from "axe-core";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { Slot } from "../../routes/events/slots";
import type { RsvpView } from "./api";
import { ToastProvider } from "../ui";
import { RsvpPanel } from "./RsvpPanel";
import "./register";

const render = (ui: ReactNode) => rtlRender(<ToastProvider>{ui}</ToastProvider>);

const event = (over: Partial<EventDetail> = {}): EventDetail => ({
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
  rsvpCloseAt: "2099-03-10T18:00:00.000Z",
  allocationMode: "tiered",
  status: "scheduled",
  readOnly: false,
  ...over,
});
const viewer: EventViewer = { canManage: false, canSeeAttendees: true };

const view = (over: Partial<RsvpView> = {}): RsvpView => ({
  id: "rsv_1",
  status: "requested",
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
  initial: RsvpView | null,
  respond?: (call: Call) => { status?: number; body: unknown },
) {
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
      const res =
        call.method === "GET"
          ? { body: { rsvp: initial } }
          : (respond?.(call) ?? { body: { rsvp: initial } });
      return Promise.resolve(new Response(JSON.stringify(res.body), { status: res.status ?? 200 }));
    },
  });
  return calls;
}

afterEach(() => {
  cleanup();
  configureApiClient({});
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("RsvpPanel (S4.2)", () => {
  it("is registered in RsvpSlot", async () => {
    stub(null);
    render(<Slot name="RsvpSlot" event={event()} viewer={viewer} />);
    expect(await screen.findByRole("button", { name: "Going" })).toBeTruthy();
  });

  it("RSVPs with guests through the stepper and an Idempotency-Key, then shows Requested", async () => {
    const calls = stub(null, (call) => ({
      body: {
        rsvp: view({
          guests: (call.body as { guests: string[] }).guests.map((name, i) => ({
            id: `g${String(i)}`,
            name,
            status: "requested",
          })),
        }),
      },
    }));
    const onInstallState = vi.fn();
    window.addEventListener("bcq-install-state", onInstallState);
    try {
      render(<RsvpPanel event={event()} viewer={viewer} />);
      fireEvent.click(await screen.findByRole("button", { name: "Increase guests" }));
      fireEvent.change(screen.getByLabelText("Guest 1 name"), { target: { value: "Kim" } });
      fireEvent.click(screen.getByRole("button", { name: "Going" }));

      // The member and the guest each show a Requested chip.
      expect(await screen.findAllByText("Requested")).toHaveLength(2);
      const put = calls.find((c) => c.method === "PUT")!;
      expect(put.path).toBe("/events/evt_1/rsvp");
      expect(put.body).toEqual({ guests: ["Kim"] });
      expect(put.key).toBeTruthy();
      expect(onInstallState).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/when RSVPs close/i)).toBeTruthy();
    } finally {
      window.removeEventListener("bcq-install-state", onInstallState);
    }
  });

  it("the stepper stops at the event's guest limit and is hidden when guests are not allowed", async () => {
    stub(null);
    const { unmount } = render(
      <RsvpPanel event={event({ maxGuestsPerMember: 1 })} viewer={viewer} />,
    );
    const plus = await screen.findByRole("button", { name: "Increase guests" });
    fireEvent.click(plus);
    expect((plus as HTMLButtonElement).disabled).toBe(true);
    unmount();

    stub(null);
    render(<RsvpPanel event={event({ maxGuestsPerMember: 0 })} viewer={viewer} />);
    await screen.findByRole("button", { name: "Going" });
    expect(screen.queryByRole("group", { name: "guests" })).toBeNull();
  });

  it("shows Confirmed for an existing confirmed RSVP and cancels it", async () => {
    const calls = stub(view({ status: "confirmed", tier: 1 }), () => ({
      body: { rsvp: view({ status: "cancelled" }) },
    }));
    render(<RsvpPanel event={event()} viewer={viewer} />);
    expect(await screen.findByText("Confirmed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel RSVP" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Cancel" }));
    expect(await screen.findByRole("button", { name: "Going" })).toBeTruthy();
    const del = calls.find((c) => c.method === "DELETE")!;
    expect(del.key).toBeTruthy();
  });

  it("counts only confirmed guests in the host's confirmation", async () => {
    stub(
      view({
        status: "confirmed",
        guests: [
          { id: "g1", name: "Kim", status: "confirmed" },
          { id: "g2", name: "Alex", status: "waitlisted" },
        ],
      }),
    );
    render(<RsvpPanel event={event({ allocationMode: "instant" })} viewer={viewer} />);
    expect(await screen.findByText("You're in (1 guest).")).toBeTruthy();
    expect(screen.getByText("Waitlisted")).toBeTruthy();
  });

  it("falls back to member-only confirmation hint when all guests are waiting", async () => {
    stub(
      view({
        status: "confirmed",
        guests: [{ id: "g1", name: "Alex", status: "waitlisted" }],
      }),
    );
    render(<RsvpPanel event={event({ allocationMode: "instant" })} viewer={viewer} />);
    expect(await screen.findByText("You're in.")).toBeTruthy();
    expect(screen.queryByText(/You're in \(/)).toBeNull();
    expect(screen.getByText("Waitlisted")).toBeTruthy();
  });

  it("shows the waitlist in instant mode, with guest statuses", async () => {
    stub(
      view({
        status: "waitlisted",
        guests: [{ id: "g1", name: "Kim", status: "waitlisted" }],
      }),
    );
    render(<RsvpPanel event={event({ allocationMode: "instant" })} viewer={viewer} />);
    expect(await screen.findAllByText("Waitlisted")).toHaveLength(2);
    const list = screen.getByRole("list", { name: "Your guests" });
    expect(within(list).getByText(/Kim/)).toBeTruthy();
  });

  it("after close (readOnly) it shows the status but no RSVP controls", async () => {
    stub(view({ status: "confirmed" }));
    render(<RsvpPanel event={event({ status: "closed", readOnly: true })} viewer={viewer} />);
    expect(await screen.findByText("Confirmed")).toBeTruthy();
    expect(screen.getByText(/RSVPs are closed/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel RSVP" })).toBeNull();
  });

  it("explains a server refusal in plain words", async () => {
    stub(null, () => ({ status: 409, body: { error: "rsvp_closed" } }));
    render(<RsvpPanel event={event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Going" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/closed/i);
    });
  });

  it("renders nothing for members who may not RSVP (403)", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "forbidden" }), { status: 403 })),
    });
    const { container } = render(<RsvpPanel event={event()} viewer={viewer} />);
    await waitFor(() => {
      expect(container.textContent).toBe("");
    });
  });

  it("marks Not Going via POST /rsvp/decline with an Idempotency-Key and stops reminders", async () => {
    const calls = stub(null, () => ({
      body: { rsvp: view({ status: "declined", guests: [] }) },
    }));
    render(<RsvpPanel event={event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Not Going" }));

    expect(await screen.findByText("Not Going")).toBeTruthy();
    expect(screen.getByText(/won't get reminders for this event/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Not Going" })).toBeNull();
    expect(screen.getByRole("button", { name: "Going" })).toBeTruthy();
    const post = calls.find((c) => c.method === "POST" && c.path === "/events/evt_1/rsvp/decline");
    expect(post?.key).toBeTruthy();
  });

  it("applies ?quickRsvp=decline from a push action URL and cleans the query string", async () => {
    window.history.replaceState(null, "", "/events/k3f9xq2m?quickRsvp=decline");
    const calls = stub(null, () => ({
      body: { rsvp: view({ status: "declined", guests: [] }) },
    }));
    render(<RsvpPanel event={event({ adhocFee: 0 })} viewer={viewer} />);

    expect(await screen.findByText("Not Going")).toBeTruthy();
    expect(window.location.search).toBe("");
    expect(calls.some((c) => c.method === "POST" && c.path === "/events/evt_1/rsvp/decline")).toBe(
      true,
    );
  });

  it("hides Update RSVP when maxGuestsPerMember is 0 and opens Update RSVP Bottom Sheet when guests are allowed", async () => {
    stub(view({ status: "confirmed", guests: [] }));
    render(
      <ToastProvider>
        <RsvpPanel event={event({ maxGuestsPerMember: 0 })} viewer={viewer} />
      </ToastProvider>,
    );
    expect(await screen.findByRole("button", { name: "Cancel RSVP" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update RSVP" })).toBeNull();

    cleanup();
    const calls = stub(
      view({
        status: "confirmed",
        guests: [{ id: "g1", name: "Kim", status: "confirmed" }],
      }),
      () => ({
        body: {
          rsvp: view({
            status: "confirmed",
            guests: [
              { id: "g1", name: "Kim", status: "confirmed" },
              { id: "g2", name: "Alex", status: "confirmed" },
            ],
          }),
        },
      }),
    );
    render(
      <ToastProvider>
        <RsvpPanel event={event({ maxGuestsPerMember: 2, adhocFee: 100 })} viewer={viewer} />
      </ToastProvider>,
    );
    expect(await screen.findByText("You're in (1 guest).")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Update RSVP" }));
    const sheet = await screen.findByRole("dialog", { name: "Update RSVP" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Increase guests" }));
    fireEvent.change(within(sheet).getByLabelText("Guest 2 name"), { target: { value: "Alex" } });
    expect(within(sheet).getByText("Guest fee: 2 × 100 kr = 200 kr")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Save Changes" }));

    expect(await screen.findByText("RSVP updated")).toBeTruthy();
    expect(screen.getByText("You're in (2 guests).")).toBeTruthy();
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.body).toEqual({ guests: ["Kim", "Alex"] });
  });

  it("shows share-at-close hint for club total events without price or guest multiplication, and is axe-clean", async () => {
    stub(view({ status: "confirmed", guests: [{ id: "g1", name: "Kim", status: "confirmed" }] }));
    const { container } = render(
      <RsvpPanel
        event={event({
          kind: "admin_oneoff",
          seriesId: null,
          adhocFee: 200,
          adhocFeeMode: "total",
        })}
        viewer={viewer}
      />,
    );
    expect(await screen.findByText(/Your share is set when RSVPs close\./)).toBeTruthy();
    expect(screen.getByText(/Closes /)).toBeTruthy();
    expect(screen.queryByText(/200 kr/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Update RSVP" }));
    const sheet = await screen.findByRole("dialog", { name: "Update RSVP" });
    expect(within(sheet).queryByText(/Guest fee:/i)).toBeNull();
    expect(within(sheet).getByText("Your share is set when RSVPs close.")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));

    const result = await axe.run(container);
    expect(result.violations).toEqual([]);
  });

  it("keeps member framing without club billing hint for member total events", async () => {
    stub(view({ status: "confirmed", guests: [] }));
    render(
      <RsvpPanel
        event={event({
          kind: "member_oneoff",
          seriesId: null,
          adhocFee: 200,
          adhocFeeMode: "total",
        })}
        viewer={viewer}
      />,
    );
    await screen.findByRole("button", { name: "Update RSVP" });
    expect(screen.queryByText("Your share is set when RSVPs close.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Update RSVP" }));
    const sheet = await screen.findByRole("dialog", { name: "Update RSVP" });
    expect(within(sheet).queryByText(/Guest fee:/i)).toBeNull();
    expect(within(sheet).getByText("Settled outside the app.")).toBeTruthy();
  });
});

describe("RsvpPanel — S14.4 authoritative v2 booking card", () => {
  const v2Event = (over: Partial<EventDetail> = {}): EventDetail =>
    event({
      adhocFee: 85,
      bookingPolicy: "v2",
      status: "closed",
      rsvpCloseAt: "2020-03-10T18:00:00.000Z",
      startsAt: "2099-03-11T18:00:00.000Z",
      endsAt: "2099-03-11T19:30:00.000Z",
      ...over,
    });

  const postClosePayload = (over: Record<string, unknown> = {}) => ({
    rsvp: null,
    freeSpots: 1,
    waitlistCount: 0,
    eligibleQueueCount: 0,
    unitFeeSek: 85,
    guestUnitFeeSek: 85,
    seatFeeSek: 85,
    coveredByPass: false,
    hasRetainedCharge: false,
    inFreeCancelWindow: false,
    freeCancelUntil: null,
    offerExpired: false,
    offerId: null,
    bookingPolicy: "v2",
    isPastCutoff: true,
    canDirectJoin: true,
    contactNames: ["Astrid"],
    serverNow: "2027-03-11T16:00:00.000Z",
    ...over,
  });

  it("shows exact paid cancellation copy on v2 without refill text", async () => {
    const calls: Call[] = [];
    configureApiClient({
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          method: init?.method ?? "GET",
          path: input.replace("/api/v1", ""),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          key: headers.get("Idempotency-Key"),
        });
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({ status: "confirmed", tier: 2 }),
                  freeSpots: 0,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ rsvp: view({ status: "late_cancelled", tier: 2 }) }), {
            status: 200,
          }),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Late Cancel" }));
    expect(
      await screen.findByText(
        "Your 85 kr charge stays even if someone takes your spot. Cancelling gives another player a chance to join.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Cancel" }));

    await waitFor(() => {
      const post = calls.find(
        (c) => c.method === "POST" && c.path === "/events/evt_1/rsvp/late-cancel",
      );
      expect(post?.body).toEqual({ action: "late_cancel", expectedStatus: "confirmed" });
      expect(post?.key).toBeTruthy();
    });
  });

  it("shows pass-covered cancellation copy with no refund text", async () => {
    configureApiClient({
      fetch: (_input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({ status: "confirmed", tier: 1 }),
                  coveredByPass: true,
                  unitFeeSek: 0,
                  freeSpots: 0,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ rsvp: view({ status: "late_cancelled", tier: 1 }) }), {
            status: 200,
          }),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Late Cancel" }));
    expect(
      await screen.findByText(
        "This will be marked Late Cancelled. Cancelling gives another player a chance to join.",
      ),
    ).toBeTruthy();
  });

  it("shows exact combined copy when a covered member cancels with confirmed guest Ravi and waiting guest Lina", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              postClosePayload({
                rsvp: view({
                  status: "confirmed",
                  tier: 1,
                  guests: [
                    { id: "g_ravi", name: "Ravi", status: "confirmed" },
                    { id: "g_lina", name: "Lina", status: "waitlisted" },
                  ],
                }),
                coveredByPass: true,
                unitFeeSek: 0,
                guestUnitFeeSek: 85,
                seatFeeSek: 85,
                freeSpots: 0,
                canDirectJoin: false,
              }),
            ),
            { status: 200 },
          ),
        ),
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Late Cancel" }));
    expect(
      await screen.findByText(
        "You and Ravi will be marked Late Cancelled. Ravi’s 85 kr charge stays. Lina will leave the waitlist.",
      ),
    ).toBeTruthy();
  });

  it("replaces normal fee warning during qualifying 24h free-cancellation window", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              postClosePayload({
                rsvp: view({ status: "confirmed", tier: 2 }),
                inFreeCancelWindow: true,
                freeCancelReversal: { bookingSek: 85, guestSek: {} },
                freeCancelUntil: "2027-03-12T15:00:00.000Z",
                freeSpots: 0,
                canDirectJoin: false,
              }),
            ),
            { status: 200 },
          ),
        ),
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Free" }));
    expect(await screen.findByText(/Free cancellation is open/i)).toBeTruthy();
    expect(screen.getByText(/85 kr will be reversed on your balance/)).toBeTruthy();
    expect(screen.queryByText(/charge stays/i)).toBeNull();
  });

  it("handles lost claim with exact copy while preserving Leave Waitlist and aria-live announcement", async () => {
    let status: RsvpView["status"] = "offered";
    configureApiClient({
      fetch: (_input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({ status }),
                  offerId: status === "offered" ? "off_1" : null,
                  freeSpots: status === "offered" ? 1 : 0,
                  waitlistCount: 1,
                  eligibleQueueCount: 1,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        status = "waitlisted";
        return Promise.resolve(
          new Response(JSON.stringify({ error: "stale_action", reason: "offer_invalid" }), {
            status: 409,
          }),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Claim Spot" }));
    expect(
      await screen.findByText("Spot taken. You’re still waiting. No new charge."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Leave Waitlist" })).toBeTruthy();
  });

  it("shows returning member copy when retained charge applies with no new charge", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              postClosePayload({
                rsvp: {
                  ...view({ status: "confirmed", tier: 2 }),
                  firstLateCancelledAt: "2027-03-11T10:00:00.000Z",
                },
                unitFeeSek: 0,
                seatFeeSek: 85,
                hasRetainedCharge: true,
                freeSpots: 0,
                canDirectJoin: false,
              }),
            ),
            { status: 200 },
          ),
        ),
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    expect(
      await screen.findByText("Your original 85 kr charge still applies. No new charge."),
    ).toBeTruthy();
  });

  it("recovers an uncertain 17:59 response with the same Idempotency-Key after 18:00 without inviting duplicate purchase", async () => {
    const keys: string[] = [];
    let attempt = 0;
    let status: RsvpView["status"] = "offered";
    configureApiClient({
      fetch: (_input, init) => {
        const headers = new Headers(init?.headers);
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({ status }),
                  offerId: status === "offered" ? "off_1759" : null,
                  unitFeeSek: 85,
                  freeSpots: status === "offered" ? 1 : 0,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        attempt += 1;
        keys.push(headers.get("Idempotency-Key") ?? "");
        if (attempt === 1) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        status = "confirmed";
        return Promise.resolve(
          new Response(
            JSON.stringify({ rsvp: view({ status: "confirmed", tier: 2 }), chargedSek: 85 }),
            {
              status: 200,
            },
          ),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Claim Spot" }));
    expect(await screen.findByText("Checking your booking…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claim Spot" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Check Status" }));
    expect(await screen.findByText("Confirmed")).toBeTruthy();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it("does not auto-mutate on ?quickRsvp=going for paid club events", async () => {
    window.history.replaceState(null, "", "/events/k3f9xq2m?quickRsvp=going");
    const calls: Call[] = [];
    configureApiClient({
      fetch: (input, init) => {
        calls.push({
          method: init?.method ?? "GET",
          path: input.replace("/api/v1", ""),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          key: null,
        });
        return Promise.resolve(
          new Response(JSON.stringify({ rsvp: null, coveredByPass: false }), { status: 200 }),
        );
      },
    });

    render(<RsvpPanel event={event({ adhocFee: 85, bookingPolicy: "v2" })} viewer={viewer} />);
    expect(await screen.findByRole("button", { name: "Join" })).toBeTruthy();
    expect(window.location.search).toBe("");
    expect(calls.some((c) => c.method === "PUT" || c.method === "POST")).toBe(false);
  });

  it("shows expired offer notice with zero actionable buttons once event starts", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              postClosePayload({
                rsvp: view({ status: "waitlisted" }),
                offerExpired: true,
                freeSpots: 0,
                canDirectJoin: false,
              }),
            ),
            { status: 200 },
          ),
        ),
    });

    render(
      <RsvpPanel
        event={v2Event({ startsAt: "2020-03-11T18:00:00.000Z", readOnly: true })}
        viewer={viewer}
      />,
    );
    expect(await screen.findByText(/offer expired when the event started/i)).toBeTruthy();
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Claim/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Join/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Cancel/i })).toBeNull();
  });

  it("supports individual guest claim with fee copy and individual guest cancellation/leave", async () => {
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
              JSON.stringify(
                postClosePayload({
                  rsvp: {
                    ...view({
                      status: "confirmed",
                      tier: 1,
                      guests: [
                        {
                          id: "g_off",
                          name: "Ravi",
                          status: "offered",
                          offerId: "off_g1",
                        },
                      ],
                    }),
                  },
                  coveredByPass: true,
                  unitFeeSek: 0,
                  guestUnitFeeSek: 85,
                  freeSpots: 1,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rsvp: view({
                status: "confirmed",
                tier: 1,
                guests: [{ id: "g_off", name: "Ravi", status: "confirmed" }],
              }),
            }),
            { status: 200 },
          ),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    const claimGuestBtn = await screen.findByRole("button", { name: "Claim spot for Ravi" });
    expect(screen.getByText("Claiming charges 85 kr to your balance.")).toBeTruthy();
    expect(screen.getByText("First to claim gets the spot.")).toBeTruthy();
    fireEvent.click(claimGuestBtn);
    await waitFor(() => {
      const claimCall = calls.find((c) => c.method === "POST" && c.path === "/events/evt_1/claim");
      expect(claimCall?.body).toEqual({
        guestId: "g_off",
        offerId: "off_g1",
        expectedFeeSek: 85,
      });
    });
  });

  it("routes v2 Update Guests through authoritative mutation handling (guest_edit, min stepper, stale_action refresh, and settled total share)", async () => {
    const calls: Call[] = [];
    let status: RsvpView["status"] = "confirmed";
    let failWithStale = true;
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
              JSON.stringify(
                postClosePayload({
                  rsvp: view({
                    status,
                    guests: [{ id: "g1", name: "Kim", status: "confirmed" }],
                  }),
                  seatFeeSek: 100,
                  unitFeeSek: 100,
                  guestUnitFeeSek: 100,
                  freeSpots: 1,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        if (failWithStale) {
          failWithStale = false;
          status = "late_cancelled";
          return Promise.resolve(
            new Response(JSON.stringify({ error: "stale_action", reason: "booking_cancelled" }), {
              status: 409,
            }),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rsvp: view({
                status: "confirmed",
                guests: [{ id: "g1", name: "Kim", status: "confirmed" }],
              }),
            }),
            { status: 200 },
          ),
        );
      },
    });

    render(
      <RsvpPanel
        event={v2Event({ kind: "admin_oneoff", adhocFee: 200, adhocFeeMode: "total" })}
        viewer={viewer}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Update Guests" }));
    const sheet = await screen.findByRole("dialog", { name: "Update Guests" });
    expect(
      within(sheet).getByRole<HTMLButtonElement>("button", { name: "Decrease guests" }).disabled,
    ).toBe(true);
    expect(within(sheet).getByText("Guest share: 1 × 100 kr = 100 kr")).toBeTruthy();

    fireEvent.click(within(sheet).getByRole("button", { name: "Save Changes" }));
    expect(
      await screen.findByText("Your booking changed. Review the updated status."),
    ).toBeTruthy();
    expect(screen.getByText("Late Cancelled")).toBeTruthy();
    const put = calls.find((c) => c.method === "PUT" && c.path === "/events/evt_1/rsvp/late");
    expect(put?.body).toMatchObject({ action: "guest_edit", guests: ["Kim"] });
  });

  it("locks booking actions when Update Guests returns an uncertain network error and replays same key on Check Status", async () => {
    const keys: string[] = [];
    let attempt = 0;
    configureApiClient({
      fetch: (_input, init) => {
        const headers = new Headers(init?.headers);
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({
                    status: "confirmed",
                    guests: [{ id: "g1", name: "Kim", status: "confirmed" }],
                  }),
                }),
              ),
              { status: 200 },
            ),
          );
        }
        attempt += 1;
        keys.push(headers.get("Idempotency-Key") ?? "");
        if (attempt === 1) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rsvp: view({
                status: "confirmed",
                guests: [
                  { id: "g1", name: "Kim", status: "confirmed" },
                  { id: "g2", name: "Sam", status: "confirmed" },
                ],
              }),
            }),
            { status: 200 },
          ),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Update Guests" }));
    const sheet = await screen.findByRole("dialog", { name: "Update Guests" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Increase guests" }));
    fireEvent.change(within(sheet).getByLabelText("Guest 2 name"), { target: { value: "Sam" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save Changes" }));

    expect(await screen.findByText("Checking your booking…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Late Cancel" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check Status" }));
    expect(await screen.findByText("RSVP updated")).toBeTruthy();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it("handles price_changed on claim and already-confirmed stale_action on Leave Waitlist", async () => {
    let status: RsvpView["status"] = "offered";
    let unitFeeSek = 85;
    configureApiClient({
      fetch: (input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({ status }),
                  unitFeeSek,
                  freeSpots: status === "offered" ? 1 : 0,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        if (input.endsWith("/claim")) {
          unitFeeSek = 110;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: "stale_action",
                reason: "price_changed",
                actualFeeSek: 110,
              }),
              { status: 409 },
            ),
          );
        }
        status = "confirmed";
        return Promise.resolve(
          new Response(JSON.stringify({ error: "stale_action", reason: "status_changed" }), {
            status: 409,
          }),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Claim Spot" }));
    expect(
      await screen.findByText("The fee changed to 110 kr. Review and try again."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Leave Waitlist" }));
    expect(
      await screen.findByText("Your booking changed. Review the updated status."),
    ).toBeTruthy();
    expect(await screen.findByText("Confirmed")).toBeTruthy();
  });

  it("blocks join/waitlist/claim actions when a split-total event is not settled yet", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              postClosePayload({
                rsvp: null,
                seatFeeSek: null,
                unitFeeSek: null,
                guestUnitFeeSek: null,
              }),
            ),
            { status: 200 },
          ),
        ),
    });

    render(
      <RsvpPanel
        event={v2Event({ kind: "admin_oneoff", adhocFee: 400, adhocFeeMode: "total" })}
        viewer={viewer}
      />,
    );
    expect(await screen.findByText("The split price is not settled yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Join/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Claim/i })).toBeNull();
  });

  it("sends expectedFreeCancel and warns when the 24h free-cancellation window expires before confirmation", async () => {
    const calls: Call[] = [];
    let inFree = true;
    configureApiClient({
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          method: init?.method ?? "GET",
          path: input.replace("/api/v1", ""),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          key: headers.get("Idempotency-Key"),
        });
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({ status: "confirmed", tier: 2 }),
                  inFreeCancelWindow: inFree,
                  freeCancelUntil: inFree ? "2099-03-12T15:00:00.000Z" : null,
                  freeSpots: 0,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        inFree = false;
        return Promise.resolve(
          new Response(JSON.stringify({ error: "stale_action", reason: "status_changed" }), {
            status: 409,
          }),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Free" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Cancel" }));

    expect(
      await screen.findByText(
        "The free cancellation window ended. Review the updated terms before cancelling.",
      ),
    ).toBeTruthy();
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toMatchObject({ expectedFreeCancel: true });
    expect(screen.getByRole("button", { name: "Late Cancel" })).toBeTruthy();
  });

  it("does not duplicate retained-charge copy outside the offer callout for a returning offered member", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              postClosePayload({
                rsvp: {
                  ...view({ status: "offered", tier: 2 }),
                  firstLateCancelledAt: "2027-03-11T10:00:00.000Z",
                },
                unitFeeSek: 0,
                seatFeeSek: 85,
                hasRetainedCharge: true,
                freeSpots: 1,
                canDirectJoin: false,
              }),
            ),
            { status: 200 },
          ),
        ),
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    expect(
      await screen.findAllByText("Your original 85 kr charge still applies. No new charge."),
    ).toHaveLength(1);
  });

  it("refreshes authoritative state when returning to foreground (visibilitychange)", async () => {
    let getCount = 0;
    configureApiClient({
      fetch: () => {
        getCount += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify(
              postClosePayload({
                rsvp: view({ status: getCount === 1 ? "waitlisted" : "offered" }),
                offerId: getCount === 1 ? null : "off_fg",
                freeSpots: getCount === 1 ? 0 : 1,
                canDirectJoin: false,
              }),
            ),
            { status: 200 },
          ),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    await screen.findByText(/you’re on the waitlist/i);
    expect(screen.queryByRole("button", { name: "Claim Spot" })).toBeNull();

    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await screen.findByRole("button", { name: "Claim Spot" })).toBeTruthy();
  });

  it("shows queue-ahead copy when freeSpots > 0 and eligibleQueueCount > 0, and retained-charge hint for late_cancelled without duplicate banner", async () => {
    configureApiClient({
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              postClosePayload({
                rsvp: {
                  ...view({ status: "late_cancelled", tier: 2 }),
                  firstLateCancelledAt: "2027-03-11T10:00:00.000Z",
                },
                hasRetainedCharge: true,
                seatFeeSek: 85,
                unitFeeSek: 0,
                freeSpots: 1,
                waitlistCount: 2,
                eligibleQueueCount: 2,
                canDirectJoin: false,
              }),
            ),
            { status: 200 },
          ),
        ),
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    expect(
      await screen.findByText(
        "Others are waiting ahead of you. You won’t be charged automatically — if a spot opens, you’ll need to claim it before start. Your original 85 kr charge still applies — rejoining won’t add a new charge.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Event is full/i)).toBeNull();
    expect(
      screen.queryByText("Your original 85 kr charge still applies. No new charge."),
    ).toBeNull();
  });

  it("hides the card when a post-action refresh returns 403", async () => {
    let getCount = 0;
    configureApiClient({
      fetch: (_input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          getCount += 1;
          if (getCount > 1) {
            return Promise.resolve(
              new Response(JSON.stringify({ error: "not_eligible" }), { status: 403 }),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({ status: "waitlisted" }),
                  freeSpots: 0,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ rsvp: view({ status: "cancelled" }) }), { status: 200 }),
        );
      },
    });

    const { container } = render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Leave Waitlist" }));
    await waitFor(() => {
      expect(container.querySelector(".bcq-rsvp")).toBeNull();
    });
  });

  it("snapshots expectedFreeCancel when opening the cancel dialog so crossing the deadline still fails safe", async () => {
    const calls: Call[] = [];
    let currentFree = true;
    configureApiClient({
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          method: init?.method ?? "GET",
          path: input.replace("/api/v1", ""),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          key: headers.get("Idempotency-Key"),
        });
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({ status: "confirmed", tier: 2 }),
                  inFreeCancelWindow: currentFree,
                  freeCancelUntil: currentFree ? new Date(Date.now() + 800).toISOString() : null,
                  serverNow: new Date().toISOString(),
                  freeSpots: 0,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: "stale_action", reason: "status_changed" }), {
            status: 409,
          }),
        );
      },
    });

    render(<RsvpPanel event={v2Event()} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Free" }));
    // Advance past the 800ms freeCancelUntil timer while the dialog is open.
    currentFree = false;
    await new Promise((r) => setTimeout(r, 950));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Cancel" }));

    await waitFor(() => {
      const post = calls.find((c) => c.method === "POST" && c.path.endsWith("/late-cancel"));
      expect(post?.body).toMatchObject({ expectedFreeCancel: true });
    });
  });

  it("S15.2: warns event-only participants before cancelling/leaving and redirects to /events with notice in sessionStorage", async () => {
    window.sessionStorage.clear();
    stub(view({ status: "requested" }), () => ({
      body: { rsvp: view({ status: "cancelled" }) },
    }));
    render(
      <RsvpPanel
        event={event({ seriesAccessMode: "restricted" })}
        viewer={{ canManage: false, canSeeAttendees: true, eventOnlyAccess: true }}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Cancel/i }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel RSVP?" });
    expect(within(dialog).getByText(/removes your last access/i)).toBeTruthy();
    expect(within(dialog).getByText(/History/i)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Keep RSVP" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm Cancel" }));

    await waitFor(() => {
      expect(window.location.pathname).toBe("/events");
    });
    expect(window.sessionStorage.getItem("bcq:events-notice")).toContain("invite-only");

    cleanup();
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/events/k3f9xq2m");
    stub(view({ status: "requested" }));
    render(
      <RsvpPanel
        event={event({ bookingPolicy: "v2", seriesAccessMode: "restricted" })}
        viewer={{ canManage: false, canSeeAttendees: true, eventOnlyAccess: true }}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Request" }));
    const reqDialog = await screen.findByRole("dialog", { name: "Cancel Request?" });
    expect(
      within(reqDialog).getByText(/Cancelling your request will release your spot/i),
    ).toBeTruthy();
    expect(within(reqDialog).getByRole("button", { name: "Keep Request" })).toBeTruthy();
    fireEvent.click(within(reqDialog).getByRole("button", { name: "Keep Request" }));

    cleanup();
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/events/k3f9xq2m");
    configureApiClient({
      fetch: (_input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                rsvp: view({ status: "waitlisted" }),
                freeSpots: 0,
                waitlistCount: 1,
                isPastCutoff: false,
                bookingPolicy: "v2",
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ rsvp: view({ status: "cancelled" }) }), { status: 200 }),
        );
      },
    });
    render(
      <RsvpPanel
        event={event({
          status: "closed",
          rsvpCloseAt: "2020-03-10T18:00:00.000Z",
          seriesAccessMode: "restricted",
        })}
        viewer={{ canManage: false, canSeeAttendees: true, eventOnlyAccess: true }}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Leave Waitlist" }));
    const leaveDialog = await screen.findByRole("dialog");
    expect(within(leaveDialog).getByText(/removes your last access/i)).toBeTruthy();
    fireEvent.click(within(leaveDialog).getByRole("button", { name: "Leave Waitlist" }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/events");
    });
  });

  it("U-B1: keeps event-only host on event page when removing a guest from waitlist", async () => {
    window.history.replaceState(null, "", "/events/k3f9xq2m");
    configureApiClient({
      fetch: (_input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                postClosePayload({
                  rsvp: view({
                    status: "confirmed",
                    tier: 2,
                    guests: [{ id: "g_1", name: "Alex", status: "waitlisted" }],
                  }),
                  freeSpots: 0,
                  canDirectJoin: false,
                }),
              ),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ rsvp: view({ status: "confirmed", tier: 2, guests: [] }) }),
            { status: 200 },
          ),
        );
      },
    });

    render(
      <RsvpPanel
        event={v2Event({ seriesAccessMode: "restricted" })}
        viewer={{ canManage: false, canSeeAttendees: true, eventOnlyAccess: true }}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Remove Alex from waitlist" }));
    expect(await screen.findByText("Alex left the waitlist.")).toBeTruthy();
    expect(window.location.pathname).toBe("/events/k3f9xq2m");
    expect(window.sessionStorage.getItem("bcq:events-notice")).toBeNull();
  });

  it("U-B2: redirects to /events with revoked notice on 403 not_eligible across load and mutation regardless of eventOnlyAccess", async () => {
    // 1. Pre-close mutation returns 403 not_eligible (e.g. invitation revoked mid-view)
    window.history.replaceState(null, "", "/events/k3f9xq2m");
    stub(null, () => ({ status: 403, body: { error: "not_eligible" } }));
    render(<RsvpPanel event={event({ seriesAccessMode: "restricted" })} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Going" }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/events");
    });
    const readNotice = () =>
      JSON.parse(window.sessionStorage.getItem("bcq:events-notice") ?? "{}") as {
        reason?: string;
        message?: string;
      };
    const preNotice = readNotice();
    expect(preNotice.reason).toBe("revoked");
    expect(preNotice.message).toContain("You no longer have access");
    cleanup();
    window.sessionStorage.clear();

    // 2. Post-close mutation returns 403 not_eligible
    window.history.replaceState(null, "", "/events/k3f9xq2m");
    configureApiClient({
      fetch: (_input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          return Promise.resolve(
            new Response(JSON.stringify(postClosePayload({ rsvp: null })), { status: 200 }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: "not_eligible" }), { status: 403 }),
        );
      },
    });
    render(<RsvpPanel event={v2Event({ seriesAccessMode: "restricted" })} viewer={viewer} />);
    fireEvent.click(await screen.findByRole("button", { name: "Join" }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/events");
    });
    expect(readNotice().reason).toBe("revoked");
    cleanup();
    window.sessionStorage.clear();

    // 3. Initial load returns 403 not_eligible (pre_close and post_close)
    window.history.replaceState(null, "", "/events/k3f9xq2m");
    configureApiClient({
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "not_eligible" }), { status: 403 })),
    });
    render(<RsvpPanel event={event({ seriesAccessMode: "restricted" })} viewer={viewer} />);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/events");
    });
    expect(readNotice().reason).toBe("revoked");
    cleanup();
    window.sessionStorage.clear();

    window.history.replaceState(null, "", "/events/k3f9xq2m");
    render(<RsvpPanel event={v2Event({ seriesAccessMode: "restricted" })} viewer={viewer} />);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/events");
    });
    expect(readNotice().reason).toBe("revoked");
  });
});
