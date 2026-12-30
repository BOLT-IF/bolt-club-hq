import { useEffect, useState, Suspense } from "react";

import { apiFetch } from "../api/client";
import { fetchNotifications, subscribeInboxUnread } from "../api/notifications";
import { useAuthState } from "../auth/AuthProvider";
import { resolveRoute } from "../routes/registry";
import { completeJoinRsvpIntent, peekJoinRsvpIntent } from "../routes/join/joinIntent";
import { EmptyState, Skeleton } from "../components/ui/States";
import { ToastProvider } from "../components/ui/Toast";
import { FeatureFlagsProvider, type FeatureFlags } from "../lib/flags";
import { useCurrentPath } from "../lib/navigate";
import { AdminIndex } from "./AdminIndex";
import { AppShell } from "./AppShell";
import "../components/ui/ui.css";
import "./shell.css";

interface ConfigResponse {
  readonly flags?: FeatureFlags;
}

const FLAGS_CACHE_KEY = "bcq:flags";

function readCachedFlags(): { readonly flags: FeatureFlags; readonly cached: boolean } {
  try {
    const raw = window.localStorage.getItem(FLAGS_CACHE_KEY);
    if (!raw) return { flags: {}, cached: false };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { flags: {}, cached: false };
    }
    const flags: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") flags[k] = v;
    }
    return { flags, cached: true };
  } catch {
    return { flags: {}, cached: false };
  }
}

function writeCachedFlags(flags: FeatureFlags): void {
  try {
    window.localStorage.setItem(FLAGS_CACHE_KEY, JSON.stringify(flags));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/** Loads /api/v1/config, seeding from cached flags to prevent bottom-nav pop-in on reload. */
function useFlags(): { readonly flags: FeatureFlags; readonly loaded: boolean } {
  const [state, setState] = useState<{ flags: FeatureFlags; loaded: boolean }>(() => {
    const { flags, cached } = readCachedFlags();
    return { flags, loaded: cached };
  });
  useEffect(() => {
    let cancelled = false;
    apiFetch<ConfigResponse>("/config", { skipAuth: true })
      .then((config) => {
        const nextFlags = config.flags ?? {};
        writeCachedFlags(nextFlags);
        if (!cancelled) setState({ flags: nextFlags, loaded: true });
      })
      .catch(() => {
        if (!cancelled) setState((prev) => ({ flags: prev.flags, loaded: true }));
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

export function AppRoot() {
  const auth = useAuthState();
  const { flags, loaded: flagsLoaded } = useFlags();
  const canLoadViewer = !auth.enabled || (auth.isLoaded && auth.isSignedIn);
  const sessionKey = !auth.enabled
    ? "dev"
    : !auth.isLoaded
      ? "loading"
      : auth.isSignedIn
        ? (auth.sessionId ?? "signed-in")
        : "signed-out";
  return (
    <AppRootSession
      key={sessionKey}
      flags={flags}
      flagsLoaded={flagsLoaded}
      canLoadViewer={canLoadViewer}
      viewerLoaded={!canLoadViewer && auth.isLoaded}
    />
  );
}

function AppRootSession({
  flags,
  flagsLoaded,
  canLoadViewer,
  viewerLoaded,
}: {
  readonly flags: FeatureFlags;
  readonly flagsLoaded: boolean;
  readonly canLoadViewer: boolean;
  readonly viewerLoaded: boolean;
}) {
  const path = useCurrentPath();
  const [reconnections, setReconnections] = useState(0);
  const [inboxUnread, setInboxUnread] = useState(0);
  const [viewer, setViewer] = useState<{
    isAdmin: boolean;
    isCaptain: boolean;
    isSignedIn: boolean;
    loaded: boolean;
  }>({
    isAdmin: false,
    isCaptain: false,
    isSignedIn: false,
    loaded: viewerLoaded,
  });
  const Page = resolveRoute(path)?.route.component;
  const { isSignedIn } = viewer;

  useEffect(() => {
    const refresh = () => {
      setReconnections((count) => count + 1);
    };
    window.addEventListener("online", refresh);
    return () => {
      window.removeEventListener("online", refresh);
    };
  }, []);

  useEffect(() => {
    if (!canLoadViewer) return;
    const controller = new AbortController();
    apiFetch<{ role?: string; status?: string; seriesIds?: unknown[] }>("/me", {
      signal: controller.signal,
      redirectOnUnauthorized: false,
    })
      .then((me) => {
        if (!controller.signal.aborted) {
          setViewer({
            isAdmin: me.role === "admin" && me.status === "active",
            isCaptain:
              Array.isArray(me.seriesIds) && me.seriesIds.length > 0 && me.status === "active",
            isSignedIn: true,
            loaded: true,
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setViewer({ isAdmin: false, isCaptain: false, isSignedIn: false, loaded: true });
          setInboxUnread(0);
        }
      });
    return () => {
      controller.abort();
    };
  }, [canLoadViewer, path, reconnections]);

  useEffect(() => {
    if (isSignedIn && peekJoinRsvpIntent()) {
      void completeJoinRsvpIntent();
    }
  }, [isSignedIn]);

  useEffect(() => {
    if (!isSignedIn || flags.inbox !== true) return;
    const controller = new AbortController();
    let updatedByInbox = false;
    const unsubscribe = subscribeInboxUnread((count) => {
      updatedByInbox = true;
      setInboxUnread(count);
    });
    fetchNotifications(controller.signal, { redirectOnUnauthorized: false })
      .then((page) => {
        if (!controller.signal.aborted && !updatedByInbox) setInboxUnread(page.unreadCount);
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [flags.inbox, isSignedIn, path, reconnections]);

  const badges =
    isSignedIn && flags.inbox === true && inboxUnread > 0 ? { inbox: inboxUnread } : {};

  return (
    <FeatureFlagsProvider flags={flags} loaded={flagsLoaded}>
      <ToastProvider>
        <AppShell
          path={path}
          badges={badges}
          isAdmin={viewer.isAdmin}
          isCaptain={viewer.isCaptain}
          isSignedIn={isSignedIn}
        >
          {Page ? (
            <Suspense fallback={<Skeleton label="Loading" />}>
              <Page />
            </Suspense>
          ) : path === "/admin" ? (
            viewer.loaded ? (
              <AdminIndex isAdmin={viewer.isAdmin} />
            ) : (
              <Skeleton label="Loading admin" />
            )
          ) : (
            <EmptyState title="Nothing here yet">
              This page isn&apos;t available. Use the menu below to find what you need.
            </EmptyState>
          )}
        </AppShell>
      </ToastProvider>
    </FeatureFlagsProvider>
  );
}
