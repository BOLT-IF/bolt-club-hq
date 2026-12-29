import { useEffect, useState } from "react";

import { apiFetch } from "../api/client";
import { detectInstallContext } from "../components/install/platform";
import { BottomSheet } from "../components/ui/BottomSheet";
import { GroupedList } from "../components/ui/GroupedList";
import { useFeatureFlags } from "../lib/flags";
import { NavIcon } from "./icons";
import { moreMenu, visibleNavItems } from "./navigation";

export function MoreSheet({
  open,
  isAdmin,
  isSignedIn = false,
  onClose,
}: {
  readonly open: boolean;
  readonly isAdmin: boolean;
  readonly isSignedIn?: boolean;
  readonly onClose: () => void;
}) {
  const flags = useFeatureFlags();
  const { standalone } = detectInstallContext();
  const [hasCaptainSeries, setHasCaptainSeries] = useState(false);
  const items = visibleNavItems(moreMenu, flags, isAdmin, { standalone, isSignedIn });
  const mainItems = items.filter((item) => item.id !== "sign-out");
  const signOutItem = items.find((item) => item.id === "sign-out");

  useEffect(() => {
    if (!open || !isSignedIn || isAdmin || !flags.events) return;
    const ctrl = new AbortController();
    apiFetch<{ series?: unknown[] }>("/series", {
      signal: ctrl.signal,
      redirectOnUnauthorized: false,
    })
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setHasCaptainSeries(Array.isArray(res.series) && res.series.length > 0);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setHasCaptainSeries(false);
        }
      });
    return () => {
      ctrl.abort();
    };
  }, [open, isSignedIn, isAdmin, flags.events]);

  return (
    <BottomSheet open={open} title="More" onClose={onClose}>
      <div className="bcq-more-groups">
        <GroupedList.Section>
          {mainItems.map((item) => (
            <GroupedList.Row
              key={item.id}
              href={item.path}
              label={item.label}
              icon={item.icon ? <NavIcon name={item.icon} /> : undefined}
              iconTone={item.id === "admin" ? "amber" : "neutral"}
              onClick={onClose}
            />
          ))}
          {!isAdmin && isSignedIn && flags.events && hasCaptainSeries ? (
            <GroupedList.Row
              key="my-series"
              href="/my-series"
              label="My Series"
              icon={<NavIcon name="events" />}
              iconTone="amber"
              onClick={onClose}
            />
          ) : null}
        </GroupedList.Section>
        {signOutItem ? (
          <GroupedList.Section>
            <GroupedList.Row
              href={signOutItem.path}
              label={signOutItem.label}
              icon={signOutItem.icon ? <NavIcon name={signOutItem.icon} /> : undefined}
              iconTone="danger"
              chevron={false}
              danger
              onClick={onClose}
            />
          </GroupedList.Section>
        ) : null}
      </div>
    </BottomSheet>
  );
}
