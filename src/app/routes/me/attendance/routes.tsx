import { lazy } from "react";
import type { AppRoute } from "../../registry";
const AttendanceHistoryPage = lazy(() =>
  import("./AttendanceHistoryPage").then((m) => ({ default: m.AttendanceHistoryPage })),
);

const route: AppRoute = { path: "/history", component: AttendanceHistoryPage };
export default route;
