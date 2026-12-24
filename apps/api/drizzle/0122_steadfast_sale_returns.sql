ALTER TABLE "sale_refunds"
  ADD COLUMN "return_request_key" uuid,
  ADD COLUMN "return_payload_hash" text,
  ADD COLUMN "receivable_reduction" numeric(10, 2) NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE UNIQUE INDEX "sale_refunds_return_request_uq"
  ON "sale_refunds" ("business_id", "sale_id", "return_request_key")
  WHERE "return_request_key" IS NOT NULL;
