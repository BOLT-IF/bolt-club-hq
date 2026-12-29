ALTER TABLE "rsvp" ADD CONSTRAINT "rsvp_id_event_member_unique" UNIQUE ("id", "event_id", "member_id");--> statement-breakpoint
ALTER TABLE "guest" ADD COLUMN "event_id" text;--> statement-breakpoint
ALTER TABLE "guest" ADD COLUMN "host_member_id" text;--> statement-breakpoint
UPDATE "guest" g
SET "event_id" = COALESCE(g."event_id", r."event_id"),
    "host_member_id" = COALESCE(g."host_member_id", r."member_id")
FROM "rsvp" r
WHERE g."rsvp_id" = r."id"
  AND (g."event_id" IS NULL OR g."host_member_id" IS NULL);--> statement-breakpoint
CREATE OR REPLACE FUNCTION guest_fill_event_and_host_from_rsvp() RETURNS trigger AS $$
BEGIN
  IF NEW.rsvp_id IS NOT NULL AND NEW.event_id IS NULL AND NEW.host_member_id IS NULL THEN
    SELECT r.event_id, r.member_id
      INTO NEW.event_id, NEW.host_member_id
      FROM rsvp r
     WHERE r.id = NEW.rsvp_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER guest_fill_event_and_host_trg
  BEFORE INSERT ON "guest"
  FOR EACH ROW EXECUTE FUNCTION guest_fill_event_and_host_from_rsvp();--> statement-breakpoint
ALTER TABLE "guest" ALTER COLUMN "event_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "guest" ALTER COLUMN "host_member_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "guest" ALTER COLUMN "rsvp_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "guest" ADD CONSTRAINT "guest_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest" ADD CONSTRAINT "guest_host_member_id_fk" FOREIGN KEY ("host_member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest" DROP CONSTRAINT "guest_rsvp_id_rsvp_id_fk";--> statement-breakpoint
ALTER TABLE "guest" ADD CONSTRAINT "guest_rsvp_event_host_fk" FOREIGN KEY ("rsvp_id", "event_id", "host_member_id") REFERENCES "public"."rsvp"("id", "event_id", "member_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "guest_event_status_idx" ON "guest" USING btree ("event_id", "status");--> statement-breakpoint
CREATE INDEX "guest_host_member_idx" ON "guest" USING btree ("host_member_id");
