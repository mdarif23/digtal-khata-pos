ALTER TABLE stock_transfer_items
  ADD COLUMN reserved_stock_id integer REFERENCES inventory_stock(id),
  ADD COLUMN quantity_reserved integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT stock_transfer_items_reservation_check CHECK (
    quantity_reserved >= 0 AND quantity_reserved + quantity_shipped <= quantity
    AND (quantity_reserved = 0) = (reserved_stock_id IS NULL)
  );
--> statement-breakpoint
CREATE INDEX stock_transfer_items_reserved_stock_idx
  ON stock_transfer_items (reserved_stock_id) WHERE quantity_reserved > 0;
--> statement-breakpoint
CREATE FUNCTION stock_transfer_held_quantity(stock_row_id integer) RETURNS double precision
LANGUAGE sql VOLATILE AS $$
  SELECT COALESCE(SUM(quantity_reserved), 0)::double precision
  FROM stock_transfer_items WHERE reserved_stock_id = stock_row_id AND quantity_reserved > 0;
$$;
--> statement-breakpoint
CREATE FUNCTION enforce_stock_transfer_holds() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  remaining double precision;
  transfer_held double precision;
BEGIN
  remaining := CASE WHEN TG_OP = 'DELETE' THEN 0 ELSE coalesce(NEW.quantity, 0) END;
  IF TG_OP = 'DELETE' OR remaining < coalesce(OLD.quantity, 0) THEN
    transfer_held := stock_transfer_held_quantity(OLD.id);
    IF transfer_held > 0 AND remaining + 0.00000001 < transfer_held THEN
      RAISE EXCEPTION 'Stock is reserved for an approved transfer'
        USING ERRCODE = '23514', CONSTRAINT = 'inventory_stock_transfer_hold';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER enforce_stock_transfer_holds
BEFORE UPDATE OF quantity OR DELETE ON inventory_stock
FOR EACH ROW EXECUTE FUNCTION enforce_stock_transfer_holds();
