import { lazy } from "react";
import type { AppRoute } from "../../registry";

const ReceiptsPage = lazy(() =>
  import("./ReceiptsPage").then((m) => ({ default: m.ReceiptsPage })),
);

const route: AppRoute = { path: "/money/receipts", component: ReceiptsPage };
export default route;
