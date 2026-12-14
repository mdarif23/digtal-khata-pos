ALTER TABLE "pricing_settings" ADD COLUMN "discount_policy" jsonb;
--> statement-breakpoint
ALTER TABLE "pos_settings" ADD COLUMN "refund_policy" jsonb;
--> statement-breakpoint
ALTER TABLE "sale_payments" ADD CONSTRAINT "sale_payments_id_business_uq" UNIQUE ("id", "business_id");
--> statement-breakpoint
ALTER TABLE "sale_payment_intents" ADD CONSTRAINT "sale_payment_intents_id_business_uq" UNIQUE ("id", "business_id");
--> statement-breakpoint
CREATE TABLE "sale_refund_allocations" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "refund_id" integer NOT NULL,
  "sequence" integer NOT NULL,
  "kind" varchar(20) NOT NULL,
  "amount" numeric(14,2) NOT NULL,
  "source_payment_id" integer,
  "payment_intent_id" integer,
  "status" varchar(20) NOT NULL,
  "provider_refund_id" varchar(120),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "sale_refund_allocations_refund_fk" FOREIGN KEY ("refund_id", "business_id")
    REFERENCES "sale_refunds" ("id", "business_id") ON DELETE CASCADE,
  CONSTRAINT "sale_refund_allocations_payment_fk" FOREIGN KEY ("source_payment_id", "business_id")
    REFERENCES "sale_payments" ("id", "business_id"),
  CONSTRAINT "sale_refund_allocations_intent_fk" FOREIGN KEY ("payment_intent_id", "business_id")
    REFERENCES "sale_payment_intents" ("id", "business_id"),
  CONSTRAINT "sale_refund_allocations_refund_sequence_uq" UNIQUE ("refund_id", "sequence"),
  CONSTRAINT "sale_refund_allocations_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "sale_refund_allocations_kind_check"
    CHECK ("kind" IN ('receivable','cash','electronic','store_credit','loyalty','gift_card','exchange_credit')),
  CONSTRAINT "sale_refund_allocations_status_check" CHECK (
    ("kind" = 'electronic' AND "payment_intent_id" IS NOT NULL AND "status" IN ('completed','pending','submitting','submitted','needs_review'))
    OR ("kind" <> 'electronic' AND "payment_intent_id" IS NULL AND "status" = 'completed')
  )
);
--> statement-breakpoint
CREATE INDEX "sale_refund_allocations_source_idx" ON "sale_refund_allocations" ("business_id", "source_payment_id");
--> statement-breakpoint
CREATE INDEX "sale_refund_allocations_intent_idx" ON "sale_refund_allocations" ("business_id", "payment_intent_id");
--> statement-breakpoint
CREATE INDEX "sale_refund_allocations_work_idx" ON "sale_refund_allocations" ("status", "updated_at", "id");
