import { lazy } from "react";
import type { AppRoute } from "../../registry";
const PassesPage = lazy(() => import("./PassesPage").then((m) => ({ default: m.PassesPage })));

const routes: readonly AppRoute[] = [
  { path: "/money/passes", component: PassesPage },
  { path: "/passes", component: PassesPage },
];
export default routes;
