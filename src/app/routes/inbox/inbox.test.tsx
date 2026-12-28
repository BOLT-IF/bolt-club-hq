import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import { registeredFrontendRoutes } from "../registry";

interface Item {
  id: string;
  category: string;
  title: string;
  body: string;
  link: string | null;
  createdAt: string;
  readAt: string | null;
}

const item = (over: Partial<Item> & { id: string }): Item => ({
  category: "rsvp_status",
  title: `Title ${over.id}`,
  body: `Body ${over.id}`,
  link: "/events",
  createdAt: "2027-01-01T10:00:00.000Z",
  readAt: null,
  ...over,
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubApi(items: Item[], unreadCount = items.filter((i) => i.readAt === null).length) {
  const fetchMock = vi.fn((input: string, init?: RequestInit) => {
    if (input === "/api/v1/notifications" && (init?.method ?? "GET") === "GET") {
      return Promise.resolve(json({ items, unreadCount }));
    }
    if (input === "/api/v1/notifications/read") return Promise.resolve(json({ updated: 1 }));
    return Promise.resolve(json({ error: "unexpected" }, 500));
  });
  configureApiClient({ fetch: fetchMock });
  return fetchMock;
}

function renderInbox() {
  const route = registeredFrontendRoutes().find((r) => r.path === "/inbox");
  expect(route).toBeDefined();
  const Component = route!.component;
  render(<Component />);
}

const reads = (fetchMock: ReturnType<typeof stubApi>) =>
  fetchMock.mock.calls
    .filter(([url]) => url === "/api/v1/notifications/read")
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as unknown);

describe("inbox screen", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/inbox");
  });
  afterEach(() => {
    cleanup();
    configureApiClient({});
  });

  it("registers /inbox", () => {
    expect(registeredFrontendRoutes().map((r) => r.path)).toContain("/inbox");
  });

  it("lists notifications under NEW and EARLIER with unread dot indicators", async () => {
    stubApi([item({ id: "a" }), item({ id: "b", readAt: "2027-01-01T11:00:00.000Z" })]);
    renderInbox();
    expect(await screen.findByRole("heading", { level: 1, name: "Inbox" })).toBeTruthy();
    expect(await screen.findByText("Title a")).toBeTruthy();
    expect(screen.getByText("Body b")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "NEW (1)" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "EARLIER" })).toBeTruthy();
    expect(screen.getAllByRole("img", { name: "Unread" })).toHaveLength(1);
    expect(screen.queryByText("Unread")).toBeNull();
  });

  it("shows an empty state", async () => {
    stubApi([]);
    renderInbox();
    expect(await screen.findByText(/nothing here yet|no notifications/i)).toBeTruthy();
  });

  it("shows an error state with retry", async () => {
    configureApiClient({ fetch: () => Promise.resolve(json({ error: "boom" }, 500)) });
    renderInbox();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try Again" })).toBeTruthy();
  });

  it("opening an item marks it read and goes to its deep link", async () => {
    const fetchMock = stubApi([item({ id: "a", link: "/events/mon-1" })]);
    renderInbox();
    fireEvent.click(await screen.findByRole("button", { name: /Title a/ }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/events/mon-1");
    });
    expect(reads(fetchMock)).toEqual([{ ids: ["a"] }]);
  });

  it("does not call mark-read for an item that is already read", async () => {
    const fetchMock = stubApi([
      item({ id: "a", link: "/money", readAt: "2027-01-01T11:00:00.000Z" }),
    ]);
    renderInbox();
    fireEvent.click(await screen.findByRole("button", { name: /Title a/ }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/money");
    });
    expect(reads(fetchMock)).toEqual([]);
  });

  it("never navigates to an external or malformed link", async () => {
    stubApi([item({ id: "a", link: "https://evil.example/x" }), item({ id: "b", link: "//evil" })]);
    renderInbox();
    fireEvent.click(await screen.findByRole("button", { name: /Title a/i }));
    fireEvent.click(screen.getByRole("button", { name: /Title b/i }));
    expect(window.location.pathname).toBe("/inbox");
  });

  it("mark all read sends all:true and clears the unread flags", async () => {
    const fetchMock = stubApi([item({ id: "a" }), item({ id: "b" })]);
    renderInbox();
    fireEvent.click(await screen.findByRole("button", { name: "Mark All Read" }));
    await waitFor(() => {
      expect(screen.queryAllByRole("img", { name: "Unread" })).toHaveLength(0);
    });
    expect(reads(fetchMock)).toEqual([{ all: true }]);
    expect(screen.queryByRole("button", { name: "Mark All Read" })).toBeNull();
  });

  it("enforces Title Case on notification headers and supports inline Approve/Decline for join requests", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url: input });
        if (input === "/api/v1/notifications" && method === "GET") {
          return Promise.resolve(
            json({
              items: [
                item({
                  id: "jr_notif",
                  category: "admin_tasks",
                  title: "New join request",
                  body: "Sven Svensson asked to join the club.",
                  link: "/admin/approvals",
                }),
              ],
              unreadCount: 1,
            }),
          );
        }
        if (input === "/api/v1/admin/join-requests" && method === "GET") {
          return Promise.resolve(
            json({
              requests: [{ id: "jr_1", displayName: "Sven Svensson" }],
            }),
          );
        }
        if (input === "/api/v1/notifications/read") return Promise.resolve(json({ updated: 1 }));
        if (input === "/api/v1/join-requests/jr_1/approve" && method === "POST") {
          return Promise.resolve(json({ ok: true }));
        }
        return Promise.resolve(json({ error: "unexpected" }, 500));
      }),
    });

    renderInbox();
    expect(await screen.findByText("New Join Request")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));

    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(calls.some((c) => c.url === "/api/v1/join-requests/jr_1/approve")).toBe(true);
    expect(calls.some((c) => c.url === "/api/v1/notifications/read")).toBe(true);
  });

  it("shows RSVP and Not going quick actions on new_events reminders", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url: input });
        if (input === "/api/v1/notifications" && method === "GET") {
          return Promise.resolve(
            json({
              items: [
                item({
                  id: "ev_rem",
                  category: "new_events",
                  title: "Thu XD open",
                  link: "/events/thu-xd",
                }),
              ],
              unreadCount: 1,
            }),
          );
        }
        if (input === "/api/v1/notifications/read") return Promise.resolve(json({ updated: 1 }));
        if (input === "/api/v1/events/by-slug/thu-xd") {
          return Promise.resolve(json({ event: { id: "evt_thu" } }));
        }
        if (input === "/api/v1/events/evt_thu/rsvp" && method === "GET") {
          return Promise.resolve(json({ rsvp: null }));
        }
        if (input === "/api/v1/events/evt_thu/rsvp/decline" && method === "POST") {
          return Promise.resolve(
            json({ rsvp: { id: "r1", status: "declined", tier: 2, guests: [] } }),
          );
        }
        return Promise.resolve(json({ error: "unexpected" }, 500));
      }),
    });

    renderInbox();
    fireEvent.click(await screen.findByRole("button", { name: "Not Going" }));

    expect(await screen.findByText("Not Going")).toBeTruthy();
    expect(calls.some((c) => c.url === "/api/v1/events/evt_thu/rsvp/decline")).toBe(true);
    expect(calls.some((c) => c.url === "/api/v1/notifications/read")).toBe(true);
  });

  it("suppresses RSVP buttons on past or answered events and deduplicates repeat alerts", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        if (input === "/api/v1/notifications") {
          return Promise.resolve(
            json({
              items: [
                item({
                  id: "ev_old",
                  category: "new_events",
                  title: "New event",
                  body: "Older duplicate alert",
                  link: "/events/past-evt",
                  createdAt: "2026-10-01T10:00:00.000Z",
                }),
                item({
                  id: "ev_new",
                  category: "new_events",
                  title: "New event",
                  body: "Latest alert for past event",
                  link: "/events/past-evt",
                  createdAt: "2026-10-02T10:00:00.000Z",
                }),
                item({
                  id: "ev_ans",
                  category: "new_events",
                  title: "New event",
                  body: "Already answered event",
                  link: "/events/ans-evt",
                  createdAt: "2026-10-03T10:00:00.000Z",
                }),
              ],
              unreadCount: 3,
            }),
          );
        }
        if (input === "/api/v1/events/by-slug/past-evt") {
          return Promise.resolve(
            json({
              event: {
                id: "evt_past",
                startsAt: "2020-01-01T10:00:00.000Z",
                rsvpCloseAt: "2020-01-01T09:00:00.000Z",
                status: "completed",
                readOnly: true,
              },
            }),
          );
        }
        if (input === "/api/v1/events/by-slug/ans-evt") {
          return Promise.resolve(
            json({
              event: {
                id: "evt_ans",
                startsAt: "2030-01-01T10:00:00.000Z",
                rsvpCloseAt: "2030-01-01T09:00:00.000Z",
                status: "scheduled",
                readOnly: false,
              },
            }),
          );
        }
        if (input === "/api/v1/events/evt_ans/rsvp") {
          return Promise.resolve(
            json({ rsvp: { id: "r1", status: "confirmed", tier: 1, guests: [] } }),
          );
        }
        return Promise.resolve(json({ error: "unexpected" }, 500));
      }),
    });

    renderInbox();

    expect(await screen.findByText("Latest alert for past event")).toBeTruthy();
    expect(screen.queryByText("Older duplicate alert")).toBeNull();
    expect(await screen.findByText("Event Passed")).toBeTruthy();
    expect(await screen.findByText("Responded · Confirmed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Going" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Not Going" })).toBeNull();
  });

  it("shows navigation chevrons on navigable cards and omits them on informational alerts", async () => {
    stubApi([
      item({
        id: "att",
        category: "admin_tasks",
        title: "Attendance unmarked",
        body: "Thursday Mixed XD",
        link: "/events/thu-xd",
      }),
      item({
        id: "pay",
        category: "payment_status",
        title: "Payment confirmed",
        body: "120 kr settled",
        link: "/money",
        readAt: "2027-01-01T12:00:00.000Z",
      }),
    ]);

    const { container } = render(
      (() => {
        const route = registeredFrontendRoutes().find((r) => r.path === "/inbox");
        const Component = route!.component;
        return <Component />;
      })(),
    );

    expect(await screen.findByText("Attendance Unmarked")).toBeTruthy();
    expect(container.querySelectorAll(".bcq-inbox__chevron")).toHaveLength(1);
  });

  it("does not attach unrelated pending join-request actions when applicant names do not match", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        if (input === "/api/v1/notifications") {
          return Promise.resolve(
            json({
              items: [
                item({
                  id: "jr_old",
                  category: "admin_tasks",
                  title: "New join request",
                  body: "Alice Old asked to join the club.",
                  link: "/admin/approvals",
                }),
              ],
              unreadCount: 1,
            }),
          );
        }
        if (input === "/api/v1/admin/join-requests") {
          return Promise.resolve(
            json({
              requests: [{ id: "jr_new", displayName: "Bob New" }],
            }),
          );
        }
        return Promise.resolve(json({ error: "unexpected" }, 500));
      }),
    });

    renderInbox();
    expect(await screen.findByText("Alice Old asked to join the club.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
    });
  });

  it("hides RSVP buttons when the linked event lookup fails (404)", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        if (input === "/api/v1/notifications") {
          return Promise.resolve(
            json({
              items: [
                item({
                  id: "ev_missing",
                  category: "new_events",
                  title: "Deleted event",
                  body: "This event was deleted.",
                  link: "/events/missing-evt",
                }),
              ],
              unreadCount: 1,
            }),
          );
        }
        if (input === "/api/v1/events/by-slug/missing-evt") {
          return Promise.resolve(json({ error: "not_found" }, 404));
        }
        return Promise.resolve(json({ error: "unexpected" }, 500));
      }),
    });

    renderInbox();
    expect(await screen.findByText("This event was deleted.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Going" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Not Going" })).toBeNull();
    });
  });

  it("resets to loading state on retry and broadcasts unread count updates", async () => {
    let attempt = 0;
    let resolveSecond!: (res: Response) => void;
    configureApiClient({
      fetch: vi.fn((input: string) => {
        if (input === "/api/v1/notifications") {
          attempt += 1;
          if (attempt === 1) return Promise.resolve(json({ error: "boom" }, 500));
          return new Promise<Response>((resolve) => {
            resolveSecond = resolve;
          });
        }
        if (input === "/api/v1/notifications/read") return Promise.resolve(json({ updated: 1 }));
        return Promise.resolve(json({ error: "unexpected" }, 500));
      }),
    });

    const unreadEvents: number[] = [];
    const onUnread = (e: Event) => {
      unreadEvents.push((e as CustomEvent<number>).detail);
    };
    window.addEventListener("bcq:inbox-unread", onUnread);

    try {
      renderInbox();
      const retryBtn = await screen.findByRole("button", { name: "Try Again" });
      fireEvent.click(retryBtn);

      expect(screen.getByLabelText("Loading notifications")).toBeTruthy();
      await waitFor(() => {
        expect(attempt).toBe(2);
      });

      resolveSecond(json({ items: [item({ id: "a" })], unreadCount: 1 }));
      expect(await screen.findByText("Title a")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Mark All Read" }));
      await waitFor(() => {
        expect(unreadEvents).toContain(0);
      });
    } finally {
      window.removeEventListener("bcq:inbox-unread", onUnread);
    }
  });

  it("A02: suppresses inline Going/Not Going buttons for paid club events and navigates to the event without mutating", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url: input });
        if (input === "/api/v1/notifications" && method === "GET") {
          return Promise.resolve(
            json({
              items: [
                item({
                  id: "ev_paid",
                  category: "new_events",
                  title: "New paid event",
                  body: "Thursday Competitive — 85 kr drop-in",
                  link: "/events/paid-thu",
                }),
              ],
              unreadCount: 1,
            }),
          );
        }
        if (input === "/api/v1/notifications/read") return Promise.resolve(json({ updated: 1 }));
        if (input === "/api/v1/events/by-slug/paid-thu") {
          return Promise.resolve(
            json({
              event: {
                id: "evt_paid",
                slug: "paid-thu",
                kind: "series",
                adhocFee: 85,
                startsAt: "2030-01-01T18:00:00.000Z",
                rsvpCloseAt: "2030-01-01T12:00:00.000Z",
                status: "scheduled",
                readOnly: false,
              },
            }),
          );
        }
        if (input === "/api/v1/events/evt_paid/rsvp") {
          return Promise.resolve(json({ rsvp: null }));
        }
        return Promise.resolve(json({ error: "unexpected" }, 500));
      }),
    });

    renderInbox();
    expect(await screen.findByText("New Paid Event")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Going" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Not Going" })).toBeNull();
    expect(document.querySelectorAll(".bcq-inbox__chevron")).toHaveLength(1);
    expect(calls.some((c) => c.method === "PUT" || c.url.includes("/decline"))).toBe(false);
  });

  it("hides quick RSVP buttons when getMyRsvp fails so existing guests are not wiped", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        if (input === "/api/v1/notifications") {
          return Promise.resolve(
            json({
              items: [
                item({
                  id: "ev_rsvp_err",
                  category: "new_events",
                  title: "New free event",
                  body: "Open social session",
                  link: "/events/free-social",
                }),
              ],
              unreadCount: 1,
            }),
          );
        }
        if (input === "/api/v1/events/by-slug/free-social") {
          return Promise.resolve(
            json({
              event: {
                id: "evt_free_social",
                slug: "free-social",
                kind: "series",
                adhocFee: 0,
                startsAt: "2030-01-01T18:00:00.000Z",
                rsvpCloseAt: "2030-01-01T12:00:00.000Z",
                status: "scheduled",
                readOnly: false,
              },
            }),
          );
        }
        if (input === "/api/v1/events/evt_free_social/rsvp") {
          return Promise.resolve(json({ error: "boom" }, 500));
        }
        return Promise.resolve(json({ error: "unexpected" }, 500));
      }),
    });

    renderInbox();
    expect(await screen.findByText("Open social session")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Going" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Not Going" })).toBeNull();
    });
  });
});
