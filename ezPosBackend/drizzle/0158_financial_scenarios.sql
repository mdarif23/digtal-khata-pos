CREATE TABLE financial_scenarios (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  created_by integer NOT NULL REFERENCES users(id),
  request_id uuid NOT NULL,
  name varchar(80) NOT NULL CHECK (length(trim(name)) > 0),
  currency varchar(3) NOT NULL,
  horizon varchar(2) NOT NULL CHECK (horizon IN ('7','14','30','60','90')),
  assumptions jsonb NOT NULL CHECK (jsonb_typeof(assumptions) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT financial_scenarios_request_uq UNIQUE (business_id, request_id)
);
--> statement-breakpoint
CREATE INDEX financial_scenarios_business_id_idx ON financial_scenarios (business_id, id DESC);
