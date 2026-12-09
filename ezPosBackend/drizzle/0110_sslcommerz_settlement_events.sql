ALTER TABLE "sslcommerz_settlement_lines"
  ALTER COLUMN "kind" TYPE varchar(24),
  ADD COLUMN "related_reference" varchar(120),
  ADD COLUMN "related_payment_key" varchar(80),
  DROP CONSTRAINT "sslcommerz_settlement_lines_kind_check",
  DROP CONSTRAINT "sslcommerz_settlement_lines_match_status_check",
  ADD CONSTRAINT "sslcommerz_settlement_lines_kind_check" CHECK ("kind" IN (
    'payment', 'refund', 'fee', 'adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal'
  )),
  ADD CONSTRAINT "sslcommerz_settlement_lines_match_status_check" CHECK ("match_status" IN (
    'matched', 'reported_fee', 'reported_adjustment', 'missing', 'amount_mismatch', 'ambiguous', 'duplicate'
  )),
  ADD CONSTRAINT "sslcommerz_settlement_lines_event_details_check" CHECK (
    ("kind" NOT IN ('chargeback', 'chargeback_reversal') OR "related_reference" IS NOT NULL)
    AND ("kind" NOT IN ('adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal') OR "gross_poisha" > 0)
  );
--> statement-breakpoint
CREATE UNIQUE INDEX "sslcommerz_settlement_lines_provider_event_uq"
  ON "sslcommerz_settlement_lines" ("business_id", "kind", "reference")
  WHERE "kind" IN ('adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal');
--> statement-breakpoint
CREATE INDEX "sslcommerz_settlement_lines_related_payment_idx"
  ON "sslcommerz_settlement_lines" ("business_id", "related_payment_key") WHERE "related_payment_key" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "sslcommerz_settlement_lines_chargeback_reversal_idx"
  ON "sslcommerz_settlement_lines" ("business_id", "related_reference") WHERE "kind" = 'chargeback_reversal';
--> statement-breakpoint
INSERT INTO "chart_of_accounts" ("business_id", "code", "name", "type", "normal_balance", "is_system", "is_cash")
SELECT b."id", accounts.code, accounts.name, accounts.account_type::finance_account_type, 'debit', true, false
FROM "businesses" b CROSS JOIN (VALUES
  ('1049-SSL', 'SSLCommerz Adjustment Suspense', 'asset'),
  ('5081-SSL', 'SSLCommerz Chargebacks', 'expense')
) AS accounts(code, name, account_type)
WHERE b."ledger_activated_at" IS NOT NULL
ON CONFLICT ("business_id", "code") DO NOTHING;
