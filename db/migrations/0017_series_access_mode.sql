ALTER TABLE "series" ADD COLUMN "access_mode" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "series" ADD CONSTRAINT "series_access_mode_check" CHECK ("series"."access_mode" IN ('open', 'restricted'));--> statement-breakpoint
CREATE TABLE "series_invited_member" (
	"series_id" text NOT NULL REFERENCES "series"("id") ON DELETE CASCADE,
	"member_id" text NOT NULL REFERENCES "member"("id") ON DELETE CASCADE,
	"invited_by" text REFERENCES "member"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "series_invited_member_series_id_member_id_pk" PRIMARY KEY ("series_id", "member_id")
);--> statement-breakpoint
CREATE INDEX "series_invited_member_member_idx" ON "series_invited_member" USING btree ("member_id");
