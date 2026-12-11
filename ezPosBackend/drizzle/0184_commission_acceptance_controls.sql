ALTER TABLE commission_periods ADD COLUMN end_on date;
UPDATE commission_periods SET end_on=(date_trunc('month',start_on::timestamp)+interval '1 month - 1 day')::date;
ALTER TABLE commission_periods ADD CONSTRAINT commission_period_ranges_ck CHECK (end_on >= start_on);
CREATE TABLE commission_period_statement_rows (
  business_id integer NOT NULL,
  start_on date NOT NULL,
  entry_id integer NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (business_id,start_on,entry_id),
  FOREIGN KEY (business_id,start_on) REFERENCES commission_periods(business_id,start_on),
  FOREIGN KEY (entry_id,business_id) REFERENCES commission_entries(id,business_id)
);
CREATE TABLE commission_review_holds (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  entry_id integer NOT NULL,
  opened_by integer NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_by integer REFERENCES users(id),
  resolution text,
  resolved_at timestamptz,
  FOREIGN KEY (entry_id,business_id) REFERENCES commission_entries(id,business_id),
  CHECK ((resolved_at IS NULL AND resolved_by IS NULL AND resolution IS NULL) OR
    (resolved_at IS NOT NULL AND resolved_by IS NOT NULL AND resolution IS NOT NULL))
);
CREATE UNIQUE INDEX commission_review_holds_open_uq ON commission_review_holds (business_id,entry_id) WHERE resolved_at IS NULL;
ALTER TABLE sales_targets ADD COLUMN metric varchar(24) NOT NULL DEFAULT 'revenue';
ALTER TABLE sales_targets ADD COLUMN target_scope jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE sales_targets DROP CONSTRAINT sales_targets_user_period_uq;
ALTER TABLE sales_targets ADD CONSTRAINT sales_targets_scope_period_uq UNIQUE (business_id,user_id,period_start,period_end,metric,target_scope);
ALTER TABLE sales_targets DROP CONSTRAINT sales_targets_period_check;
ALTER TABLE sales_targets ADD CONSTRAINT sales_targets_period_check CHECK (period_type IN ('daily','weekly','monthly','quarterly','yearly','custom') AND target_amount >= 0);
ALTER TABLE sales_targets ADD CONSTRAINT sales_targets_metric_ck CHECK (metric IN ('revenue','gross_profit','quantity','transactions','average_order_value','collections','customer_acquisition','customer_retention'));
