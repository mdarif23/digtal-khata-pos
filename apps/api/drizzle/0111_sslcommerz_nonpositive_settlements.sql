ALTER TABLE "sslcommerz_payouts"
  ADD COLUMN "non_bank_disposition" varchar(16),
  ADD COLUMN "settlement_date" date,
  ADD COLUMN "carry_forward_reference" varchar(120),
  ADD COLUMN "carried_poisha" bigint,
  ADD COLUMN "completed_at" timestamptz,
  DROP CONSTRAINT "sslcommerz_payouts_posting_pair";
--> statement-breakpoint
UPDATE "sslcommerz_payouts" p SET "completed_at" = coalesce(j."posted_at", p."updated_at")
FROM "journal_entries" j WHERE j."id" = p."posted_journal_id" AND j."business_id" = p."business_id";
--> statement-breakpoint
ALTER TABLE "sslcommerz_payouts"
  ADD CONSTRAINT "sslcommerz_payouts_disposition_check" CHECK (
    ("non_bank_disposition" IS NULL AND "settlement_date" IS NULL AND "carry_forward_reference" IS NULL)
    OR ("non_bank_disposition" IS NOT NULL AND "non_bank_disposition" IN ('zero_net', 'carry_forward') AND "settlement_date" IS NOT NULL AND "approved_at" IS NOT NULL
      AND ("carry_forward_reference" IS NOT NULL) = ("non_bank_disposition" = 'carry_forward'))
  ),
  ADD CONSTRAINT "sslcommerz_payouts_completion_check" CHECK (
    CASE WHEN "completed_at" IS NULL THEN "posted_journal_id" IS NULL AND "posted_bank_account_id" IS NULL AND "carried_poisha" IS NULL
    ELSE "approved_at" IS NOT NULL AND CASE coalesce("non_bank_disposition", 'bank')
      WHEN 'bank' THEN "posted_journal_id" IS NOT NULL AND "posted_bank_account_id" IS NOT NULL AND "carried_poisha" IS NULL
      WHEN 'carry_forward' THEN "posted_journal_id" IS NOT NULL AND "posted_bank_account_id" IS NULL AND "carried_poisha" IS NOT NULL AND "carried_poisha" > 0
      ELSE "posted_bank_account_id" IS NULL AND "carried_poisha" IS NULL END
    END
  );
--> statement-breakpoint
ALTER TABLE "sslcommerz_payout_deposits"
  DROP CONSTRAINT "sslcommerz_payout_deposits_amount_poisha_check",
  ADD CONSTRAINT "sslcommerz_payout_deposits_amount_poisha_check" CHECK ("amount_poisha" <> 0);
--> statement-breakpoint
ALTER TABLE "sslcommerz_settlement_lines"
  DROP CONSTRAINT "sslcommerz_settlement_lines_kind_check",
  DROP CONSTRAINT "sslcommerz_settlement_lines_event_details_check",
  ADD CONSTRAINT "sslcommerz_settlement_lines_kind_check" CHECK ("kind" IN (
    'payment', 'refund', 'fee', 'adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal', 'balance_offset'
  )),
  ADD CONSTRAINT "sslcommerz_settlement_lines_event_details_check" CHECK (
    ("kind" NOT IN ('chargeback', 'chargeback_reversal', 'balance_offset') OR "related_reference" IS NOT NULL)
    AND ("kind" NOT IN ('adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal', 'balance_offset') OR "gross_poisha" > 0)
  );
--> statement-breakpoint
DROP INDEX "sslcommerz_settlement_lines_provider_event_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "sslcommerz_settlement_lines_provider_event_uq" ON "sslcommerz_settlement_lines" ("business_id", "kind", "reference")
  WHERE "kind" IN ('adjustment_debit', 'adjustment_credit', 'chargeback', 'chargeback_reversal', 'balance_offset');
--> statement-breakpoint
CREATE INDEX "sslcommerz_settlement_lines_balance_offset_idx" ON "sslcommerz_settlement_lines" ("business_id", "related_reference") WHERE "kind" = 'balance_offset';
--> statement-breakpoint
INSERT INTO "chart_of_accounts" ("business_id", "code", "name", "type", "normal_balance", "is_system", "is_cash")
SELECT "id", '2085-SSL', 'SSLCommerz Settlement Payable', 'liability', 'credit', true, false
FROM "businesses" WHERE "ledger_activated_at" IS NOT NULL
ON CONFLICT ("business_id", "code") DO NOTHING;
