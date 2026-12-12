ALTER TYPE serial_status ADD VALUE IF NOT EXISTS 'quarantined';
--> statement-breakpoint
ALTER TYPE serial_status ADD VALUE IF NOT EXISTS 'disposed';
--> statement-breakpoint
ALTER TABLE inventory_batch_quality_cases ADD COLUMN serial_number varchar(100);
--> statement-breakpoint
ALTER TABLE inventory_batch_quality_events ADD COLUMN serial_number varchar(100);
--> statement-breakpoint
ALTER TABLE inventory_batches ADD COLUMN scan_code uuid NOT NULL DEFAULT gen_random_uuid();
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_batches_scan_code_idx ON inventory_batches(business_id,scan_code);
--> statement-breakpoint
CREATE INDEX inventory_batches_source_idx ON inventory_batches(source_batch_id,business_id) WHERE source_batch_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE inventory_batch_reviews (
 id serial PRIMARY KEY, business_id integer NOT NULL, batch_id integer NOT NULL,
 kind varchar(24) NOT NULL CHECK(kind IN ('claim','withdraw','credit','contact','acknowledge','unreachable','close')),
 actor_user_id integer REFERENCES users(id), reason varchar(500) NOT NULL,
 lot_id integer, sale_id integer, return_id integer, due_on date,
 quantity double precision CHECK(quantity>0 AND quantity<'Infinity'::float8),
 amount numeric(18,2) CHECK(amount>=0), created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(batch_id,business_id) REFERENCES inventory_batches(id,business_id),
 FOREIGN KEY(lot_id,business_id) REFERENCES inventory_lot_recalls(lot_id,business_id),
 FOREIGN KEY(sale_id,business_id) REFERENCES sales(id,business_id),
 FOREIGN KEY(return_id,business_id) REFERENCES purchase_returns(id,business_id),
 UNIQUE(business_id,batch_id,return_id)
);
--> statement-breakpoint
CREATE INDEX inventory_batch_review_idx ON inventory_batch_reviews(business_id,batch_id,id);
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_recall_contact_idx ON inventory_batch_reviews(business_id,lot_id,sale_id,kind) WHERE sale_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_recall_close_idx ON inventory_batch_reviews(business_id,lot_id) WHERE kind='close';
