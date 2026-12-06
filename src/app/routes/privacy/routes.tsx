import { lazy } from "react";
import type { AppRoute } from "../registry";
const PrivacyPage = lazy(() => import("./PrivacyPage").then((m) => ({ default: m.PrivacyPage })));

const route: AppRoute = { path: "/privacy", component: PrivacyPage };
export default route;
