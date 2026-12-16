import { lazy } from "react";
import type { AppRoute } from "../../registry";
const BulkPage = lazy(() => import("./BulkPage").then((m) => ({ default: m.BulkPage })));

const route: AppRoute = { path: "/admin/bulk", component: BulkPage };
export default route;
