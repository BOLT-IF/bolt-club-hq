import { registerSlot } from "../../routes/events/slots";
import { OrganizerToolsHub } from "./hub";

// Imported once from src/app/routes/events/routes.tsx, which the route registry loads eagerly.
registerSlot("OrganizerToolsSlot", OrganizerToolsHub);
