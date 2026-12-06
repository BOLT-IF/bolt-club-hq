import type { AppRoute } from "../registry";
import { lazy } from "react";
const AdminPollsPage = lazy(() =>
  import("./AdminPollsPage").then((m) => ({ default: m.AdminPollsPage })),
);
const PollDetailPage = lazy(() =>
  import("./PollDetailPage").then((m) => ({ default: m.PollDetailPage })),
);
const PollListPage = lazy(() =>
  import("./PollListPage").then((m) => ({ default: m.PollListPage })),
);

// /admin/polls lives here (not in routes/admin/) because S9.1 Owns src/app/routes/polls/.
const routes: AppRoute[] = [
  { path: "/polls", component: PollListPage },
  { path: "/polls/:id", component: PollDetailPage },
  { path: "/admin/polls", component: AdminPollsPage },
];
export default routes;
