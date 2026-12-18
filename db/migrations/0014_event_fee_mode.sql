ALTER TABLE "event" ADD COLUMN "adhoc_fee_mode" text DEFAULT 'per_person' NOT NULL;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "settled_share_sek" integer;--> statement-breakpoint
ALTER TABLE "event" ADD CONSTRAINT "event_adhoc_fee_mode_check" CHECK ("event"."adhoc_fee_mode" in ('per_person', 'total'));