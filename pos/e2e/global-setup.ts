import { execFileSync } from "node:child_process";

// The free-trial plan row is NOT part of migrations — the integration suites
// seed it themselves (tenancy.integration.test.ts) and so must E2E: without
// it, every new business gets 403 SUBSCRIPTION_REQUIRED on writes.
const DB_URL =
  process.env.E2E_DATABASE_URL ??
  "postgresql://postgres@localhost:5433/ezpos_test";

const SQL = `DO $$ BEGIN
  IF current_database() <> 'ezpos_test' THEN RAISE EXCEPTION 'Playwright requires ezpos_test'; END IF;
  END $$;
  INSERT INTO subscription_plans (name, slug, interval, price, currency, is_active, features)
  VALUES ('Free trial', 'free-trial', 'monthly', 0, 'BDT', true,
    '{"multiLocation":true,"advancedReports":true,"storefrontApi":true,"woocommerceIntegration":true,"customStorefront":true,"multipleOnlineStores":true,"advancedWebhooks":true}'::jsonb)
  ON CONFLICT (slug) DO UPDATE
  SET limits = NULL,
      features = EXCLUDED.features,
      is_active = true`;

/**
 * psql is resolved cross-platform: PATH first, then the standard Windows
 * installer location (the repo is developed on Windows where psql is often
 * not on PATH).
 */
function psqlBin(): string {
  if (process.platform !== "win32") return "psql";
  try {
    execFileSync("psql", ["--version"], { stdio: "ignore" });
    return "psql";
  } catch {
    return "C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe";
  }
}

export default function globalSetup(): void {
  execFileSync(psqlBin(), [DB_URL, "-v", "ON_ERROR_STOP=1"], {
    input: SQL,
    stdio: ["pipe", "ignore", "pipe"],
  });
}
