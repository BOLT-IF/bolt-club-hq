CREATE TYPE "public"."receipt_period_kind" AS ENUM('term', 'club_year', 'calendar_year');--> statement-breakpoint
CREATE TYPE "public"."receipt_status" AS ENUM('active', 'replaced', 'voided');--> statement-breakpoint
CREATE TABLE "receipt" (
	"id" text PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"member_id" text NOT NULL,
	"period_kind" "receipt_period_kind" NOT NULL,
	"period_key" text NOT NULL,
	"period_label" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"issued_by" text NOT NULL,
	"status" "receipt_status" DEFAULT 'active' NOT NULL,
	"replaces_receipt_id" text,
	"status_changed_at" timestamp with time zone,
	"status_changed_by" text,
	"void_reason" text,
	"review_ack_hash" text,
	"review_ack_at" timestamp with time zone,
	"review_ack_by" text,
	"payer_name" text NOT NULL,
	"payer_address" text,
	"personnummer" text,
	"recipient_snapshot" jsonb NOT NULL,
	"lines" jsonb NOT NULL,
	"total_sek" integer NOT NULL,
	"layout_version" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	CONSTRAINT "receipt_number_unique" UNIQUE("number"),
	CONSTRAINT "receipt_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "receipt_total_positive" CHECK ("receipt"."total_sek" > 0)
);
--> statement-breakpoint
CREATE TABLE "receipt_entry" (
	"receipt_id" text NOT NULL,
	"ledger_entry_id" text NOT NULL,
	"amount_sek" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "receipt_entry_receipt_id_ledger_entry_id_pk" PRIMARY KEY("receipt_id","ledger_entry_id"),
	CONSTRAINT "receipt_entry_amount_positive" CHECK ("receipt_entry"."amount_sek" > 0)
);
--> statement-breakpoint
CREATE TABLE "receipt_number_seq" (
	"year" integer PRIMARY KEY NOT NULL,
	"last_seq" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "club_settings" ADD COLUMN "receipt_org_name" text DEFAULT 'BOLT Idrottsförening' NOT NULL;--> statement-breakpoint
ALTER TABLE "club_settings" ADD COLUMN "receipt_org_nr" text DEFAULT '802552-8749' NOT NULL;--> statement-breakpoint
ALTER TABLE "club_settings" ADD COLUMN "receipt_address_line1" text DEFAULT 'Krögers Promenad 1' NOT NULL;--> statement-breakpoint
ALTER TABLE "club_settings" ADD COLUMN "receipt_address_line2" text DEFAULT 'Sollentuna 191 37' NOT NULL;--> statement-breakpoint
ALTER TABLE "club_settings" ADD COLUMN "receipt_email" text DEFAULT 'styrelsen.boltif@gmail.com' NOT NULL;--> statement-breakpoint
ALTER TABLE "club_settings" ADD COLUMN "receipt_reference" text DEFAULT 'Ashok Bommisetti' NOT NULL;--> statement-breakpoint
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_member_id_member_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_issued_by_member_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_replaces_receipt_id_receipt_id_fk" FOREIGN KEY ("replaces_receipt_id") REFERENCES "public"."receipt"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_status_changed_by_member_id_fk" FOREIGN KEY ("status_changed_by") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_review_ack_by_member_id_fk" FOREIGN KEY ("review_ack_by") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_entry" ADD CONSTRAINT "receipt_entry_receipt_id_receipt_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."receipt"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_entry" ADD CONSTRAINT "receipt_entry_ledger_entry_id_ledger_entry_id_fk" FOREIGN KEY ("ledger_entry_id") REFERENCES "public"."ledger_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipt_member_idx" ON "receipt" USING btree ("member_id","issued_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_entry_one_active" ON "receipt_entry" USING btree ("ledger_entry_id") WHERE "receipt_entry"."active";