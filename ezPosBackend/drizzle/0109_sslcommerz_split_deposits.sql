CREATE TABLE "sslcommerz_payout_deposits" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "payout_id" integer NOT NULL,
  "import_id" integer NOT NULL,
  "reference" varchar(120) NOT NULL,
  "amount_poisha" bigint NOT NULL CHECK ("amount_poisha" > 0),
  "deposit_date" date NOT NULL,
  "journal_id" integer UNIQUE,
  "bank_account_id" integer,
  UNIQUE ("business_id", "reference"),
  CHECK (("journal_id" IS NULL) = ("bank_account_id" IS NULL)),
  FOREIGN KEY ("payout_id", "business_id") REFERENCES "sslcommerz_payouts" ("id", "business_id"),
  FOREIGN KEY ("import_id", "business_id") REFERENCES "sslcommerz_payout_imports" ("id", "business_id"),
  FOREIGN KEY ("journal_id", "business_id") REFERENCES "journal_entries" ("id", "business_id"),
  FOREIGN KEY ("bank_account_id", "business_id") REFERENCES "payment_accounts" ("id", "business_id")
);
--> statement-breakpoint
INSERT INTO "sslcommerz_payout_deposits"
  ("business_id", "payout_id", "import_id", "reference", "amount_poisha", "deposit_date", "journal_id", "bank_account_id")
SELECT "business_id", "id", "deposit_import_id", "deposit_reference", "deposit_poisha", "deposit_date", "posted_journal_id", "posted_bank_account_id"
FROM "sslcommerz_payouts" WHERE "deposit_import_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "sslcommerz_payouts"
  DROP COLUMN "deposit_import_id", DROP COLUMN "deposit_reference", DROP COLUMN "deposit_poisha", DROP COLUMN "deposit_date";
--> statement-breakpoint
CREATE INDEX "sslcommerz_payout_deposits_payout_idx" ON "sslcommerz_payout_deposits" ("payout_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_sslcommerz_deposit_source_uq"
  ON "journal_entries" ("business_id", "source_id")
  WHERE "source_type" = 'sslcommerz_payout_deposit' AND "source_id" IS NOT NULL;
