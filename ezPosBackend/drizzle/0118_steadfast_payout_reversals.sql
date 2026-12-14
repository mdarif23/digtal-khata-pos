ALTER TABLE "sslcommerz_settlement_lines" ADD COLUMN "steadfast_shipping_cost_before_poisha" bigint;
--> statement-breakpoint
CREATE TABLE "steadfast_payout_reversals" (
  "payout_id" integer PRIMARY KEY,
  "business_id" integer NOT NULL,
  "entry_date" date NOT NULL,
  "reason" text NOT NULL,
  "evidence_hash" varchar(64) NOT NULL,
  "approved_at" timestamptz NOT NULL DEFAULT now(),
  "approved_by" integer NOT NULL REFERENCES "users" ("id"),
  "posted_at" timestamptz,
  "posted_by" integer REFERENCES "users" ("id"),
  "result" jsonb,
  CONSTRAINT "steadfast_payout_reversals_payout_fk" FOREIGN KEY ("payout_id", "business_id")
    REFERENCES "sslcommerz_payouts" ("id", "business_id"),
  CONSTRAINT "steadfast_payout_reversals_posting_check" CHECK (
    ("posted_at" IS NULL AND "posted_by" IS NULL AND "result" IS NULL)
    OR ("posted_at" IS NOT NULL AND "posted_by" IS NOT NULL AND "result" IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_steadfast_reversal_original_uq"
  ON "journal_entries" ("business_id", "reversal_of_entry_id") WHERE "source_type" = 'steadfast_remittance_reversal';
