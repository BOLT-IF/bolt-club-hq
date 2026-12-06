import { lazy } from "react";
import type { AppRoute } from "../../registry";
const SeriesPage = lazy(() => import("./SeriesPage").then((m) => ({ default: m.SeriesPage })));
const TermPage = lazy(() => import("./TermPage").then((m) => ({ default: m.TermPage })));
const TermsPage = lazy(() => import("./TermsPage").then((m) => ({ default: m.TermsPage })));

const routes: AppRoute[] = [
  { path: "/admin/terms", component: TermsPage },
  { path: "/admin/terms/:id", component: TermPage },
  { path: "/admin/terms/series/:id", component: SeriesPage },
];
export default routes;
