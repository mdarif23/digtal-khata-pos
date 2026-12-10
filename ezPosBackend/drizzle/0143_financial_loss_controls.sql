ALTER TABLE pos_settings ADD COLUMN financial_loss_policy jsonb;
ALTER TABLE purchase_payments ADD COLUMN external_reference varchar(120), ADD COLUMN is_advance_allocation boolean NOT NULL DEFAULT false;
ALTER TABLE purchase_payments ADD CONSTRAINT purchase_payments_id_business_uq UNIQUE (id, business_id);
CREATE UNIQUE INDEX purchase_payments_external_reference_uq ON purchase_payments (business_id, method, lower(btrim(external_reference)))
  WHERE external_reference IS NOT NULL;
--> statement-breakpoint
CREATE TABLE supplier_advances (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  request_id uuid NOT NULL,
  payload_hash varchar(64) NOT NULL,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  actor_id integer NOT NULL REFERENCES users(id),
  approval_id integer REFERENCES manager_approvals(id),
  journal_id integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  supplier_id integer NOT NULL,
  location_id integer NOT NULL,
  method payment_method NOT NULL,
  external_reference varchar(120),
  reason text NOT NULL,
  reversal_journal_id integer,
  CONSTRAINT supplier_advances_supplier_fk FOREIGN KEY (supplier_id, business_id) REFERENCES suppliers(id, business_id),
  CONSTRAINT supplier_advances_location_fk FOREIGN KEY (location_id, business_id) REFERENCES locations(id, business_id),
  CONSTRAINT supplier_advances_reversal_fk FOREIGN KEY (reversal_journal_id, business_id) REFERENCES journal_entries(id, business_id),
  CONSTRAINT supplier_advances_scoped_uq UNIQUE (id, business_id),
  CONSTRAINT supplier_advances_request_uq UNIQUE (business_id, request_id),
  CONSTRAINT supplier_advances_journal_fk FOREIGN KEY (journal_id, business_id) REFERENCES journal_entries(id, business_id)
);
--> statement-breakpoint
CREATE TABLE supplier_advance_allocations (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  request_id uuid NOT NULL,
  payload_hash varchar(64) NOT NULL,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  actor_id integer NOT NULL REFERENCES users(id),
  approval_id integer REFERENCES manager_approvals(id),
  journal_id integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  advance_id integer NOT NULL,
  purchase_id integer NOT NULL,
  purchase_payment_id integer NOT NULL UNIQUE,
  reversal_journal_id integer,
  CONSTRAINT supplier_advance_allocations_advance_fk FOREIGN KEY (advance_id, business_id) REFERENCES supplier_advances(id, business_id),
  CONSTRAINT supplier_advance_allocations_purchase_fk FOREIGN KEY (purchase_id, business_id) REFERENCES purchases(id, business_id),
  CONSTRAINT supplier_advance_allocations_payment_fk FOREIGN KEY (purchase_payment_id, business_id) REFERENCES purchase_payments(id, business_id),
  CONSTRAINT supplier_advance_allocations_reversal_fk FOREIGN KEY (reversal_journal_id, business_id) REFERENCES journal_entries(id, business_id),
  CONSTRAINT supplier_advance_allocations_scoped_uq UNIQUE (id, business_id),
  CONSTRAINT supplier_advance_allocations_request_uq UNIQUE (business_id, request_id),
  CONSTRAINT supplier_advance_allocations_journal_fk FOREIGN KEY (journal_id, business_id) REFERENCES journal_entries(id, business_id)
);
--> statement-breakpoint
CREATE TABLE receivable_write_offs (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  request_id uuid NOT NULL,
  payload_hash varchar(64) NOT NULL,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  actor_id integer NOT NULL REFERENCES users(id),
  approval_id integer REFERENCES manager_approvals(id),
  journal_id integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  sale_id integer NOT NULL,
  reason text NOT NULL,
  reversal_journal_id integer,
  CONSTRAINT receivable_write_offs_sale_fk FOREIGN KEY (sale_id, business_id) REFERENCES sales(id, business_id),
  CONSTRAINT receivable_write_offs_reversal_fk FOREIGN KEY (reversal_journal_id, business_id) REFERENCES journal_entries(id, business_id),
  CONSTRAINT receivable_write_offs_scoped_uq UNIQUE (id, business_id),
  CONSTRAINT receivable_write_offs_request_uq UNIQUE (business_id, request_id),
  CONSTRAINT receivable_write_offs_journal_fk FOREIGN KEY (journal_id, business_id) REFERENCES journal_entries(id, business_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX supplier_advances_external_reference_uq ON supplier_advances (business_id, method, lower(btrim(external_reference)))
  WHERE external_reference IS NOT NULL;
CREATE INDEX supplier_advances_supplier_idx ON supplier_advances (business_id, supplier_id, id);
CREATE INDEX supplier_advance_allocations_advance_idx ON supplier_advance_allocations (business_id, advance_id, id);
CREATE INDEX receivable_write_offs_sale_idx ON receivable_write_offs (business_id, sale_id, id);
--> statement-breakpoint
CREATE TABLE supplier_invoices (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  supplier_id integer NOT NULL,
  purchase_id integer NOT NULL,
  invoice_number varchar(120) NOT NULL,
  invoice_date date NOT NULL,
  order_discount numeric(12,2) NOT NULL CHECK (order_discount >= 0),
  order_tax numeric(12,2) NOT NULL CHECK (order_tax >= 0),
  freight numeric(12,2) NOT NULL CHECK (freight >= 0),
  invoiced_total numeric(12,2) NOT NULL CHECK (invoiced_total >= 0),
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by integer REFERENCES users(id),
  reviewed_at timestamptz,
  review_reason text,
  review_approval_id integer REFERENCES manager_approvals(id),
  match_snapshot jsonb,
  voided_at timestamptz,
  voided_by integer REFERENCES users(id),
  void_reason text,
  CONSTRAINT supplier_invoices_scoped_uq UNIQUE (id, business_id),
  CONSTRAINT supplier_invoices_supplier_fk FOREIGN KEY (supplier_id, business_id) REFERENCES suppliers(id, business_id),
  CONSTRAINT supplier_invoices_purchase_fk FOREIGN KEY (purchase_id, business_id) REFERENCES purchases(id, business_id)
);
CREATE UNIQUE INDEX supplier_invoices_number_uq ON supplier_invoices (business_id, supplier_id, lower(btrim(invoice_number))) WHERE voided_at IS NULL;
CREATE INDEX supplier_invoices_purchase_idx ON supplier_invoices (business_id, purchase_id, id);
--> statement-breakpoint
CREATE TABLE supplier_invoice_lines (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  invoice_id integer NOT NULL,
  purchase_item_id integer NOT NULL,
  quantity numeric(12,3) NOT NULL CHECK (quantity > 0),
  unit_price numeric(14,6) NOT NULL CHECK (unit_price >= 0),
  discount numeric(12,2) NOT NULL CHECK (discount >= 0),
  tax numeric(12,2) NOT NULL CHECK (tax >= 0),
  CONSTRAINT supplier_invoice_lines_item_uq UNIQUE (invoice_id, purchase_item_id),
  CONSTRAINT supplier_invoice_lines_invoice_fk FOREIGN KEY (invoice_id, business_id) REFERENCES supplier_invoices(id, business_id),
  CONSTRAINT supplier_invoice_lines_item_fk FOREIGN KEY (purchase_item_id, business_id) REFERENCES purchase_items(id, business_id)
);
