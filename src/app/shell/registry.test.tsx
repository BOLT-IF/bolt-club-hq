import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../api/client";
import { AuthStateContext } from "../auth/AuthProvider";
import { registeredFrontendRoutes } from "../routes/registry";
import { FeatureFlagsProvider } from "../lib/flags";
import { AppRoot } from "./AppRoot";
import { AppShell } from "./AppShell";

afterEach(() => {
  cleanup();
  configureApiClient({});
  window.history.replaceState(null, "", "/");
});

describe("route registration with the shell", () => {
  it("registers feature routes and renders them inside the shell with a back control", () => {
    const route = registeredFrontendRoutes().find((r) => r.path === "/install");
    expect(route).toBeDefined();

    const Page = route!.component;
    render(
      <FeatureFlagsProvider flags={{}}>
        <AppShell path="/install">
          <Page />
        </AppShell>
      </FeatureFlagsProvider>,
    );

    expect(screen.getByTestId("app-shell")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /install/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
  });

  it("hides the top-bar back button on root bottom-nav tabs and shows parent label on sub-routes", () => {
    for (const rootPath of ["/", "/events", "/money", "/inbox"]) {
      const { unmount } = render(
        <FeatureFlagsProvider flags={{ events: true, money: true, inbox: true }}>
          <AppShell path={rootPath}>
            <div>Root</div>
          </AppShell>
        </FeatureFlagsProvider>,
      );
      expect(screen.queryByRole("button", { name: /Back|Money|Admin/ })).toBeNull();
      unmount();
    }

    render(
      <FeatureFlagsProvider flags={{ events: true, money: true, inbox: true }}>
        <AppShell path="/money/claims">
          <div>Claims</div>
        </AppShell>
      </FeatureFlagsProvider>,
    );
    expect(screen.getByRole("button", { name: "Money" })).toBeTruthy();
  });

  it("uses My Series back target on /admin/terms/series/* for non-admins and Term/Series for admins", () => {
    const { rerender } = render(
      <FeatureFlagsProvider flags={{ events: true }}>
        <AppShell path="/admin/terms/series/s1/schedule" isAdmin={false}>
          <div>Schedule</div>
        </AppShell>
      </FeatureFlagsProvider>,
    );
    expect(screen.getByRole("button", { name: "My Series" })).toBeTruthy();

    rerender(
      <FeatureFlagsProvider flags={{ events: true }}>
        <AppShell path="/admin/terms/series/s1" isAdmin={false}>
          <div>Series</div>
        </AppShell>
      </FeatureFlagsProvider>,
    );
    expect(screen.getByRole("button", { name: "My Series" })).toBeTruthy();

    rerender(
      <FeatureFlagsProvider flags={{ events: true }}>
        <AppShell path="/admin/terms/series/s1/schedule" isAdmin>
          <div>Schedule</div>
        </AppShell>
      </FeatureFlagsProvider>,
    );
    expect(screen.getByRole("button", { name: "Series" })).toBeTruthy();

    rerender(
      <FeatureFlagsProvider flags={{ events: true }}>
        <AppShell path="/admin/terms/series/s1" isAdmin>
          <div>Series</div>
        </AppShell>
      </FeatureFlagsProvider>,
    );
    expect(screen.getByRole("button", { name: "Term" })).toBeTruthy();
  });

  it("refreshes the unread badge on navigation and clears it on sign-out", async () => {
    let unreadCount = 7;
    const fetch = vi.fn((url: string) => {
      const data = url.endsWith("/config")
        ? { flags: { inbox: true } }
        : url.endsWith("/notifications")
          ? { items: [], unreadCount }
          : { role: "member", status: "active", seriesIds: [] };
      return Promise.resolve(new Response(JSON.stringify(data)));
    });
    configureApiClient({ fetch });
    window.history.replaceState(null, "", "/install");
    const { rerender } = render(
      <AuthStateContext.Provider
        value={{ enabled: true, isLoaded: true, isSignedIn: true, sessionId: "session-a" }}
      >
        <AppRoot />
      </AuthStateContext.Provider>,
    );

    const inbox = await screen.findByRole("link", { name: "Inbox" });
    expect(await within(inbox).findByText("7")).toBeTruthy();
    unreadCount = 8;
    window.history.pushState(null, "", "/unused-test-route");
    fireEvent(window, new PopStateEvent("popstate"));
    await screen.findByText("Nothing here yet");
    expect(await within(inbox).findByText("8")).toBeTruthy();

    rerender(
      <AuthStateContext.Provider value={{ enabled: true, isLoaded: true, isSignedIn: false }}>
        <AppRoot />
      </AuthStateContext.Provider>,
    );
    expect(within(screen.getByRole("link", { name: "Inbox" })).queryByText("8")).toBeNull();
    const paths = fetch.mock.calls.map(([url]) => url);
    expect(paths.filter((url) => url === "/api/v1/me")).toHaveLength(2);
    expect(paths.filter((url) => url === "/api/v1/notifications")).toHaveLength(2);
  });

  it("recovers admin navigation after a transient viewer request failure", async () => {
    let profileRequests = 0;
    configureApiClient({
      fetch: vi.fn((url: string) => {
        if (url.endsWith("/config")) return Promise.resolve(Response.json({ flags: {} }));
        if (url.endsWith("/me")) {
          profileRequests += 1;
          return Promise.resolve(
            profileRequests === 1
              ? Response.json({}, { status: 503 })
              : Response.json({ role: "admin", status: "active", seriesIds: [] }),
          );
        }
        return Promise.resolve(Response.json({}));
      }),
    });
    window.history.replaceState(null, "", "/install");
    render(
      <AuthStateContext.Provider value={{ enabled: true, isLoaded: true, isSignedIn: true }}>
        <AppRoot />
      </AuthStateContext.Provider>,
    );
    await waitFor(() => {
      expect(profileRequests).toBe(1);
    });
    window.history.pushState(null, "", "/admin");
    fireEvent(window, new PopStateEvent("popstate"));
    expect(await screen.findByRole("link", { name: /Terms & Series/ })).toBeTruthy();
  });

  it("derives isCaptain from /me seriesIds in AppRoot without fetching /series on MoreSheet open", async () => {
    const requestedPaths: string[] = [];
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        requestedPaths.push(path);
        if (path === "/config") {
          return Promise.resolve(
            new Response(JSON.stringify({ flags: { events: true, money: false, inbox: false } }), {
              status: 200,
            }),
          );
        }
        if (path === "/me") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "mem_cap",
                role: "member",
                status: "active",
                seriesIds: ["ser_1"],
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      }),
    });

    window.history.replaceState(null, "", "/install");
    render(<AppRoot />);

    await waitFor(() => {
      expect(requestedPaths).toContain("/me");
    });

    fireEvent.click(screen.getByRole("button", { name: /More/ }));
    const dialog = await screen.findByRole("dialog", { name: "More" });
    expect(await within(dialog).findByRole("link", { name: /My Series/i })).toBeTruthy();
    expect(requestedPaths).not.toContain("/series");
  });
});
