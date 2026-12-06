import { lazy } from "react";
import type { AppRoute } from "../../registry";
const AdminBalances = lazy(() =>
  import("./AdminBalances").then((m) => ({ default: m.AdminBalances })),
);
const AdminClubFees = lazy(() =>
  import("./AdminClubFees").then((m) => ({ default: m.AdminClubFees })),
);
const AdminMemberLedger = lazy(() =>
  import("./AdminMemberLedger").then((m) => ({ default: m.AdminMemberLedger })),
);

const routes: readonly AppRoute[] = [
  { path: "/admin/money", component: AdminBalances },
  { path: "/admin/money/club-fees", component: AdminClubFees },
  { path: "/admin/money/members/:id", component: AdminMemberLedger },
];
export default routes;
