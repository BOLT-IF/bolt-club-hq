import { lazy } from "react";
import type { AppRoute } from "../../registry";
const AdminApprovals = lazy(() =>
  import("./AdminApprovals").then((m) => ({ default: m.AdminApprovals })),
);

const route: AppRoute = { path: "/admin/approvals", component: AdminApprovals };
export default route;
