ALTER TABLE stock_transfer_lanes
  ADD COLUMN reservation_hours integer,
  ADD COLUMN auto_reserve boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT stock_transfer_lane_reservation_policy_check CHECK (
    (reservation_hours IS NULL OR reservation_hours BETWEEN 1 AND 720)
    AND (NOT auto_reserve OR (auto_draft AND reservation_hours IS NOT NULL AND maximum_quantity IS NOT NULL))
  );
--> statement-breakpoint
ALTER TABLE stock_transfers ADD COLUMN reservation_expires_at timestamptz;
--> statement-breakpoint
CREATE INDEX stock_transfers_expiring_reservations_idx
  ON stock_transfers (reservation_expires_at, id) WHERE reservation_expires_at IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION stock_transfer_held_quantity(stock_row_id integer) RETURNS double precision
LANGUAGE sql VOLATILE AS $$
  SELECT COALESCE(SUM(i.quantity_reserved), 0)::double precision
  FROM stock_transfer_items i
  JOIN stock_transfers t ON t.id = i.transfer_id AND t.business_id = i.business_id
  WHERE i.reserved_stock_id = stock_row_id AND i.quantity_reserved > 0
    AND (t.reservation_expires_at IS NULL OR t.reservation_expires_at > statement_timestamp());
$$;
