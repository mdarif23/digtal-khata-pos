CREATE TABLE "pos_card_checkouts" (
  "business_id" integer NOT NULL REFERENCES "businesses" ("id"),
  "checkout_id" uuid NOT NULL,
  "transaction_id" varchar(30) NOT NULL UNIQUE,
  "location_id" integer NOT NULL,
  "cashier_id" integer NOT NULL,
  "terminal_id" integer,
  "origin" text NOT NULL,
  "payload" jsonb NOT NULL,
  "allow_below_minimum" integer NOT NULL DEFAULT 0,
  "amount" numeric(10, 2) NOT NULL CHECK ("amount" > 0),
  "status" varchar(20) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'failed', 'cancelled', 'review', 'completed')),
  "gateway_url" text,
  "provider_reference" varchar(100),
  "sale_id" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "pos_card_checkouts_business_checkout_key" UNIQUE ("business_id", "checkout_id"),
  CONSTRAINT "pos_card_checkouts_sale_business_fkey" FOREIGN KEY ("sale_id", "business_id") REFERENCES "sales" ("id", "business_id")
);
