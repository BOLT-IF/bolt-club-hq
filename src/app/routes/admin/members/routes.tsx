import { lazy } from "react";
import type { AppRoute } from "../../registry";
const AdminMembers = lazy(() =>
  import("./AdminMembers").then((m) => ({ default: m.AdminMembers })),
);

const route: AppRoute = { path: "/admin/members", component: AdminMembers };
export default route;
