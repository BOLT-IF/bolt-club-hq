import { lazy } from "react";
import type { AppRoute } from "../../registry";
const AdminReminders = lazy(() =>
  import("./AdminReminders").then((m) => ({ default: m.AdminReminders })),
);

const route: AppRoute = { path: "/admin/reminders", component: AdminReminders };
export default route;
