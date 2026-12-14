# Phase 29 · Local capacity and recovery checks

These exercises create synthetic data. Use a disposable PostgreSQL database named `ezpos_test` on 127.0.0.1. Apply migrations and seed plans there first. Keep the backend and website packages installed. Run commands from ezPosBackend with the isolated test shell used by the [local pilot](INTEGRATIONS-PHASES-20-25.md). Keep all provider credentials out of the shell. Use Node with TypeScript support from tsx and PowerShell 7.

## Large catalog

Set `DATABASE_URL` only in the test environment. Each run creates a new business and inserts 100,000 products, 100,000 variants and 100,000 stock rows. Allow space for the data and PostgreSQL transaction logs. The rate ceiling below applies only to this synthetic endurance test. The regular regression suite exercises rate limiting separately.

```powershell
$env:NODE_ENV = "test"
$env:INTEGRATION_TESTS = "1"
$env:PAYMENT_PROVIDER = "mock"
$env:AUTH_JWT_SECRET = [guid]::NewGuid().ToString("N")
$env:INTEGRATION_ENCRYPTION_KEY = [guid]::NewGuid().ToString("N")
$env:DOTENV_CONFIG_PATH = Join-Path $env:TEMP ([guid]::NewGuid().ToString("N"))
$env:BACKEND_URL = "http://127.0.0.1:3000"
$log = Join-Path $env:TEMP ("channel-scale-" + [guid]::NewGuid() + ".log")
$priorLimit = $env:STOREFRONT_RATE_LIMIT_PER_MINUTE
try {
  $env:CHANNEL_SCALE = "1"
  $env:STOREFRONT_RATE_LIMIT_PER_MINUTE = "120000"
  node --import tsx --test --test-reporter=spec --test-force-exit --test-name-pattern "large catalog and sustained" src/test/storefront.integration.test.ts *> $log
  if ($LASTEXITCODE) { throw "Scale run failed. Inspect the private test log." }
  node scripts/channel-scale-report.mjs $log
} finally {
  $env:CHANNEL_SCALE = $null
  $env:STOREFRONT_RATE_LIMIT_PER_MINUTE = $priorLimit
}
```

The exercise checks the first, middle and last catalog pages with 50 products per page. It then checks a sample of each response shape. After those seven requests, 24 concurrent clients run 20 batches of 5,000 authenticated HTTP requests. Each batch verifies the key's cumulative request total. The inventory requests cover every variant in groups of five. The detail requests check product and variant identity. The taxonomy requests verify the seeded category and brand.

The report gives per-batch p95 and p99 in milliseconds, process resident memory in MiB and active throughput. Setup, index maintenance and seed time are excluded. The process includes the load generator. Memory readings include operating system and runtime behavior. This is a local correctness and endurance test with no external providers. Do not use these measurements as production service guarantees.

## Counter and website contention

```powershell
try {
  $env:CHANNEL_CONTENTION = "1"
  node --import tsx --test --test-force-exit --test-name-pattern "drains simultaneous" src/test/commerce.integration.test.ts
} finally {
  $env:CHANNEL_CONTENTION = $null
}
```

Ten independent businesses each start with twenty units. Thirty checkouts race across a counter and two websites. Twenty must succeed, ten must fail for stock availability, and every reserved order must confirm. Any database error, missing sale, duplicate deduction or remaining hold fails the test.

## Worker restart

```powershell
node --import tsx --test --test-force-exit --test-name-pattern "recovers multiple expired" src/test/woocommerce.integration.test.ts
```

The local WooCommerce fixture simulates eighty expired leases across multiple claim batches and one unexpired lease. Two workers compete. One safe stock job finishes, 49 retired exports are cancelled, 30 uncertain refund jobs remain for review and one current job stays with the worker that owns it. No remote write is allowed in this fixture. The test advances the lease state using database timestamps without waiting for a real outage.

For order write traffic, run the separate [mixed checkout pilot](../ezPosBackend/scripts/channel-local-pilot.mjs). It checks stock conflicts, reservation totals and idempotent retries using the normal per-key limit.
