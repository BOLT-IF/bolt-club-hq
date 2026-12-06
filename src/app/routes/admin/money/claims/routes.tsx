import { lazy } from "react";
import type { AppRoute } from "../../../registry";
const AdminClaimsPage = lazy(() =>
  import("./AdminClaimsPage").then((m) => ({ default: m.AdminClaimsPage })),
);

const route: AppRoute = { path: "/admin/money/claims", component: AdminClaimsPage };
export default route;
