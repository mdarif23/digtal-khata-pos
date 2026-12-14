-- Existing storefronts and previously accepted orders keep proportional refunds.
ALTER TABLE storefronts ADD COLUMN refund_delivery_on_full_return boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE sales ADD COLUMN refund_delivery_on_full_return boolean NOT NULL DEFAULT false;
