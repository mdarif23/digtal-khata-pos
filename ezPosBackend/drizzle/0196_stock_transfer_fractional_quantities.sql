ALTER TABLE stock_transfer_items
  ALTER COLUMN quantity TYPE numeric(13,3),
  ALTER COLUMN quantity_reserved TYPE numeric(13,3),
  ALTER COLUMN quantity_shipped TYPE numeric(13,3),
  ALTER COLUMN quantity_received TYPE numeric(13,3),
  ADD COLUMN requested_units jsonb;
--> statement-breakpoint
ALTER TABLE stock_transfer_shipment_items
  ALTER COLUMN quantity TYPE numeric(13,3),
  ALTER COLUMN quantity_resolved TYPE numeric(13,3);
--> statement-breakpoint
ALTER TABLE transfer_discrepancies
  ALTER COLUMN shipped_qty TYPE numeric(13,3),
  ALTER COLUMN received_qty TYPE numeric(13,3),
  ALTER COLUMN difference TYPE numeric(13,3);
--> statement-breakpoint
ALTER TABLE stock_transfer_exceptions ALTER COLUMN quantity TYPE numeric(13,3);
