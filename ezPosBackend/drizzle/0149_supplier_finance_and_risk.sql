ALTER TABLE supplier_invoices ADD COLUMN due_date date, ADD COLUMN due_date_evidence varchar(500),
  ADD CONSTRAINT supplier_invoices_due_date_check CHECK (
    (due_date IS NULL AND due_date_evidence IS NULL) OR (due_date IS NOT NULL AND due_date >= invoice_date AND due_date_evidence IS NOT NULL)
  );
--> statement-breakpoint
ALTER TABLE supplier_advances ADD COLUMN currency varchar(3);
--> statement-breakpoint
CREATE TABLE supplier_credit_limits (
  supplier_id integer PRIMARY KEY, business_id integer NOT NULL, currency varchar(3) NOT NULL,
  amount numeric(14,2) NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_credit_limits_supplier_fk FOREIGN KEY(supplier_id,business_id) REFERENCES suppliers(id,business_id),
  CONSTRAINT supplier_credit_limits_positive CHECK(amount >= 0)
);
--> statement-breakpoint
CREATE TABLE supplier_risk_settings (
  business_id integer PRIMARY KEY REFERENCES businesses(id), enabled boolean NOT NULL DEFAULT false,
  concentration_percent integer NOT NULL DEFAULT 50, credit_warning_percent integer NOT NULL DEFAULT 80, last_evaluated_on date,
  CONSTRAINT supplier_risk_settings_percent_check CHECK (concentration_percent BETWEEN 1 AND 100 AND credit_warning_percent BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE supplier_issues (
  id serial PRIMARY KEY, business_id integer NOT NULL, supplier_id integer NOT NULL, location_id integer NOT NULL,
  purchase_id integer, links jsonb NOT NULL DEFAULT '{}'::jsonb, category varchar(30) NOT NULL,
  title varchar(150) NOT NULL, evidence varchar(2000) NOT NULL, quantity numeric(12,3),
  estimated_exposure numeric(14,2), currency varchar(3) NOT NULL,
  assigned_user_id integer REFERENCES users(id), target_date date, status varchar(25) NOT NULL DEFAULT 'open',
  resolution varchar(25), resolution_ref_type varchar(25), resolution_ref_id integer, recovered_amount numeric(14,2),
  closed_at timestamptz, request_id uuid NOT NULL, request_hash varchar(64) NOT NULL, version integer NOT NULL DEFAULT 1,
  created_by integer NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_issues_supplier_fk FOREIGN KEY(supplier_id,business_id) REFERENCES suppliers(id,business_id),
  CONSTRAINT supplier_issues_location_fk FOREIGN KEY(location_id,business_id) REFERENCES locations(id,business_id),
  CONSTRAINT supplier_issues_purchase_fk FOREIGN KEY(purchase_id,business_id) REFERENCES purchases(id,business_id),
  CONSTRAINT supplier_issues_business_id_uq UNIQUE(id,business_id),
  CONSTRAINT supplier_issues_request_uq UNIQUE(business_id,request_id),
  CONSTRAINT supplier_issues_status_check CHECK(status IN ('open','reported','awaiting_response','in_review','replacement_agreed','credit_agreed','resolved','closed_without_resolution')),
  CONSTRAINT supplier_issues_amount_check CHECK(quantity > 0 AND estimated_exposure >= 0 AND recovered_amount >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX supplier_issues_recovery_ref_uq ON supplier_issues(business_id,resolution_ref_type,resolution_ref_id) WHERE recovered_amount IS NOT NULL;
--> statement-breakpoint
CREATE INDEX supplier_issues_scope_idx ON supplier_issues(business_id,location_id,supplier_id,id DESC);
--> statement-breakpoint
CREATE TABLE supplier_issue_events (
  id serial PRIMARY KEY, business_id integer NOT NULL, issue_id integer NOT NULL, version integer NOT NULL,
  status varchar(25) NOT NULL, note varchar(2000) NOT NULL, assigned_user_id integer REFERENCES users(id),
  target_date date, actor_id integer NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_issue_events_issue_fk FOREIGN KEY(issue_id,business_id) REFERENCES supplier_issues(id,business_id),
  CONSTRAINT supplier_issue_events_version_uq UNIQUE(business_id,issue_id,version)
);
