import { lazy } from "react";
import type { AppRoute } from "../../registry";
const MySeriesPage = lazy(() =>
  import("./MySeriesPage").then((m) => ({ default: m.MySeriesPage })),
);
const SeriesInvitedPage = lazy(() =>
  import("./SeriesInvitedPage").then((m) => ({ default: m.SeriesInvitedPage })),
);
const SeriesPage = lazy(() => import("./SeriesPage").then((m) => ({ default: m.SeriesPage })));
const TermPage = lazy(() => import("./TermPage").then((m) => ({ default: m.TermPage })));
const TermsPage = lazy(() => import("./TermsPage").then((m) => ({ default: m.TermsPage })));

const routes: AppRoute[] = [
  { path: "/admin/terms", component: TermsPage },
  { path: "/admin/terms/:id", component: TermPage },
  { path: "/admin/terms/series/:id", component: SeriesPage },
  { path: "/my-series", component: MySeriesPage },
  { path: "/series/:id/invited", component: SeriesInvitedPage },
];
export default routes;
