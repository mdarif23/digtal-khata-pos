ALTER TABLE "sync_conflicts"
  DROP CONSTRAINT "sync_conflicts_status_check",
  ADD CONSTRAINT "sync_conflicts_status_check" CHECK (
    "status" IN ('open', 'awaiting_fee_settlement', 'resolved_discarded', 'resolved_applied')
  );
--> statement-breakpoint
DROP INDEX "sync_conflicts_open_idx";
--> statement-breakpoint
CREATE INDEX "sync_conflicts_open_idx" ON "sync_conflicts" ("business_id", "status")
  WHERE "status" IN ('open', 'awaiting_fee_settlement');
