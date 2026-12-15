ALTER TABLE purchase_delivery_commitments ADD COLUMN revision_cause varchar(20),
  ADD CONSTRAINT purchase_delivery_commitments_cause_check CHECK (revision_cause IN ('supplier_delay','buyer_requested','agreed_change','unknown'));
--> statement-breakpoint
CREATE TABLE supplier_quality_reviews (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  receipt_id integer NOT NULL,
  purchase_item_id integer NOT NULL,
  revision integer NOT NULL,
  inspected_quantity numeric(12,3) NOT NULL,
  supplier_defects numeric(12,3) NOT NULL,
  other_defects numeric(12,3) NOT NULL,
  unattributed_defects numeric(12,3) NOT NULL,
  evidence varchar(1000) NOT NULL,
  verified_by integer NOT NULL REFERENCES users(id),
  verified_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_quality_reviews_revision_uq UNIQUE(business_id,receipt_id,revision),
  CONSTRAINT supplier_quality_reviews_receipt_fk FOREIGN KEY(receipt_id,business_id,purchase_item_id)
    REFERENCES purchase_receiving_records(id,business_id,purchase_item_id),
  CONSTRAINT supplier_quality_reviews_quantities_check CHECK (inspected_quantity > 0 AND supplier_defects >= 0
    AND other_defects >= 0 AND unattributed_defects >= 0 AND supplier_defects + other_defects + unattributed_defects <= inspected_quantity)
);
--> statement-breakpoint
CREATE TABLE supplier_score_settings (
  business_id integer PRIMARY KEY REFERENCES businesses(id),
  revision integer NOT NULL,
  weights jsonb NOT NULL,
  late_tolerance_days integer NOT NULL,
  target_payment_days integer NOT NULL,
  target_advance_percent integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_score_settings_target_check CHECK (late_tolerance_days BETWEEN 0 AND 14
    AND target_payment_days BETWEEN 1 AND 365 AND target_advance_percent BETWEEN 0 AND 100)
);
--> statement-breakpoint
CREATE TABLE supplier_score_snapshots (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  supplier_id integer NOT NULL,
  location_id integer NOT NULL,
  period_from date NOT NULL,
  period_to date NOT NULL,
  captured_on date NOT NULL,
  rules_version integer NOT NULL,
  settings_revision integer NOT NULL,
  evidence jsonb NOT NULL,
  captured_by integer NOT NULL REFERENCES users(id),
  captured_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_score_snapshots_supplier_fk FOREIGN KEY(supplier_id,business_id) REFERENCES suppliers(id,business_id),
  CONSTRAINT supplier_score_snapshots_location_fk FOREIGN KEY(location_id,business_id) REFERENCES locations(id,business_id),
  CONSTRAINT supplier_score_snapshots_day_uq UNIQUE(business_id,supplier_id,location_id,period_from,period_to,captured_on,rules_version,settings_revision)
);
--> statement-breakpoint
CREATE INDEX supplier_score_snapshots_recent_idx ON supplier_score_snapshots(business_id,supplier_id,location_id,id DESC);
