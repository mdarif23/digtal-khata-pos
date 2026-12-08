ALTER TABLE "sslcommerz_payout_imports"
  ADD COLUMN "provider" varchar(16) NOT NULL DEFAULT 'sslcommerz',
  ADD CONSTRAINT "payout_imports_provider_check" CHECK ("provider" IN ('sslcommerz', 'steadfast')),
  DROP CONSTRAINT "sslcommerz_payout_imports_business_id_kind_fingerprint_key",
  ADD UNIQUE ("business_id", "provider", "kind", "fingerprint");
--> statement-breakpoint
ALTER TABLE "sslcommerz_payouts"
  ADD COLUMN "provider" varchar(16) NOT NULL DEFAULT 'sslcommerz',
  ADD CONSTRAINT "payouts_provider_check" CHECK ("provider" IN ('sslcommerz', 'steadfast')),
  DROP CONSTRAINT "sslcommerz_payouts_business_id_reference_key",
  ADD UNIQUE ("business_id", "provider", "reference");
--> statement-breakpoint
DROP INDEX "sslcommerz_payouts_list_idx";
--> statement-breakpoint
CREATE INDEX "sslcommerz_payouts_list_idx" ON "sslcommerz_payouts" ("business_id", "provider", "updated_at" DESC, "id" DESC);
--> statement-breakpoint
ALTER TABLE "sslcommerz_settlement_lines"
  DROP CONSTRAINT "sslcommerz_settlement_lines_match_status_check",
  ADD CONSTRAINT "sslcommerz_settlement_lines_match_status_check" CHECK ("match_status" IN (
    'matched', 'reported_fee', 'reported_adjustment', 'missing', 'amount_mismatch', 'ambiguous', 'duplicate',
    'order_not_delivered', 'already_collected'
  ));
--> statement-breakpoint
ALTER TABLE "sale_payments"
  DROP CONSTRAINT "sale_payments_method_valid",
  ADD CONSTRAINT "sale_payments_method_valid" CHECK ("payment_method" IN (
    'cash', 'bangla_qr', 'card', 'store_credit', 'loyalty_points', 'gift_card', 'sslcommerz', 'woocommerce', 'steadfast'
  ));
--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_steadfast_payout_source_uq"
  ON "journal_entries" ("business_id", "source_type", "source_id")
  WHERE "source_type" IN ('steadfast_payout', 'steadfast_payout_deposit') AND "source_id" IS NOT NULL;
--> statement-breakpoint
INSERT INTO "chart_of_accounts" ("business_id", "code", "name", "type", "normal_balance", "is_system", "is_cash")
SELECT "id", '1048-SFC', 'Steadfast COD Clearing', 'asset', 'debit', true, false
FROM "businesses"
WHERE "ledger_activated_at" IS NOT NULL
ON CONFLICT ("business_id", "code") DO NOTHING;
