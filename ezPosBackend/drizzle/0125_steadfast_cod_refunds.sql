CREATE TABLE "steadfast_cod_refunds" (
  "line_id" integer PRIMARY KEY,
  "business_id" integer NOT NULL,
  "amount_poisha" bigint NOT NULL CHECK ("amount_poisha" > 0),
  "method" varchar(10) NOT NULL,
  "bank_account_id" integer,
  "reason" text NOT NULL,
  "approved_by" integer NOT NULL REFERENCES "users" ("id"),
  "approved_at" timestamptz NOT NULL DEFAULT now(),
  "claimed_by" integer REFERENCES "users" ("id"),
  "claimed_at" timestamptz,
  "posted_at" timestamptz,
  "journal_id" integer,
  "bank_reference" varchar(120),
  CONSTRAINT "steadfast_cod_refund_line_fk" FOREIGN KEY ("line_id", "business_id")
    REFERENCES "sslcommerz_settlement_lines" ("id", "business_id"),
  CONSTRAINT "steadfast_cod_refund_account_fk" FOREIGN KEY ("bank_account_id", "business_id")
    REFERENCES "payment_accounts" ("id", "business_id"),
  CONSTRAINT "steadfast_cod_refund_journal_fk" FOREIGN KEY ("journal_id", "business_id")
    REFERENCES "journal_entries" ("id", "business_id"),
  CONSTRAINT "steadfast_cod_refund_bank_reference_uq" UNIQUE ("business_id", "bank_account_id", "bank_reference"),
  CONSTRAINT "steadfast_cod_refund_method_check" CHECK (
    ("method" = 'cash' AND "bank_account_id" IS NULL AND "bank_reference" IS NULL)
    OR ("method" = 'bank' AND "bank_account_id" IS NOT NULL AND ("posted_at" IS NULL OR "bank_reference" IS NOT NULL))
  ),
  CONSTRAINT "steadfast_cod_refund_claim_check" CHECK (("claimed_by" IS NULL) = ("claimed_at" IS NULL)),
  CONSTRAINT "steadfast_cod_refund_post_check" CHECK (
    ("posted_at" IS NULL AND "journal_id" IS NULL AND "bank_reference" IS NULL)
    OR ("posted_at" IS NOT NULL AND "journal_id" IS NOT NULL AND "claimed_by" IS NOT NULL)
  )
);
