CREATE INDEX IF NOT EXISTS "ledger_entry_member_fifo_idx" ON "ledger_entry" USING btree ("member_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "club_fee_member_idx" ON "club_fee" USING btree ("member_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "receipt_replaces_unique" ON "receipt" USING btree ("replaces_receipt_id") WHERE "replaces_receipt_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_void_reason_required" CHECK ("status" <> 'voided' OR ("void_reason" IS NOT NULL AND btrim("void_reason") <> ''));--> statement-breakpoint
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_layout_version_positive" CHECK ("layout_version" >= 1);--> statement-breakpoint
ALTER TABLE "receipt_number_seq" ADD CONSTRAINT "receipt_number_seq_range" CHECK ("last_seq" BETWEEN 0 AND 9999);--> statement-breakpoint
-- Receipts are frozen at issue: forbid DELETE and forbid changing any snapshot column.
-- Only status transitions active -> replaced | voided (updating status_changed_* / void_reason)
-- and active -> active (updating review_ack_*) are allowed; terminal statuses never change.
CREATE OR REPLACE FUNCTION receipt_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'receipt is immutable: DELETE is not allowed' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.id, NEW.number, NEW.member_id, NEW.period_kind, NEW.period_key, NEW.period_label,
      NEW.issued_at, NEW.issued_by, NEW.replaces_receipt_id, NEW.payer_name, NEW.payer_address,
      NEW.personnummer, NEW.recipient_snapshot, NEW.lines, NEW.total_sek, NEW.layout_version,
      NEW.idempotency_key)
     IS DISTINCT FROM
     (OLD.id, OLD.number, OLD.member_id, OLD.period_kind, OLD.period_key, OLD.period_label,
      OLD.issued_at, OLD.issued_by, OLD.replaces_receipt_id, OLD.payer_name, OLD.payer_address,
      OLD.personnummer, OLD.recipient_snapshot, OLD.lines, OLD.total_sek, OLD.layout_version,
      OLD.idempotency_key) THEN
    RAISE EXCEPTION 'receipt is immutable: frozen columns cannot be updated' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'active' AND NEW.status = 'active'
     AND (NEW.status_changed_at, NEW.status_changed_by, NEW.void_reason)
         IS NOT DISTINCT FROM
         (OLD.status_changed_at, OLD.status_changed_by, OLD.void_reason) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'active' AND NEW.status IN ('replaced', 'voided')
     AND (NEW.review_ack_hash, NEW.review_ack_at, NEW.review_ack_by)
         IS NOT DISTINCT FROM
         (OLD.review_ack_hash, OLD.review_ack_at, OLD.review_ack_by) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'receipt is immutable: invalid status transition from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER receipt_immutable
  BEFORE UPDATE OR DELETE ON receipt
  FOR EACH ROW EXECUTE FUNCTION receipt_immutable();--> statement-breakpoint
-- receipt_entry links are append-only: forbid DELETE and allow only active true -> false.
CREATE OR REPLACE FUNCTION receipt_entry_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'receipt_entry is immutable: DELETE is not allowed' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.active = true AND NEW.active = false
     AND (NEW.receipt_id, NEW.ledger_entry_id, NEW.amount_sek)
         IS NOT DISTINCT FROM
         (OLD.receipt_id, OLD.ledger_entry_id, OLD.amount_sek) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'receipt_entry is immutable: only active true -> false is allowed' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER receipt_entry_immutable
  BEFORE UPDATE OR DELETE ON receipt_entry
  FOR EACH ROW EXECUTE FUNCTION receipt_entry_immutable();
