CREATE TABLE "inventory_health_settings" (
  "business_id" integer PRIMARY KEY REFERENCES "businesses"("id") ON DELETE CASCADE,
  "slow_days" integer NOT NULL,
  "at_risk_days" integer NOT NULL,
  "dead_days" integer NOT NULL,
  "new_days" integer NOT NULL,
  "never_sold_days" integer NOT NULL,
  "lookback_days" integer NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "inventory_health_settings_thresholds_check" CHECK (
    "slow_days" >= 1 AND "slow_days" < "at_risk_days" AND "at_risk_days" < "dead_days"
    AND "dead_days" <= 730 AND "new_days" >= 1 AND "new_days" <= "never_sold_days"
    AND "never_sold_days" <= 730 AND "lookback_days" BETWEEN 7 AND 365
  )
);
--> statement-breakpoint
CREATE TABLE "inventory_health_category_rules" (
  "business_id" integer NOT NULL,
  "category_id" integer NOT NULL,
  "slow_days" integer,
  "at_risk_days" integer,
  "dead_days" integer,
  "new_days" integer,
  "never_sold_days" integer,
  "lookback_days" integer,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("business_id", "category_id"),
  CONSTRAINT "inventory_health_category_business_fk"
    FOREIGN KEY ("category_id", "business_id") REFERENCES "categories"("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "inventory_health_category_thresholds_check" CHECK (
    "slow_days" BETWEEN 1 AND 730 AND "at_risk_days" BETWEEN 1 AND 730
    AND "dead_days" BETWEEN 1 AND 730 AND "new_days" BETWEEN 1 AND 730
    AND "never_sold_days" BETWEEN 1 AND 730 AND "lookback_days" BETWEEN 7 AND 365
    AND "slow_days" < "at_risk_days" AND "at_risk_days" < "dead_days"
    AND "slow_days" < "dead_days" AND "new_days" <= "never_sold_days"
  )
);
