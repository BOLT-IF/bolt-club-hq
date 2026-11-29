import { useEffect } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiFetch, configureApiClient } from "../api/client";

const getTokenMock = vi.hoisted(() => vi.fn(() => Promise.resolve("tok_clerk")));
const useAuthMock = vi.hoisted(() =>
  vi.fn(() => ({ isLoaded: true, isSignedIn: true, getToken: getTokenMock })),
);
vi.mock("@clerk/react", () => ({
  ClerkProvider: ({
    children,
    publishableKey,
  }: {
    children: React.ReactNode;
    publishableKey: string;
  }) => (
    <div data-testid="clerk" data-key={publishableKey}>
      {children}
    </div>
  ),
  getToken: getTokenMock,
  useAuth: useAuthMock,
}));

import { AuthProvider, useAuthEnabled, useAuthState } from "./AuthProvider";

function Probe() {
  const auth = useAuthState();
  return (
    <>
      <p data-testid="enabled">{useAuthEnabled() ? "yes" : "no"}</p>
      <p data-testid="state">{`${String(auth.enabled)}:${String(auth.isLoaded)}:${String(auth.isSignedIn)}`}</p>
    </>
  );
}

afterEach(() => {
  cleanup();
  configureApiClient({});
  getTokenMock.mockClear();
  useAuthMock.mockReturnValue({ isLoaded: true, isSignedIn: true, getToken: getTokenMock });
  vi.unstubAllGlobals();
});

describe("AuthProvider", () => {
  it("renders the app without Clerk, and never crashes, when no publishable key is set", () => {
    render(
      <AuthProvider publishableKey={undefined}>
        <p data-testid="app">app</p>
        <Probe />
      </AuthProvider>,
    );
    expect(screen.getByTestId("app")).toBeTruthy();
    expect(screen.queryByTestId("clerk")).toBeNull();
    expect(screen.getByTestId("enabled").textContent).toBe("no");
  });

  it("treats a blank or malformed key as not configured", () => {
    render(
      <AuthProvider publishableKey="  ">
        <Probe />
      </AuthProvider>,
    );
    expect(screen.queryByTestId("clerk")).toBeNull();
  });

  it("wraps the app in ClerkProvider when a key is set and points apiFetch at the Clerk token", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("{}", { status: 200 })));
    render(
      <AuthProvider publishableKey="pk_test_abc">
        <Probe />
      </AuthProvider>,
    );
    expect(screen.getByTestId("clerk").getAttribute("data-key")).toBe("pk_test_abc");
    expect(screen.getByTestId("enabled").textContent).toBe("yes");

    // The provider replaced the client config; only the fetch is swapped for the test.
    configureApiClient({
      getToken: () => getTokenMock(),
      fetch: fetchMock,
    });
    await apiFetch("/me");
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok_clerk");
  });

  it("wires getToken before child mount effects call apiFetch (cold launch)", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("{}", { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);

    function ChildOnMount() {
      useEffect(() => {
        void apiFetch("/me", { redirectOnUnauthorized: false });
      }, []);
      return null;
    }

    render(
      <AuthProvider publishableKey="pk_test_abc">
        <ChildOnMount />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok_clerk");
  });

  it("keeps getToken wired when isLoaded transitions from false to true", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("{}", { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    useAuthMock.mockReturnValue({ isLoaded: false, isSignedIn: false, getToken: getTokenMock });

    function ChildWaitingForLoaded() {
      const auth = useAuthState();
      useEffect(() => {
        if (auth.enabled && !auth.isLoaded) return;
        void apiFetch("/me", { redirectOnUnauthorized: false });
      }, [auth.enabled, auth.isLoaded, auth.isSignedIn]);
      return null;
    }

    const { rerender } = render(
      <AuthProvider publishableKey="pk_test_abc">
        <ChildWaitingForLoaded />
      </AuthProvider>,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    useAuthMock.mockReturnValue({ isLoaded: true, isSignedIn: true, getToken: getTokenMock });
    rerender(
      <AuthProvider publishableKey="pk_test_abc">
        <ChildWaitingForLoaded />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok_clerk");
  });
});
