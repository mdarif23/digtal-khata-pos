CREATE TABLE "sslcommerz_payout_imports" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL REFERENCES "businesses" ("id"),
  "kind" varchar(12) NOT NULL CHECK ("kind" IN ('settlement', 'deposit')),
  "filename" varchar(200) NOT NULL,
  "fingerprint" varchar(64) NOT NULL,
  "csv_text" text NOT NULL,
  "imported_by" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("id", "business_id"),
  UNIQUE ("business_id", "kind", "fingerprint")
);
--> statement-breakpoint
CREATE TABLE "sslcommerz_payouts" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL REFERENCES "businesses" ("id"),
  "reference" varchar(120) NOT NULL,
  "settlement_import_id" integer,
  "settlement_fingerprint" varchar(64),
  "deposit_import_id" integer,
  "deposit_reference" varchar(120),
  "deposit_poisha" bigint CHECK ("deposit_poisha" > 0),
  "deposit_date" date,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("id", "business_id"),
  UNIQUE ("business_id", "reference"),
  UNIQUE ("business_id", "deposit_reference"),
  FOREIGN KEY ("settlement_import_id", "business_id") REFERENCES "sslcommerz_payout_imports" ("id", "business_id"),
  FOREIGN KEY ("deposit_import_id", "business_id") REFERENCES "sslcommerz_payout_imports" ("id", "business_id")
);
--> statement-breakpoint
CREATE TABLE "sslcommerz_settlement_lines" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "payout_id" integer NOT NULL,
  "kind" varchar(12) NOT NULL CHECK ("kind" IN ('payment', 'refund', 'fee')),
  "reference" varchar(120) NOT NULL,
  "gross_poisha" bigint NOT NULL CHECK ("gross_poisha" >= 0),
  "fee_poisha" bigint NOT NULL CHECK ("fee_poisha" >= 0),
  "match_status" varchar(24) NOT NULL CHECK ("match_status" IN ('matched', 'reported_fee', 'missing', 'amount_mismatch', 'ambiguous', 'duplicate')),
  "match_key" varchar(80),
  "sale_id" integer,
  "local_poisha" bigint,
  UNIQUE ("business_id", "match_key"),
  UNIQUE ("payout_id", "kind", "reference"),
  FOREIGN KEY ("payout_id", "business_id") REFERENCES "sslcommerz_payouts" ("id", "business_id"),
  FOREIGN KEY ("sale_id", "business_id") REFERENCES "sales" ("id", "business_id")
);
--> statement-breakpoint
CREATE INDEX "sslcommerz_payouts_list_idx" ON "sslcommerz_payouts" ("business_id", "updated_at" DESC, "id" DESC);
