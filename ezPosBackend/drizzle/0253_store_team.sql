-- Cloud-owned allocations. Pending offline work stays fenced until delivery.
CREATE TABLE store_rules(
  id uuid PRIMARY KEY, business_id integer NOT NULL, location_id integer NOT NULL,
  generation integer NOT NULL, issuer integer NOT NULL, actor integer NOT NULL,
  kind text NOT NULL, target integer NOT NULL, config jsonb NOT NULL,
  next_check timestamptz NOT NULL, valid_until timestamptz NOT NULL,
  disabled_at timestamptz, last_result text NOT NULL DEFAULT 'active'
);
CREATE INDEX store_rules_due ON store_rules(business_id,location_id,generation,next_check) WHERE disabled_at IS NULL;
CREATE TABLE store_rule_stops(id uuid PRIMARY KEY, stopped_at timestamptz NOT NULL);
CREATE TABLE store_reviews(
  event uuid PRIMARY KEY, work_id uuid NOT NULL REFERENCES store_work(id),
  counter_id integer NOT NULL, shift_id integer NOT NULL, instruction jsonb NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  reviewer integer, reviewed_at timestamptz, accepted boolean,
  CHECK ((reviewer IS NULL)=(reviewed_at IS NULL) AND (reviewer IS NULL)=(accepted IS NULL))
);
CREATE INDEX store_reviews_work ON store_reviews(work_id,expires_at);
ALTER TABLE store_decisions ADD COLUMN review jsonb;
CREATE INDEX store_team_day ON store_work(business_id,location_id,actor,issued_at) WHERE terms ? 'team';
