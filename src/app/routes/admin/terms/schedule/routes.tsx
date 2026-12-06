import { lazy } from "react";
import type { AppRoute } from "../../../registry";
const SchedulePage = lazy(() =>
  import("./SchedulePage").then((m) => ({ default: m.SchedulePage })),
);

const route: AppRoute = { path: "/admin/terms/series/:id/schedule", component: SchedulePage };
export default route;
