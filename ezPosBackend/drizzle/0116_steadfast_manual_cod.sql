ALTER TABLE "sslcommerz_settlement_lines"
  ADD COLUMN "steadfast_manual_collections" jsonb,
  ADD CONSTRAINT "settlement_lines_id_business_uq" UNIQUE ("id", "business_id"),
  DROP CONSTRAINT "sslcommerz_settlement_lines_match_status_check",
  ADD CONSTRAINT "sslcommerz_settlement_lines_match_status_check" CHECK ("match_status" IN (
    'matched', 'reported_fee', 'reported_adjustment', 'missing', 'amount_mismatch', 'ambiguous', 'duplicate',
    'order_not_delivered', 'already_collected', 'unverified_collection'
  ));
--> statement-breakpoint
ALTER TABLE "sale_payments"
  ADD COLUMN "steadfast_reconciled_line_id" integer,
  ADD CONSTRAINT "sale_payments_steadfast_reconciled_line_fk"
    FOREIGN KEY ("steadfast_reconciled_line_id", "business_id") REFERENCES "sslcommerz_settlement_lines" ("id", "business_id");
--> statement-breakpoint
DROP INDEX "journal_entries_steadfast_payout_source_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_steadfast_payout_source_uq"
  ON "journal_entries" ("business_id", "source_type", "source_id")
  WHERE "source_type" IN ('steadfast_payout', 'steadfast_payout_deposit', 'steadfast_payout_reclassification') AND "source_id" IS NOT NULL;
