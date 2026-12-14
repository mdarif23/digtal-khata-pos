CREATE TABLE commission_teams (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  name varchar(120) NOT NULL,
  UNIQUE (id, business_id),
  UNIQUE (business_id, name)
);
--> statement-breakpoint
CREATE TABLE commission_team_rosters (
  team_id integer NOT NULL,
  business_id integer NOT NULL,
  effective_on date NOT NULL,
  members jsonb NOT NULL,
  PRIMARY KEY (team_id, effective_on),
  FOREIGN KEY (team_id, business_id) REFERENCES commission_teams(id, business_id),
  CHECK (jsonb_typeof(members) = 'array')
);
--> statement-breakpoint
ALTER TABLE commission_incentives
  ADD COLUMN team_id integer,
  ADD COLUMN distribution varchar(20) NOT NULL DEFAULT 'contribution',
  ADD FOREIGN KEY (team_id, business_id) REFERENCES commission_teams(id, business_id),
  ADD CHECK (distribution IN ('contribution', 'roster_days', 'weighted_days'));
