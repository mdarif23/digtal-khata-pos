ALTER TABLE stock_transfers ADD COLUMN pending_pick jsonb;
--> statement-breakpoint
ALTER TABLE stock_transfer_shipments ADD COLUMN pick_manifest jsonb;
