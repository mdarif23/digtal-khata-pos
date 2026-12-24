ALTER TABLE "sale_refunds"
  DROP CONSTRAINT "sale_refunds_method_valid",
  ADD CONSTRAINT "sale_refunds_method_valid"
    CHECK ("refund_method" IS NULL OR "refund_method" IN ('cash','original_payment','store_credit','original_tenders'));
