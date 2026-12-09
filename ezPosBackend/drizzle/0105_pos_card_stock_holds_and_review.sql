ALTER TABLE "pos_card_checkouts"
  ADD COLUMN "hold_expires_at" timestamptz,
  ADD COLUMN "verified_at" timestamptz,
  ADD COLUMN "provider_amount" numeric(10,2),
  ADD COLUMN "review_reason" varchar(40),
  ADD COLUMN "reviewed_at" timestamptz,
  ADD COLUMN "reviewed_by" integer,
  ADD COLUMN "refund_reference" varchar(120),
  ADD COLUMN "refund_note" text;
--> statement-breakpoint
ALTER TABLE "pos_card_checkouts" DROP CONSTRAINT "pos_card_checkouts_status_check";
--> statement-breakpoint
ALTER TABLE "pos_card_checkouts" ADD CONSTRAINT "pos_card_checkouts_status_check"
  CHECK ("status" IN ('pending', 'failed', 'cancelled', 'review', 'completed', 'refunded'));
--> statement-breakpoint
CREATE INDEX "pos_card_checkouts_review_idx"
  ON "pos_card_checkouts" ("business_id", "created_at" DESC) WHERE "status" = 'review';
--> statement-breakpoint
CREATE UNIQUE INDEX "pos_card_checkouts_refund_reference_uq"
  ON "pos_card_checkouts" ("business_id", "refund_reference") WHERE "refund_reference" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "pos_card_stock_holds" (
  "business_id" integer NOT NULL,
  "checkout_id" uuid NOT NULL,
  "stock_id" integer NOT NULL REFERENCES "inventory_stock" ("id") ON DELETE CASCADE,
  "quantity" double precision NOT NULL CHECK ("quantity" > 0 AND "quantity" < 'Infinity'::float8),
  "expires_at" timestamptz NOT NULL,
  PRIMARY KEY ("business_id", "checkout_id", "stock_id"),
  FOREIGN KEY ("business_id", "checkout_id") REFERENCES "pos_card_checkouts" ("business_id", "checkout_id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "pos_card_stock_holds_stock_idx" ON "pos_card_stock_holds" ("stock_id", "expires_at");
--> statement-breakpoint
CREATE INDEX "pos_card_stock_holds_expiry_idx" ON "pos_card_stock_holds" ("expires_at");
--> statement-breakpoint
-- Keep VOLATILE so a stock update that waited on a row lock sees holds
-- committed by the preceding checkout, even if its statement started first.
CREATE FUNCTION pos_card_held_quantity(stock_row_id integer) RETURNS double precision
LANGUAGE sql VOLATILE AS $$
  SELECT coalesce(sum(quantity), 0)
    FROM pos_card_stock_holds
   WHERE stock_id = stock_row_id AND expires_at > clock_timestamp();
$$;
--> statement-breakpoint
CREATE FUNCTION enforce_pos_card_stock_holds() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  remaining double precision;
  held double precision;
BEGIN
  IF current_setting('ezpos.offline_sale_replay', true) IS DISTINCT FROM 'on' THEN
    remaining := CASE WHEN TG_OP = 'DELETE' THEN 0 ELSE coalesce(NEW.quantity, 0) END;
    IF TG_OP = 'DELETE' OR remaining < coalesce(OLD.quantity, 0) THEN
      held := pos_card_held_quantity(OLD.id);
      IF held > 0 AND remaining + 0.00000001 < held THEN
        RAISE EXCEPTION 'Stock is held for a pending card checkout'
          USING ERRCODE = '23514', CONSTRAINT = 'inventory_stock_pos_card_hold';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER inventory_stock_pos_card_hold
BEFORE UPDATE OF quantity OR DELETE ON "inventory_stock"
FOR EACH ROW EXECUTE FUNCTION enforce_pos_card_stock_holds();
