CREATE INDEX "payment_accounts_business_gl_idx" ON "payment_accounts" ("business_id", "gl_account_id");
--> statement-breakpoint
CREATE TABLE "payment_method_mappings" (
  "business_id" integer NOT NULL,
  "method" varchar(50) NOT NULL,
  "payment_account_id" integer NOT NULL,
  CONSTRAINT "payment_method_mappings_business_method_uq" UNIQUE ("business_id", "method"),
  CONSTRAINT "payment_method_mappings_account_fk" FOREIGN KEY ("payment_account_id", "business_id") REFERENCES "payment_accounts" ("id", "business_id")
);
--> statement-breakpoint
CREATE TABLE "payment_account_checks" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "payment_account_id" integer NOT NULL,
  "kind" varchar(20) NOT NULL,
  "as_of" date NOT NULL,
  "observed_balance" numeric NOT NULL,
  "recorded_balance" numeric NOT NULL,
  "evidence_type" varchar(20) NOT NULL,
  "evidence_reference" varchar(255) NOT NULL,
  "actor_user_id" integer NOT NULL REFERENCES "users" ("id"),
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "payment_account_checks_account_fk" FOREIGN KEY ("payment_account_id", "business_id") REFERENCES "payment_accounts" ("id", "business_id")
);
--> statement-breakpoint
CREATE INDEX "payment_account_checks_account_idx" ON "payment_account_checks" ("business_id", "payment_account_id", "as_of", "id");
--> statement-breakpoint
CREATE TABLE "payment_account_transfers" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "request_id" uuid NOT NULL,
  "request_hash" varchar(64) NOT NULL,
  "from_account_id" integer NOT NULL,
  "to_account_id" integer NOT NULL,
  "journal_entry_id" integer,
  CONSTRAINT "payment_account_transfers_request_uq" UNIQUE ("business_id", "request_id"),
  CONSTRAINT "payment_account_transfers_journal_uq" UNIQUE ("journal_entry_id"),
  CONSTRAINT "payment_account_transfers_distinct_ck" CHECK ("from_account_id" <> "to_account_id"),
  CONSTRAINT "payment_account_transfers_from_fk" FOREIGN KEY ("from_account_id", "business_id") REFERENCES "payment_accounts" ("id", "business_id"),
  CONSTRAINT "payment_account_transfers_to_fk" FOREIGN KEY ("to_account_id", "business_id") REFERENCES "payment_accounts" ("id", "business_id"),
  CONSTRAINT "payment_account_transfers_journal_fk" FOREIGN KEY ("journal_entry_id", "business_id") REFERENCES "journal_entries" ("id", "business_id")
);
