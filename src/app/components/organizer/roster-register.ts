import { registerSlot } from "../../routes/events/slots";
import { OrganizerRosterPanel } from "./roster";

// Imported once from src/app/routes/events/routes.tsx, which the route registry loads eagerly.
registerSlot("OrganizerToolsSlot", OrganizerRosterPanel);
