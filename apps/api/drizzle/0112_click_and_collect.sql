ALTER TYPE "fulfillment_status" ADD VALUE 'ready_for_pickup';
--> statement-breakpoint
ALTER TYPE "fulfillment_status" ADD VALUE 'picked_up';
--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "pickup_storefront_id" integer,
  ADD COLUMN "pickup_expires_at" timestamptz,
  ADD COLUMN "pickup_code" varchar(12),
  ADD CONSTRAINT "sales_pickup_shape_check" CHECK (
    ("pickup_storefront_id" IS NULL AND "pickup_expires_at" IS NULL AND "pickup_code" IS NULL)
    OR ("pickup_storefront_id" IS NOT NULL AND "pickup_expires_at" IS NOT NULL AND "location_id" IS NOT NULL AND "channel" = 'custom_storefront')
  );
--> statement-breakpoint
CREATE INDEX "sales_pickup_expiry_idx" ON "sales" ("pickup_expires_at", "id")
  WHERE "pickup_storefront_id" IS NOT NULL AND "status" = 'pending';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_pos_card_stock_holds() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  remaining double precision;
  card_held double precision;
  pickup_held double precision;
BEGIN
  IF current_setting('ezpos.offline_sale_replay', true) IS DISTINCT FROM 'on' THEN
    remaining := CASE WHEN TG_OP = 'DELETE' THEN 0 ELSE coalesce(NEW.quantity, 0) END;
    IF TG_OP = 'DELETE' OR remaining < coalesce(OLD.quantity, 0) THEN
      card_held := pos_card_held_quantity(OLD.id);
      IF card_held > 0 AND remaining + 0.00000001 < card_held THEN
        RAISE EXCEPTION 'Stock is held for a pending card checkout'
          USING ERRCODE = '23514', CONSTRAINT = 'inventory_stock_pos_card_hold';
      END IF;
      SELECT coalesce(sum(r.quantity), 0) INTO pickup_held FROM inventory_reservations r
        JOIN sales s ON s.id = r.sale_id AND s.business_id = r.business_id
        WHERE r.stock_id = OLD.id AND r.status = 'active' AND r.expires_at > clock_timestamp()
          AND r.sale_id::text IS DISTINCT FROM current_setting('ezpos.collected_pickup_id', true)
          AND s.pickup_storefront_id IS NOT NULL AND s.status = 'pending';
      IF pickup_held > 0 AND remaining + 0.00000001 < card_held + pickup_held THEN
        RAISE EXCEPTION 'Stock is held for a click-and-collect order'
          USING ERRCODE = '23514', CONSTRAINT = 'inventory_stock_pickup_hold';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
