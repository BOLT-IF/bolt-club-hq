import { lazy } from "react";
import type { AppRoute } from "../../../../registry";

const BulkReceiptsPage = lazy(() =>
  import("./BulkReceiptsPage").then((m) => ({ default: m.BulkReceiptsPage })),
);

const route: AppRoute = { path: "/admin/money/receipts/bulk", component: BulkReceiptsPage };
export default route;
