CREATE TABLE commission_payroll_allocations (
  id serial PRIMARY KEY, business_id integer NOT NULL REFERENCES businesses(id),
  entry_id integer NOT NULL, payroll_record_id integer NOT NULL,
  amount numeric(14,2) NOT NULL CONSTRAINT commission_payroll_amount_ck CHECK (amount > 0),
  approved_at timestamptz, released_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commission_payroll_entry_business_fk FOREIGN KEY (entry_id, business_id) REFERENCES commission_entries(id, business_id),
  CONSTRAINT commission_payroll_record_business_fk FOREIGN KEY (payroll_record_id, business_id) REFERENCES payroll_records(id, business_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX commission_payroll_open_entry_uq ON commission_payroll_allocations (business_id, entry_id) WHERE released_at IS NULL;
--> statement-breakpoint
CREATE INDEX commission_payroll_record_idx ON commission_payroll_allocations(business_id, payroll_record_id);
