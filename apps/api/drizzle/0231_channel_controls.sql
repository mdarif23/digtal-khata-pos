ALTER TABLE storefront_api_keys
  ADD COLUMN suspended_at timestamptz,
  ADD COLUMN expires_at timestamptz;
