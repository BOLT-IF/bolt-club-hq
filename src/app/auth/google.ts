import { detectInstallContext } from "../components/install/platform";

/**
 * Google sign-in visibility. PROVISIONAL: the S0.6 device spike has not run, so we do not
 * know whether Clerk's Google flow works inside the installed iOS app (WhatsApp opens links
 * in Safari, which has a separate login from the installed app). Until S0.6 says otherwise,
 * Google is hidden there and the screen leads with email code. This is the one place to
 * change: set it to false to show Google everywhere. See docs/DECISIONS.md (S1.1).
 */
export const GOOGLE_HIDDEN_IN_INSTALLED_IOS = false;

export interface ClientKind {
  readonly ios: boolean;
  /** Running as an installed app (home-screen icon), not a browser tab. */
  readonly standalone: boolean;
}

export function shouldShowGoogle(
  client: ClientKind,
  hiddenInInstalledIos: boolean = GOOGLE_HIDDEN_IN_INSTALLED_IOS,
): boolean {
  return !(hiddenInInstalledIos && client.ios && client.standalone);
}

/** Narrow view of {@link detectInstallContext}: the sign-in screen only needs iOS + standalone. */
export function detectClient(win: Pick<Window, "navigator" | "matchMedia"> = window): ClientKind {
  const { platform, standalone } = detectInstallContext(win);
  return { ios: platform === "ios", standalone };
}
