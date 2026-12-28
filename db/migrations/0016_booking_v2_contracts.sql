ALTER TABLE "event" ADD COLUMN "booking_policy" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "event" ADD CONSTRAINT "event_booking_policy_check" CHECK ("event"."booking_policy" IN ('legacy', 'v2'));--> statement-breakpoint
ALTER TABLE "rsvp" ADD COLUMN "first_late_cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "rsvp" ADD COLUMN "offer_id" text;--> statement-breakpoint
ALTER TABLE "rsvp" ADD COLUMN "active_charge_entry_id" text REFERENCES "ledger_entry"("id");--> statement-breakpoint
ALTER TABLE "rsvp" ADD COLUMN "active_charge_reused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "guest" ADD COLUMN "first_late_cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "guest" ADD COLUMN "offer_id" text;--> statement-breakpoint
ALTER TABLE "guest" ADD COLUMN "active_charge_entry_id" text REFERENCES "ledger_entry"("id");--> statement-breakpoint
CREATE TABLE "booking_action" (
	"id" text PRIMARY KEY NOT NULL,
	"idempotency_key" text NOT NULL,
	"actor_id" text NOT NULL REFERENCES "member"("id"),
	"event_id" text NOT NULL REFERENCES "event"("id"),
	"action" text NOT NULL,
	"request_hash" text NOT NULL,
	"status_code" integer NOT NULL,
	"response_json" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "booking_action_unique_key" UNIQUE ("idempotency_key", "actor_id", "event_id", "action")
);--> statement-breakpoint
CREATE INDEX "booking_action_event_created_idx" ON "booking_action" USING btree ("event_id", "created_at");
