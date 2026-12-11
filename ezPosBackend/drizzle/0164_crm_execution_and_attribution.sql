ALTER TABLE crm_campaigns DROP CONSTRAINT crm_campaigns_status_check;
ALTER TABLE crm_campaigns ADD CONSTRAINT crm_campaigns_status_check
  CHECK (status IN ('draft', 'approved', 'scheduled', 'completed', 'cancelled'));
ALTER TABLE crm_campaigns ADD COLUMN scheduled_at timestamptz,
  ADD COLUMN scheduled_by integer REFERENCES users (id),
  ADD COLUMN unit_cost_minor integer CHECK (unit_cost_minor >= 0);
ALTER TABLE crm_campaign_audience ADD COLUMN claimed_at timestamptz,
  ADD COLUMN outcome varchar(20) CHECK (outcome IN ('accepted', 'failed', 'skipped', 'uncertain', 'simulated')),
  ADD COLUMN message_id integer REFERENCES comm_messages (id),
  ADD COLUMN outcome_reason varchar(64);
CREATE INDEX crm_campaign_dispatch_idx ON crm_campaigns (scheduled_at, id) WHERE status='scheduled';
CREATE INDEX crm_campaign_open_audience_idx ON crm_campaign_audience (campaign_id, customer_id)
  WHERE prepared_at IS NULL AND claimed_at IS NULL AND outcome IS NULL;

CREATE TABLE crm_contact_preferences (
  business_id integer NOT NULL,
  customer_id integer NOT NULL,
  preferred_channel varchar(16) CHECK (preferred_channel IN ('email','sms','whatsapp')),
  suppressed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (business_id, customer_id),
  FOREIGN KEY (customer_id, business_id) REFERENCES customers (id, business_id)
);

CREATE TABLE crm_referral_codes (
  business_id integer NOT NULL,
  customer_id integer NOT NULL,
  code uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  PRIMARY KEY(business_id,customer_id),
  FOREIGN KEY(customer_id,business_id) REFERENCES customers(id,business_id)
);

CREATE TABLE crm_acquisitions (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  location_id integer NOT NULL,
  customer_id integer NOT NULL,
  source varchar(24) NOT NULL CHECK (source IN ('physical_store','website','facebook','google','referral','organic_search','direct','marketplace','salesperson','other')),
  evidence varchar(240) NOT NULL,
  referred_by integer,
  minimum_minor integer,
  return_days integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (referred_by IS NULL OR referred_by <> customer_id),
  CHECK ((source='referral' AND referred_by IS NOT NULL AND minimum_minor > 0 AND return_days BETWEEN 1 AND 120)
    OR (source<>'referral' AND referred_by IS NULL AND minimum_minor IS NULL AND return_days IS NULL)),
  FOREIGN KEY(customer_id,business_id) REFERENCES customers(id,business_id),
  FOREIGN KEY(referred_by,business_id) REFERENCES customers(id,business_id),
  FOREIGN KEY(location_id,business_id) REFERENCES locations(id,business_id),
  UNIQUE(business_id,customer_id)
);
CREATE INDEX crm_acquisition_scope_idx ON crm_acquisitions(business_id,location_id,source,customer_id);

CREATE TABLE crm_acquisition_spend (
  business_id integer NOT NULL,
  location_id integer NOT NULL,
  month date NOT NULL CHECK (extract(day FROM month)=1),
  source varchar(24) NOT NULL CHECK (source IN ('physical_store','website','facebook','google','referral','organic_search','direct','marketplace','salesperson','other')),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  evidence varchar(240) NOT NULL,
  PRIMARY KEY(business_id,location_id,month,source),
  FOREIGN KEY(location_id,business_id) REFERENCES locations(id,business_id)
);
