# Integrations release report • Phases 11–18

14 December 2026 · Local engineering results · Production rollout on hold

[Merchant and API instructions](INTEGRATIONS-COMMERCE.md) · [OpenAPI](../ezPosWebsite/public/storefront.openapi.json) · [Load results](INTEGRATIONS-LOAD-17.json)

## Changes and evidence

| Phase | Delivered and exercised locally | Remaining external verification |
| --- | --- | --- |
| 11 · WooCommerce | The dashboard checks order and product reads, both subscriptions and evidence of signed delivery. The test shop disabled one subscription and the dashboard API identified it. Owners can include top-level categories with new listings. An ambiguous SKU stays unlinked for review. | Publish on an isolated WordPress shop, inspect actual variation and image read-back, test a permission change and rotate the shop key. Verify real callback delivery after reconnect. |
| 12 · Payments | The owner can recheck an order with a missing notification. The backend finds the original merchant, looks up the transaction and verifies the payment before recording it. The test covered no match, changed account, a successful recovery, repeat checks and a late notification with a single receipt. | Verify with SSLCommerz sandbox credentials, public HTTPS callbacks, settlement statements and actual sandbox refund records. |
| 13 · Prepaid split | Reserve every shipment together. Start one SSLCommerz transaction per chosen invoice. Two concurrent attempts reused a session. One invoice was paid and the other remained unpaid. | Test the complete shopper experience including abandoned siblings, fees, partial returns and refunds. A combined payment allocated across invoices is outside this implementation. |
| 14 · Shipping | Owners configure up to 50 named areas with fees, free thresholds and estimated days. Quotes validate the selected area. The sale stores it for fulfillment. Existing Steadfast booking uses the stored area and individual orders expose tracking. | Test courier booking, label, callback, delivery, failed delivery and return against a courier test account. The merchant selects supported areas. Geographic address verification and live carrier rate shopping are outside this implementation. |
| 15 · Developer tools | The offline checkout preview, server-side Node client and five Postman request templates were checked. The server rejected an environment mismatch. All 22 versioned route and scope definitions matched the reference. | Test a merchant website using its own buyer sessions and checkout flow. Request templates ran against Express through the test harness. The Postman desktop runner was not used. |
| 16 · Operations | A visible queue refreshes every 30 seconds. It shows overdue workers, activity and products requiring review. A concurrent retry queued one eligible job. Refunds, customer exports and product publication could not be manually replayed. | Test real alert delivery, long-running leases, worker interruption and recovery in staging. |
| 17 · Scale | A 5,101-product fixture exercised cursor paging, search and saving products from different pages. The editor no longer disables settings above 5,000 products. The explicit selection limit remains 5,000, with an all-products option. See the benchmark below. | Run a multi-hour test with a production-sized catalog, realistic network latency, background workers and actual staging traffic. |
| 18 · Release | Read-only readiness checks, local regression evidence and the recovery procedure below are ready. | External acceptance, merchant pilot and deployment are outstanding. |

## Verification

- The combined backend regression run passed 122 tests across 13 integration suites and gateway contract checks, with zero skips or failures. Earlier phase runs overlap this count.
- The website passed 54 tests. Backend and website TypeScript checks passed. ESLint passed for the selected portal and developer files.
- Chromium exercised English and Bangla at 360 pixels, the queue summary, merchant credential clearing, key lifecycle, order replay and a saved checkout area. The developer preview also showed the expected stock after a retry at 360 pixels.
- The load run used 24 concurrent clients in 30 rounds. Each round had a fresh synthetic business with 80 units, 240 product and stock reads, 100 quotes, 100 purchase attempts and 80 retries. Every accepted order had a corresponding stock hold. The final count was **15,600 requests, 2,400 accepted purchases, 600 expected stock conflicts, 2,400 successful retries and zero duplicate sales**.
- Measured request batches took 236.88 seconds. Per-round checkout p95 ranged from 523 to 2,431 ms. Process RSS was 439 MiB at the end of the first round, 526 MiB at the end of the last and 619 MiB at peak. Builds and other tests overlapped parts of the run. These numbers do not establish an endurance, capacity or latency guarantee.

## Reproduce the checks

From `ezPosBackend` use a fully migrated and seeded disposable PostgreSQL database named `ezpos_test` on loopback. Set the guarded integration environment described in the merchant guide. Keep secrets in the environment.

```powershell
node scripts/storefront-reference.mjs
node --import tsx scripts/channel-browser-check.mjs
$env:CHANNEL_LOAD="1"
$env:CHANNEL_LOAD_ROUNDS="30"
$env:CHANNEL_LOAD_CONCURRENCY="24"
./node_modules/.bin/tsx.cmd --test --test-force-exit --test-name-pattern "commercial mixed load" src/test/storefront.integration.test.ts *> load.log
node scripts/channel-load-report.mjs load.log 30 24
```

Use PowerShell 7 for UTF-8 log redirection. The load reporter checks the expected counters and test completion before emitting a summary. Keep the log separate from source control.

## Readiness and pilot

Run `node scripts/channel-readiness.mjs` using the target backend configuration and a read-only database account. The command checks migration history, worker configuration, merchant account mode, recent reconciliation and queue anomalies. Exit 0 means the local checks passed, 2 means review is required and 1 means the check failed. It does not contact providers, validate secret values or establish callback reachability.

The existing development database reported pending migrations 0226–0229. Its connection inventory was empty. An explicit encryption key, public HTTPS origin and external payment environment were absent. The test cluster had no pending migrations. Neither environment qualifies as merchant staging. No new migration is required for phases 11–18 beyond the reviewed schema through 0235. Do not replace a key that protects existing credentials without planning re-encryption.

1. Rehearse migration and restore on a production-sized copy. Confirm backups, worker ownership, encryption key continuity and the backend version before exposing the new website controls.
2. Start with one staging business, two stock branches and synthetic buyers. Complete the external checks above. Compare local invoices, reservations, bank references and provider statements. Observe a complete 02:00 Asia/Dhaka reconciliation cycle and resolve discrepancies.
3. For an approved pilot, record owners, monitoring thresholds and a rollback contact. Follow the [merchant pilot](INTEGRATIONS-PILOT.md) in English and Bangla. Stop expansion on unexplained money differences, duplicate or missing invoices, stock overruns or an unprocessed queue.
4. To contain a failure, pause new checkout on the merchant website and stop affected exports. Keep existing payment callbacks and after-sales processing available, preserve the original account and encryption key, reconcile pending work and only then consider a version rollback. Do not repeat an uncertain provider write.
