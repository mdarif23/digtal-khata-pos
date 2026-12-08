ALTER TABLE "sslcommerz_settlement_lines"
  ADD COLUMN "steadfast_unexpected_cod" boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT "sslcommerz_settlement_lines_kind_check",
  ADD CONSTRAINT "sslcommerz_settlement_lines_kind_check" CHECK ("kind" IN (
    'payment', 'refund', 'fee', 'return_fee', 'adjustment_debit', 'adjustment_credit',
    'chargeback', 'chargeback_reversal', 'balance_offset'
  )),
  ADD CONSTRAINT "steadfast_return_fee_details_check" CHECK (
    "kind" <> 'return_fee' OR ("gross_poisha" = 0 AND "fee_poisha" > 0 AND "related_reference" IS NOT NULL)
  );
--> statement-breakpoint
ALTER TABLE "sale_shipments" ADD COLUMN "return_shipping_cost" numeric(10, 2) NOT NULL DEFAULT 0;
--> statement-breakpoint
INSERT INTO "chart_of_accounts" ("business_id", "code", "name", "type", "normal_balance", "is_system", "is_cash")
SELECT "id", '2086-SFC', 'Steadfast Customer Refunds Payable', 'liability', 'credit', true, false
FROM "businesses" WHERE "ledger_activated_at" IS NOT NULL
ON CONFLICT ("business_id", "code") DO NOTHING;
