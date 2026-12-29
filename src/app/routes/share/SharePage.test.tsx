// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import { peekIntent, saveIntent, takeIntent } from "../../auth/intent";
import { ToastProvider } from "../../components/ui/Toast";
import { ShareEventPage, ShareSeriesPage } from "./SharePage";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => {
      data.clear();
    },
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe("ShareEventPage (S7.1)", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", { value: memoryStorage(), configurable: true });
  });

  afterEach(() => {
    cleanup();
    configureApiClient({});
    takeIntent();
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
  });

  it("saves sign-in intent when logged out and sends user to sign-in", async () => {
    window.history.replaceState(null, "", "/e/k3f9xq2m");
    configureApiClient({
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })),
    });

    render(<ShareEventPage />);
    const btn = await screen.findByRole("button", { name: /sign in/i });
    fireEvent.click(btn);

    const saved = peekIntent();
    expect(saved?.returnTo).toBe("/e/k3f9xq2m");
    expect(saved?.rsvp).toEqual({ eventSlug: "k3f9xq2m", response: "in" });
  });

  it("completes saved RSVP intent automatically after returning from sign-in", async () => {
    window.history.replaceState(null, "", "/e/k3f9xq2m");
    saveIntent({ returnTo: "/e/k3f9xq2m", rsvp: { eventSlug: "k3f9xq2m", response: "in" } });

    const calls: Array<{ url: string; method: string }> = [];
    configureApiClient({
      fetch: (url, init) => {
        calls.push({ url, method: init?.method ?? "GET" });
        if (url.endsWith("/events/by-slug/k3f9xq2m")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                event: {
                  id: "evt_1",
                  slug: "k3f9xq2m",
                  seriesId: null,
                  kind: "admin_oneoff",
                  title: "Thu Mixed Doubles",
                  format: "Mixed Doubles",
                  startsAt: "2027-03-11T18:00:00.000Z",
                  endsAt: "2027-03-11T19:30:00.000Z",
                  location: "Hall X",
                  capacity: 16,
                  adhocFee: 0,
                  maxGuestsPerMember: 1,
                  rsvpCloseAt: "2027-03-11T17:00:00.000Z",
                  allocationMode: "tiered",
                  status: "scheduled",
                  readOnly: false,
                },
                viewer: { canManage: false, canSeeAttendees: true },
              }),
              { status: 200 },
            ),
          );
        }
        if (url.endsWith("/events/evt_1/rsvp") && init?.method === "PUT") {
          return Promise.resolve(
            new Response(JSON.stringify({ rsvp: { id: "r_1", status: "requested", guests: [] } }), {
              status: 200,
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ rsvp: null }), { status: 200 }));
      },
    });

    render(
      <ToastProvider>
        <ShareEventPage />
      </ToastProvider>,
    );
    expect(await screen.findByRole("heading", { name: "Thu Mixed Doubles" })).toBeTruthy();
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith("/events/evt_1/rsvp") && c.method === "PUT")).toBe(
        true,
      );
    });
    expect(peekIntent()).toBeNull();
  });

  it("waits for Clerk to finish loading before fetching so signed-in users do not see sign-in prompt", async () => {
    window.history.replaceState(null, "", "/e/k3f9xq2m");
    const fetchMock = vi.fn((url: string) => {
      if (url.endsWith("/events/by-slug/k3f9xq2m")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              event: {
                id: "evt_1",
                slug: "k3f9xq2m",
                seriesId: null,
                kind: "admin_oneoff",
                title: "Thu Mixed Doubles",
                format: "Mixed Doubles",
                startsAt: "2027-03-11T18:00:00.000Z",
                endsAt: "2027-03-11T19:30:00.000Z",
                location: "Hall X",
                capacity: 16,
                adhocFee: 50,
                maxGuestsPerMember: 1,
                rsvpCloseAt: "2027-03-11T17:00:00.000Z",
                allocationMode: "tiered",
                status: "scheduled",
                readOnly: false,
              },
              viewer: { canManage: false, canSeeAttendees: true },
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ rsvp: null, attendees: [] }), { status: 200 }),
      );
    });
    configureApiClient({ fetch: fetchMock });

    const { AuthStateContext } = await import("../../auth/AuthProvider");
    const { rerender } = render(
      <ToastProvider>
        <AuthStateContext.Provider value={{ enabled: true, isLoaded: false, isSignedIn: false }}>
          <ShareEventPage />
        </AuthStateContext.Provider>
      </ToastProvider>,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();

    rerender(
      <ToastProvider>
        <AuthStateContext.Provider value={{ enabled: true, isLoaded: true, isSignedIn: true }}>
          <ShareEventPage />
        </AuthStateContext.Provider>
      </ToastProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Thu Mixed Doubles" })).toBeTruthy();
    const slugCalls = fetchMock.mock.calls.filter(([url]) =>
      url.endsWith("/events/by-slug/k3f9xq2m"),
    );
    expect(slugCalls).toHaveLength(1);
  });

  it("offers Request to join to a signed-in non-member (403)", async () => {
    window.history.replaceState(null, "", "/e/k3f9xq2m");
    configureApiClient({
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "forbidden" }), { status: 403 })),
    });

    render(<ShareEventPage />);
    const link = await screen.findByRole("link", { name: /request to join/i });
    expect(link.getAttribute("href")).toBe("/join/event/k3f9xq2m");
  });

  it("shows a friendly 404 when the slug is unknown", async () => {
    window.history.replaceState(null, "", "/e/missing99");
    configureApiClient({
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "not_found" }), { status: 404 })),
    });

    render(<ShareEventPage />);
    expect(await screen.findByText(/couldn't find that event/i)).toBeTruthy();
  });

  it("A02: does not auto-RSVP on a paid club event after sign-in, and shows price and deadline", async () => {
    window.history.replaceState(null, "", "/e/paid-slug");
    saveIntent({ returnTo: "/e/paid-slug", rsvp: { eventSlug: "paid-slug", response: "in" } });

    const calls: Array<{ url: string; method: string }> = [];
    configureApiClient({
      fetch: (url, init) => {
        calls.push({ url, method: init?.method ?? "GET" });
        if (url.endsWith("/events/by-slug/paid-slug")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                event: {
                  id: "evt_paid",
                  slug: "paid-slug",
                  seriesId: "ser_1",
                  kind: "series",
                  title: "Competitive Doubles",
                  format: "Doubles",
                  startsAt: "2027-03-11T18:00:00.000Z",
                  endsAt: "2027-03-11T19:30:00.000Z",
                  location: "Hall X",
                  capacity: 12,
                  adhocFee: 85,
                  maxGuestsPerMember: 0,
                  rsvpCloseAt: "2027-03-11T12:00:00.000Z",
                  allocationMode: "tiered",
                  bookingPolicy: "v2",
                  status: "scheduled",
                  readOnly: false,
                },
                viewer: { canManage: false, canSeeAttendees: true },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ rsvp: null, coveredByPass: false }), { status: 200 }),
        );
      },
    });

    render(
      <ToastProvider>
        <ShareEventPage />
      </ToastProvider>,
    );
    expect(await screen.findByRole("heading", { name: "Competitive Doubles" })).toBeTruthy();
    expect(screen.getAllByText(/85 kr drop-in/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/closes/i).length).toBeGreaterThanOrEqual(1);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(peekIntent()).toBeNull();
  });

  it("A02: preserves existing guests when returning from sign-in on a free event", async () => {
    window.history.replaceState(null, "", "/e/free-slug");
    saveIntent({ returnTo: "/e/free-slug", rsvp: { eventSlug: "free-slug", response: "in" } });

    const calls: Array<{ url: string; method: string }> = [];
    configureApiClient({
      fetch: (url, init) => {
        calls.push({ url, method: init?.method ?? "GET" });
        if (url.endsWith("/events/by-slug/free-slug")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                event: {
                  id: "evt_free",
                  slug: "free-slug",
                  seriesId: null,
                  kind: "member_oneoff",
                  title: "Friday Free Social",
                  format: "Open",
                  startsAt: "2027-03-11T18:00:00.000Z",
                  endsAt: "2027-03-11T19:30:00.000Z",
                  location: "Hall X",
                  capacity: 12,
                  adhocFee: 0,
                  maxGuestsPerMember: 2,
                  rsvpCloseAt: "2027-03-11T17:00:00.000Z",
                  allocationMode: "instant",
                  status: "scheduled",
                  readOnly: false,
                },
                viewer: { canManage: false, canSeeAttendees: true },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rsvp: {
                id: "r_existing",
                status: "confirmed",
                tier: 2,
                guests: [{ id: "g_1", name: "Ravi", status: "confirmed" }],
              },
            }),
            { status: 200 },
          ),
        );
      },
    });

    render(
      <ToastProvider>
        <ShareEventPage />
      </ToastProvider>,
    );
    expect(await screen.findByRole("heading", { name: "Friday Free Social" })).toBeTruthy();
    await waitFor(() => {
      expect(peekIntent()).toBeNull();
    });
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("shows settledShareSek per seat for settled total-mode events", async () => {
    window.history.replaceState(null, "", "/e/settled-split");
    configureApiClient({
      fetch: (url) => {
        if (url.endsWith("/events/by-slug/settled-split")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                event: {
                  id: "evt_split",
                  slug: "settled-split",
                  seriesId: null,
                  kind: "admin_oneoff",
                  title: "Settled Split Doubles",
                  format: "Mixed Doubles",
                  startsAt: "2027-03-11T18:00:00.000Z",
                  endsAt: "2027-03-11T19:30:00.000Z",
                  location: "Hall X",
                  capacity: 12,
                  adhocFee: 200,
                  adhocFeeMode: "total",
                  settledShareSek: 14,
                  maxGuestsPerMember: 0,
                  rsvpCloseAt: "2027-03-11T12:00:00.000Z",
                  allocationMode: "tiered",
                  bookingPolicy: "v2",
                  status: "closed",
                  readOnly: false,
                },
                viewer: { canManage: false, canSeeAttendees: true },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }),
        );
      },
    });

    render(
      <ToastProvider>
        <ShareEventPage />
      </ToastProvider>,
    );
    expect(await screen.findByText(/14 kr per seat \(settled share\)/i)).toBeTruthy();
    expect(screen.queryByText(/200 kr total/i)).toBeNull();
  });

  it("S15.2: renders EmptyState invite-only card with Back to Events on 403 not_eligible and Invite-Only / Past Event chips when ready", async () => {
    window.history.replaceState(null, "", "/e/invite-slug");
    configureApiClient({
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ error: "not_eligible" }), { status: 403 })),
    });
    const { container } = render(<ShareEventPage />);
    expect(await screen.findByRole("heading", { name: "This Event Is Invite-Only" })).toBeTruthy();
    expect(container.querySelector(".bcq-state--empty")).toBeTruthy();
    expect(screen.getByText(/organizer or series captain/i)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /request to join/i })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to Events" }).getAttribute("href")).toBe(
      "/events",
    );
    cleanup();

    window.history.replaceState(null, "", "/s/invite-series");
    render(<ShareSeriesPage />);
    expect(await screen.findByRole("heading", { name: "This Series Is Invite-Only" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /request to join/i })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to Events" }).getAttribute("href")).toBe(
      "/events",
    );
    cleanup();

    window.history.replaceState(null, "", "/e/invite-ready");
    configureApiClient({
      fetch: (url) => {
        if (url.endsWith("/events/by-slug/invite-ready")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                event: {
                  id: "evt_inv",
                  slug: "invite-ready",
                  seriesId: "ser_1",
                  seriesAccessMode: "restricted",
                  kind: "series",
                  title: "Invite-Only Past",
                  format: "Mixed Doubles",
                  startsAt: "2020-03-11T18:00:00.000Z",
                  endsAt: "2020-03-11T19:30:00.000Z",
                  location: "Hall X",
                  capacity: 12,
                  adhocFee: 0,
                  maxGuestsPerMember: 0,
                  rsvpCloseAt: "2020-03-11T12:00:00.000Z",
                  allocationMode: "tiered",
                  status: "completed",
                  readOnly: true,
                },
                viewer: { canManage: false, canSeeAttendees: true },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ rsvp: null }), { status: 200 }));
      },
    });
    render(
      <ToastProvider>
        <ShareEventPage />
      </ToastProvider>,
    );
    expect(await screen.findByRole("heading", { name: "Invite-Only Past" })).toBeTruthy();
    expect(screen.getByText("Invite-Only")).toBeTruthy();
    expect(screen.getByText("Past Event")).toBeTruthy();
  });
});
