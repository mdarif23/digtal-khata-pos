-- Preserve historical labels and choices. The worker requires a separate approval.
ALTER TABLE integrations ADD COLUMN webhook_token varchar(64) UNIQUE,
  ALTER COLUMN customer_sync_enabled SET DEFAULT false;
--> statement-breakpoint
ALTER TABLE storefront_api_keys ALTER COLUMN environment SET DEFAULT 'live';
