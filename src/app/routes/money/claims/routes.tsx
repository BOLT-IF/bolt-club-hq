import { lazy } from "react";
import type { AppRoute } from "../../registry";
const MemberClaimsPage = lazy(() =>
  import("./MemberClaimsPage").then((m) => ({ default: m.MemberClaimsPage })),
);

const route: AppRoute = { path: "/money/claims", component: MemberClaimsPage };
export default route;
