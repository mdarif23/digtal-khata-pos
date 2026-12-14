ALTER TABLE "sale_order_events"
  ALTER COLUMN "previous_status" TYPE varchar(64),
  ALTER COLUMN "new_status" TYPE varchar(64);
