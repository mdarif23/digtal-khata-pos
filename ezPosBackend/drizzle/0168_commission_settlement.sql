ALTER TABLE commission_entries ADD COLUMN recognized_amount numeric(14,2),
  ADD COLUMN due_on date, ADD COLUMN liability_reduction numeric(14,2),
  ADD CONSTRAINT commission_entries_id_business_uq UNIQUE (id, business_id);
--> statement-breakpoint
CREATE TABLE commission_settlements (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  entry_id integer NOT NULL,
  client_key uuid NOT NULL,
  amount numeric(14,2) NOT NULL CONSTRAINT commission_settlements_amount_check CHECK (amount > 0),
  method varchar(20) NOT NULL,
  payment_account_id integer,
  reference varchar(120) NOT NULL,
  paid_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commission_settlements_request_uq UNIQUE (business_id, client_key),
  CONSTRAINT commission_settlements_entry_business_fk FOREIGN KEY (entry_id, business_id) REFERENCES commission_entries(id, business_id)
);
--> statement-breakpoint
CREATE INDEX commission_settlements_entry_idx ON commission_settlements (business_id, entry_id);
--> statement-breakpoint
CREATE TABLE commission_periods (
  business_id integer NOT NULL REFERENCES businesses(id),
  start_on date NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  closed_by integer NOT NULL REFERENCES users(id),
  CONSTRAINT commission_periods_business_month_uq UNIQUE (business_id, start_on)
);
