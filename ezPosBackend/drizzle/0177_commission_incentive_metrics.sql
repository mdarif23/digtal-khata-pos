ALTER TABLE commission_incentives ADD COLUMN metric varchar(20) NOT NULL DEFAULT 'revenue',
  ADD CONSTRAINT commission_incentives_metric_ck CHECK (metric IN ('revenue','gross_profit','quantity','transactions','collections'));
