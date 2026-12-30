import { useEffect, useState } from "react";
import { useClerk } from "@clerk/react";

import { takeIntent } from "../../auth/intent";
import { logout } from "../../auth/logout";
import { useAuthEnabled } from "../../auth/AuthProvider";
import { clearRememberedPayer } from "../../components/receipts/rememberedPayer";
import { EmptyState, ErrorState, Skeleton } from "../../components/ui/States";
import { navigate } from "../../lib/navigate";
import { clearAppCaches } from "../../../sw/client";
import { clearJoinRsvpIntent } from "../join/joinIntent";

async function clearCachesSafely(): Promise<void> {
  // Always wipe remembered receipt payer details and pending intents/notices on sign-out,
  // even without SW/Cache API support, so the next user on a shared phone never inherits them.
  clearRememberedPayer();
  clearJoinRsvpIntent();
  takeIntent();
  try {
    window.sessionStorage.removeItem("bcq.signin-bounce");
    window.sessionStorage.removeItem("bcq:events-notice");
  } catch {
    // Ignore storage access errors in private mode.
  }
  // No service worker support (or none registered yet): nothing to clear.
  if (!("serviceWorker" in navigator) && !("caches" in window)) return;
  await clearAppCaches();
}

function SigningOut() {
  const clerk = useClerk();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    logout({
      signOut: async () => {
        // Unsubscribe while the Clerk session token is still valid (best effort, lazy-loaded to keep push-client out of the main chunk).
        await import("../../../sw/push-client")
          .then((m) => m.unsubscribePush())
          .catch(() => undefined);
        await clerk.signOut();
      },
      clearCaches: clearCachesSafely,
      navigate: (path) => {
        navigate(path, { replace: true });
      },
    }).catch(() => {
      if (live) setFailed(true);
    });
    return () => {
      live = false;
    };
  }, [clerk]);

  return failed ? (
    <ErrorState title="Couldn't sign you out">
      Check your connection and try again. Saved data on this phone has been cleared.
    </ErrorState>
  ) : (
    <Skeleton lines={1} label="Signing out" />
  );
}

export function SignOutPage() {
  if (!useAuthEnabled()) return <EmptyState title="You're not signed in" />;
  return <SigningOut />;
}
