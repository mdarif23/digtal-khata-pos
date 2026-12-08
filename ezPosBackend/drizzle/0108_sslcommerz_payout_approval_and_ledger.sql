INSERT INTO "chart_of_accounts" ("business_id", "code", "name", "type", "normal_balance", "is_system", "is_cash")
SELECT "id", '1048-SSL', 'SSLCommerz Clearing', 'asset', 'debit', true, false
FROM "businesses"
WHERE "ledger_activated_at" IS NOT NULL
ON CONFLICT ("business_id", "code") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "sslcommerz_payouts"
  ADD COLUMN "approved_at" timestamptz,
  ADD COLUMN "approved_by" integer REFERENCES "users" ("id"),
  ADD COLUMN "posted_journal_id" integer,
  ADD COLUMN "posted_bank_account_id" integer,
  ADD CONSTRAINT "sslcommerz_payouts_approval_pair" CHECK (("approved_at" IS NULL) = ("approved_by" IS NULL)),
  ADD CONSTRAINT "sslcommerz_payouts_posting_pair" CHECK (
    ("posted_journal_id" IS NULL) = ("posted_bank_account_id" IS NULL)
    AND ("posted_journal_id" IS NULL OR "approved_at" IS NOT NULL)
  ),
  ADD CONSTRAINT "sslcommerz_payouts_journal_business_fk" FOREIGN KEY ("posted_journal_id", "business_id") REFERENCES "journal_entries" ("id", "business_id"),
  ADD CONSTRAINT "sslcommerz_payouts_bank_business_fk" FOREIGN KEY ("posted_bank_account_id", "business_id") REFERENCES "payment_accounts" ("id", "business_id"),
  ADD CONSTRAINT "sslcommerz_payouts_journal_uq" UNIQUE ("posted_journal_id");
--> statement-breakpoint
-- Keep the source reserved even after a reversal, in addition to the
-- journal gateway's general unique constraint for posted entries.
CREATE UNIQUE INDEX "journal_entries_sslcommerz_payout_source_uq"
  ON "journal_entries" ("business_id", "source_id")
  WHERE "source_type" = 'sslcommerz_payout' AND "source_id" IS NOT NULL;
