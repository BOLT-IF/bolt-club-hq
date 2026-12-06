import { lazy } from "react";
import type { AppRoute } from "../../registry";
const AdminAudit = lazy(() => import("./AdminAudit").then((m) => ({ default: m.AdminAudit })));

const route: AppRoute = { path: "/admin/audit", component: AdminAudit };
export default route;
