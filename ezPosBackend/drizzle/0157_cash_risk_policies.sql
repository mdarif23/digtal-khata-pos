CREATE TABLE cash_risk_policies (
  business_id integer PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  currency varchar(3) NOT NULL,
  reserve_method varchar(16) NOT NULL,
  reserve_amount numeric(14,2),
  reserve_days integer,
  horizon varchar(2) NOT NULL,
  alerts_enabled boolean NOT NULL,
  cooldown_hours integer NOT NULL CHECK (cooldown_hours BETWEEN 1 AND 168),
  next_check_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cash_risk_policy_horizon_ck CHECK (horizon IN ('7','14','30','60','90')),
  CONSTRAINT cash_risk_policy_reserve_ck CHECK (
    (reserve_method = 'none' AND reserve_amount IS NULL AND reserve_days IS NULL)
    OR (reserve_method = 'fixed' AND reserve_amount IS NOT NULL AND reserve_amount > 0 AND reserve_days IS NULL)
    OR (reserve_method = 'expense_days' AND reserve_amount IS NOT NULL AND reserve_amount > 0
      AND reserve_days IS NOT NULL AND reserve_days BETWEEN 1 AND 365)
  )
);
--> statement-breakpoint
CREATE INDEX cash_risk_policies_due_idx ON cash_risk_policies (next_check_at, business_id) WHERE alerts_enabled;
