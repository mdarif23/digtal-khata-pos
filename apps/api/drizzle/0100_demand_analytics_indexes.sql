-- 0100: Demand Tracker Phase 6 — analytics/performance indexes.
--
-- The demand analytics + conversion queries filter large hot tables by
-- columns that only had business-level indexes: sale_items by variant
-- (conversion, per-product P&L), sale_refund_items by sale_item (the
-- refund-netting CTE), inventory_movements by variant (stock-arrival
-- polling and movement trails). At production volume each of these was a
-- scan inside a business-id prefix; these composite indexes make them
-- index lookups. Strictly additive — no column or data changes.
--
-- Rollback:
--   DROP INDEX IF EXISTS "sale_items_business_variant_idx";
--   DROP INDEX IF EXISTS "sale_refund_items_sale_item_idx";
--   DROP INDEX IF EXISTS "inventory_movements_business_variant_idx";

CREATE INDEX IF NOT EXISTS "sale_items_business_variant_idx" ON "sale_items" ("business_id","variant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sale_refund_items_sale_item_idx" ON "sale_refund_items" ("sale_item_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inventory_movements_business_variant_idx" ON "inventory_movements" ("business_id","variant_id");
