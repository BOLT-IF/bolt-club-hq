import { lazy } from "react";
import type { AppRoute } from "../../registry";
const NewEventPage = lazy(() =>
  import("./NewEventPage").then((m) => ({ default: m.NewEventPage })),
);

const route: AppRoute = { path: "/events/new", component: NewEventPage };
export default route;
