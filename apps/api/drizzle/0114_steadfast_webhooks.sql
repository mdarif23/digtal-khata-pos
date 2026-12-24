ALTER TABLE "steadfast_courier_configs" ADD COLUMN "webhook_token_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "sale_shipments"
  ADD COLUMN "courier_status_event_at" timestamptz,
  ADD COLUMN "courier_return_status" varchar(64),
  ADD COLUMN "courier_return_event_at" timestamptz,
  ADD COLUMN "courier_tracking_message" varchar(500),
  ADD COLUMN "courier_tracking_event_at" timestamptz;
