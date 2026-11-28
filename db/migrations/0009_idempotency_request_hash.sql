ALTER TABLE "idempotency_record" ADD COLUMN "request_hash" text;--> statement-breakpoint
ALTER TABLE "idempotency_record" DROP COLUMN "response_hash";