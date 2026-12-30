import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { ClerkProvider, getToken as clerkGetToken, useAuth } from "@clerk/react";

import { configureApiClient } from "../api/client";

export interface AuthState {
  readonly enabled: boolean;
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly sessionId?: string | null;
}

export const AuthStateContext = createContext<AuthState>({
  enabled: false,
  isLoaded: true,
  isSignedIn: false,
});

/** Bound how long API calls wait for Clerk JS to load (e.g. slow/blocked iOS PWA). */
const TOKEN_TIMEOUT_MS = 2500;

/** Whether Clerk is configured. False in dev, CI and e2e builds without the key. */
export function useAuthEnabled(): boolean {
  return useContext(AuthStateContext).enabled;
}

/** Exposes Clerk readiness and sign-in state without requiring ClerkProvider in tests/dev. */
export function useAuthState(): AuthState {
  return useContext(AuthStateContext);
}

/** The Clerk publishable key is `pk_test_…` or `pk_live_…`; anything else counts as unset. */
export function validPublishableKey(key: string | undefined): string | null {
  const trimmed = key?.trim();
  return trimmed && /^pk_(test|live)_/.test(trimmed) ? trimmed : null;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => {
      resolve(fallback);
    }, ms);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(fallback);
      });
  });
}

function ClerkApiBridge() {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const authRef = useRef({ isLoaded, isSignedIn, getToken });

  useEffect(() => {
    authRef.current = { isLoaded, isSignedIn, getToken };
  }, [isLoaded, isSignedIn, getToken]);

  useEffect(() => {
    configureApiClient({
      getToken: () => {
        const current = authRef.current;
        if (current.isLoaded && !current.isSignedIn) return Promise.resolve(null);
        const raw = current.isLoaded ? current.getToken() : clerkGetToken();
        return withTimeout(raw, TOKEN_TIMEOUT_MS, null);
      },
    });
    return () => {
      configureApiClient({});
    };
  }, []);

  return null;
}

function ClerkStateProvider({ children }: { readonly children: ReactNode }) {
  const { isLoaded, isSignedIn, sessionId } = useAuth();
  return (
    <AuthStateContext.Provider
      value={{
        enabled: true,
        isLoaded,
        isSignedIn: Boolean(isSignedIn),
        sessionId: sessionId ?? null,
      }}
    >
      {children}
    </AuthStateContext.Provider>
  );
}

/**
 * Wraps the app in Clerk and points `apiFetch` at the Clerk session token. The key comes
 * from `VITE_CLERK_PUBLISHABLE_KEY` at build time. Without a valid key nothing Clerk runs
 * and the app boots as signed out, so dev, CI and e2e builds never crash.
 */
export function AuthProvider({
  children,
  publishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined,
}: {
  readonly children: ReactNode;
  readonly publishableKey?: string | undefined;
}) {
  const key = validPublishableKey(publishableKey);
  if (!key) {
    return (
      <AuthStateContext.Provider value={{ enabled: false, isLoaded: true, isSignedIn: false }}>
        {children}
      </AuthStateContext.Provider>
    );
  }
  return (
    <ClerkProvider publishableKey={key} afterSignOutUrl="/">
      <ClerkApiBridge />
      <ClerkStateProvider>{children}</ClerkStateProvider>
    </ClerkProvider>
  );
}
