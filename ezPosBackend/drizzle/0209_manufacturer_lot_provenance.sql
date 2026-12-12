CREATE TABLE inventory_manufacturer_lots (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  variant_id integer NOT NULL,
  manufacturer varchar(160) NOT NULL CHECK (manufacturer = btrim(manufacturer) AND manufacturer <> ''),
  lot_number varchar(100) NOT NULL CHECK (lot_number = btrim(lot_number) AND lot_number <> ''),
  CONSTRAINT inventory_manufacturer_lots_identity_uq UNIQUE (business_id, variant_id, manufacturer, lot_number),
  CONSTRAINT inventory_manufacturer_lots_layer_scope_uq UNIQUE (id, business_id, variant_id),
  CONSTRAINT inventory_manufacturer_lots_variant_fk FOREIGN KEY (variant_id, business_id)
    REFERENCES product_variants (id, business_id)
);
--> statement-breakpoint
ALTER TABLE inventory_batches ADD COLUMN manufacturer_lot_id integer,
  ADD CONSTRAINT inventory_batches_manufacturer_lot_variant_check
    CHECK (manufacturer_lot_id IS NULL OR variant_id IS NOT NULL),
  ADD CONSTRAINT inventory_batches_manufacturer_lot_fk
    FOREIGN KEY (manufacturer_lot_id, business_id, variant_id)
      REFERENCES inventory_manufacturer_lots (id, business_id, variant_id);
--> statement-breakpoint
CREATE INDEX inventory_batches_manufacturer_lot_idx ON inventory_batches (manufacturer_lot_id)
  WHERE manufacturer_lot_id IS NOT NULL;
