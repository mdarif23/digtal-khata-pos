-- Registration needs a trial plan even before the optional paid catalog
-- is seeded. Preserve custom limits and deliberately disabled plans.
-- Existing businesses and their subscription status are left untouched.
INSERT INTO subscription_plans
  (name, slug, description, interval, price, currency, limits, features,
   trial_days, is_popular, sort_order, support_level, is_active)
VALUES
  ('Free trial', 'free-trial', 'Everything you need to try ezPos for 14 days.',
   'monthly', 0, 'BDT',
   '{"maxUsers":3,"maxLocations":1,"maxProducts":100,"maxConnectedStores":1,"maxWebhookEndpoints":1}'::jsonb,
   '{"storefrontApi":true,"woocommerceIntegration":true,"customStorefront":true,"advancedWebhooks":true,"exports":true,"storefrontAnalytics":true}'::jsonb,
   14, false, 0, 'email', true)
ON CONFLICT (slug) DO NOTHING;
