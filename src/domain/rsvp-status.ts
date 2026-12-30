export const RSVP_STATUSES = [
  "requested",
  "confirmed",
  "waitlisted",
  "offered",
  "cancelled",
  "late_cancelled",
  "declined",
] as const;
export type RsvpStatus = (typeof RSVP_STATUSES)[number];
