CREATE TABLE commission_scorecard_policies (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  name varchar(120) NOT NULL,
  job_title varchar(120),
  weights jsonb NOT NULL,
  minimum_transactions integer NOT NULL CHECK (minimum_transactions > 0),
  revenue_benchmark numeric(14,2) NOT NULL CHECK (revenue_benchmark > 0),
  margin_benchmark numeric(7,4) NOT NULL CHECK (margin_benchmark > 0 AND margin_benchmark <= 100),
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id,business_id)
);
CREATE TABLE commission_scorecard_snapshots (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  policy_id integer NOT NULL,
  start_on date NOT NULL,
  end_on date NOT NULL CHECK (end_on >= start_on),
  results jsonb NOT NULL,
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (policy_id,business_id) REFERENCES commission_scorecard_policies(id,business_id),
  UNIQUE (business_id,policy_id,start_on,end_on)
);
