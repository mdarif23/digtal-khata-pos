CREATE TABLE "procurement_savings_baselines" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "location_id" integer NOT NULL,
  "purchase_id" integer NOT NULL,
  "purchase_item_id" integer NOT NULL,
  "baseline_purchase_item_id" integer NOT NULL,
  "baseline_supplier_id" integer NOT NULL,
  "supplier_id" integer NOT NULL,
  "variant_id" integer NOT NULL,
  "quantity" numeric(12,3) NOT NULL,
  "currency" varchar(3) NOT NULL,
  "baseline_amount" numeric(14,2) NOT NULL,
  "planned_amount" numeric(14,2) NOT NULL,
  "category" varchar(26) NOT NULL,
  "methodology" varchar(40) NOT NULL,
  "evidence" jsonb NOT NULL,
  "reason" text NOT NULL,
  "approved_by" integer NOT NULL REFERENCES "users" ("id"),
  "approved_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "procurement_savings_location_fk"
    FOREIGN KEY ("location_id", "business_id") REFERENCES "locations" ("id", "business_id"),
  CONSTRAINT "procurement_savings_purchase_line_uq" UNIQUE ("business_id", "purchase_item_id"),
  CONSTRAINT "procurement_savings_values_ck" CHECK (
    "quantity" > 0 AND "quantity" < 'Infinity'::numeric
    AND "baseline_amount" > "planned_amount" AND "baseline_amount" < 'Infinity'::numeric AND "planned_amount" >= 0
    AND "purchase_item_id" <> "baseline_purchase_item_id"
    AND "category" IN ('supplier_switch','negotiated_price','transportation','other_acquisition')
  )
);
--> statement-breakpoint
CREATE INDEX "procurement_savings_location_idx" ON "procurement_savings_baselines" ("business_id", "location_id", "approved_at" DESC, "id" DESC);
