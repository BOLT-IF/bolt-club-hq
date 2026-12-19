import { lazy } from "react";
import type { AppRoute } from "../../../registry";

const AdminReceiptsPage = lazy(() =>
  import("./AdminReceiptsPage").then((m) => ({ default: m.AdminReceiptsPage })),
);

const route: AppRoute = { path: "/admin/money/receipts", component: AdminReceiptsPage };
export default route;
