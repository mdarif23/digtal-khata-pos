ALTER TABLE businesses ADD COLUMN commission_alert_settings jsonb;
--> statement-breakpoint
CREATE INDEX businesses_commission_alert_settings_idx ON businesses (id)
  WHERE commission_alert_settings IS NOT NULL;
