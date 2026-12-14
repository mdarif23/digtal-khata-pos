# WooCommerce compatibility lab

This exercise uses a disposable WordPress directory, the WooCommerce REST controllers and synthetic POS data. It has no HTTP listener for WordPress. Start with a fresh extraction outside the repository, never a merchant site. Keep a separate temporary directory for each installation.

1. Extract WordPress into a directory called `wordpress`. Unzip WooCommerce and the WordPress SQLite Database Integration plugin into its `wp-content/plugins` directory. The tested versions were WordPress 7.2 and WooCommerce 11.3.2. Use CLI PHP with PDO SQLite, JSON and cURL.
2. From `ezPosBackend` in a PowerShell session with the [isolated test environment](INTEGRATIONS-PHASES-20-25.md), run the commands below. Substitute the absolute path of your new extraction. The installation refuses a preconfigured site. It creates a local SQLite shop with BDT pricing, disables outgoing email and cron, and generates a random administrator password. The configuration refuses web requests.
3. Each test creates synthetic orders and catalog records. Use a new directory for a clean installation. The test checks the marker inside the CLI-only configuration and requires a separate local PostgreSQL database named `ezpos_test`.

```powershell
$env:WOO_LAB = 'D:\temporary-demo\wordpress'
$setup = Resolve-Path scripts/woo-lab-install.php
Push-Location $env:WOO_LAB
try {
  php $setup --install-disposable
  if ($LASTEXITCODE) { throw "Local WordPress setup failed" }
} finally { Pop-Location }
try {
  node --import tsx --test --test-reporter=spec --test-force-exit src/test/woocommerce.integration.test.ts
  if ($LASTEXITCODE) { throw "WooCommerce check failed" }
} finally { $env:WOO_LAB = $null }
```

### What the test proves

The POS publishes a variable product. The test drops the first successful variation response and retries. WordPress must return two unique variations, the right SKUs and accurate stock. The exercise submits an actual Woo order, signs the resulting data for the POS webhook, repeats it, simulates a changed quantity and then restores the original order. It checks the reservation, exports availability, cancels and records a second order with a partial offline refund.

The bridge uses an administrator inside WordPress. REST key authentication, webhook registration and transport are simulated by the loopback harness. It does not contact a bank, publish images, verify a public certificate or cover every WordPress extension, HPOS or MySQL configuration. A separate fulfillment suite covers partial deliveries and returns.

### Handling order differences

When WooCommerce changes an order after ezPos reserves stock, compare the order numbers, variation IDs, quantities, currency and total. Check the payment and refund history separately. The POS flags differences for review and preserves existing reservations. Correct the source if the change was accidental, then reconcile again. If the buyer intended a different order, resolve the existing reservation and payment before creating a replacement. A status update alone cannot verify a payment.
