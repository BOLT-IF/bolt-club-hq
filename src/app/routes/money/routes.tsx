import { lazy } from "react";
import type { AppRoute } from "../registry";
const MoneyPage = lazy(() => import("./MoneyPage").then((m) => ({ default: m.MoneyPage })));

const route: AppRoute = { path: "/money", component: MoneyPage };
export default route;
