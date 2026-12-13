import "../../components/organizer/hub-register";
import "../../components/rsvp/register";
import "../../components/rsvp/postclose";
import "../../components/rsvp/claim";
import "../../components/share/register";
import type { AppRoute } from "../registry";
import { EventDetailPage } from "./EventDetailPage";
import { EventListPage } from "./EventListPage";

const routes: AppRoute[] = [
  { path: "/events", component: EventListPage },
  { path: "/events/:slug", component: EventDetailPage },
];
export default routes;
