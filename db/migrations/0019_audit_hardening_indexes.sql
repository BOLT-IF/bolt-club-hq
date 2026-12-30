CREATE INDEX "audit_log_at_id_idx" ON "audit_log" USING btree ("at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "notification_member_created_idx" ON "notification" USING btree ("member_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "outbound_push_due_idx" ON "outbound_push" USING btree ("not_before") WHERE "outbound_push"."status" in ('queued', 'deferred');
--> statement-breakpoint
-- Preserve existing import replays while removing email addresses from the stored snapshots.
UPDATE "idempotency_record"
SET "response_body" = jsonb_set(
  "response_body"::jsonb,
  '{results}',
  (
    SELECT jsonb_agg(result - 'email' ORDER BY position)
    FROM jsonb_array_elements("response_body"::jsonb->'results')
      WITH ORDINALITY AS rows(result, position)
  )
)::text
WHERE "route" = 'POST /api/v1/admin/members/import'
  AND "response_status" = 200
  AND CASE WHEN "response_body" IS JSON OBJECT
    THEN "response_body"::jsonb->'results' @@ '$.size() > 0'
    ELSE false
  END;
