-- F-I1-007: one RSVP per member per event, enforced at the database level.
-- The event-row FOR UPDATE lock in rsvp/model.ts already guarantees this for
-- every write path (proven by the 20-way concurrent duplicate-PUT probe), so
-- no data cleanup is expected; the DO block below fails loudly with guidance
-- if any historical duplicates exist, instead of a bare unique-violation.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM rsvp GROUP BY event_id, member_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'rsvp has duplicate (event_id, member_id) rows: resolve them before applying 0010_rsvp_unique_index (keep the active-status row, cancel the rest)';
  END IF;
END
$$;
--> statement-breakpoint
CREATE UNIQUE INDEX "rsvp_event_member_unique" ON "rsvp" USING btree ("event_id","member_id");
