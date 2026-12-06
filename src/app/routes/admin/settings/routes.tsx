import { lazy } from "react";
import type { AppRoute } from "../../registry";
const SettingsPage = lazy(() => import("./SettingsPage"));

const route: AppRoute = { path: "/admin/settings", component: SettingsPage };
export default route;
