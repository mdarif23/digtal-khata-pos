# Phase 10 integrations audit

13 December 2026 · Local verification complete · External staging outstanding

The [merchant guide](INTEGRATIONS-COMMERCE.md) covers configuration and API examples. The [rollout record](INTEGRATIONS-ROLLOUT.md) covers earlier phases. This audit concerns custom website and WooCommerce integrations. No real store, external settlement or customer payment was exercised.

## Findings and changes

| Area | Failure or risk | Change and verification |
| --- | --- | --- |
| API keys | A staff member with key permission could manage keys outside assigned branches. | Key lists, issue, resume and revoke use the website’s primary branch, routing branches and past invoice branches. Shared live key management requires the owner. The branch test covers assignment and suspension. |
| Checkout access | A stale request could cross a site or key state change. | Checkout and order actions recheck key and site access under transaction locks. Existing orders still need after-sales handling. |
| WooCommerce imports | A failed link could leave a local order and hold outside the retry path. | The sale and external mapping now commit together. A forced link failure left no hold and retry created one invoice. Remote order state updates check the current connection before committing. |
| Split COD | A later shipment failure could compromise the whole checkout. | A forced second-invoice failure rolled back both orders and reservations. Concurrent replay returned the same checkout. Cancelling one shipment released only its own stock. |
| Merchant funds | Custom sites used platform gateway credentials. | New SSLCommerz checkouts use the encrypted business account, also used by POS. Owners can add a missing account, never overwrite one from this screen. The portal distinguishes missing, disabled, incompatible and configured accounts. Saved credentials still require external verification. |
| Payment identity | A different payment reference could receive success for an already paid order. Changing merchants could misdirect a retry. | The signed prepaid quote includes the merchant identity. Checkout links, provider callbacks, refunds and nightly lookup check the original account. A mismatched receipt fails. A missing bank reference or elevated risk requires review. Older receipt identifiers remain supported. |
| Reconciliation | Invalid remote results could hide an incomplete scan. | The reader rejects invalid pages and checks ordering. A provider change is flagged instead of silently using the new business account. Findings do not themselves authorize a charge, refund or inventory adjustment. |

## Local test record

- The backend passed 216 tests in 21 suites on an isolated PostgreSQL 18 database. A later quote change exposed a scope error in the response handler. After correcting it, all 53 tests in the four affected suites passed. Those tests overlap the broader run.
- Eight payment contract checks and 54 website tests passed. Backend and website TypeScript checks, selected website ESLint checks and the reference check for 21 versioned API routes passed.
- Chromium covered English and Bangla at 360 pixels. A separate browser run against Express and the disposable database covered the key lifecycle, cross-origin catalog, sandbox checkout examples, saved website policy and owner account setup. The password field and synthetic credential disappeared after save.
- The SSLCommerz test intercepted HTTP requests and asserted the intended merchant credentials. It exercised identity changes before checkout, after order placement and after capture, with receipt, refund routing, risk and nightly checks. It did not verify an actual transfer.
- The [load test results](INTEGRATIONS-PHASE-10-LOAD.json) cover 6,240 requests in 12 rounds with 16 concurrent clients over 67.165 seconds of measured batches. All 960 available units were reserved, 240 purchases hit expected stock conflicts and 960 retries returned the original order. No duplicate sales or overselling occurred. Checkout p95 ranged from 437 to 1287 ms across rounds. This is a short local concurrency test. Compilation overlapped the opening rounds. Treat the timings as observations only.

## Migration and release checks

Migration `0235_website_payment_accounts` extends the captured receipt constraint and adds two lookup indexes. The isolated database ran all migrations and a second pass found none pending. The existing local development database received only 0235 in this phase. Its pre-existing pending entries 0226–0229 remain outstanding. Review those before comparing it with a fully migrated environment. On a production-sized copy, measure validation and index lock time before deployment.

Keep the merchant account and encryption key available for all existing orders. If acceptance needs to stop, disable new website payments by clearing the checkout return origin. Continue handling outstanding callbacks, refunds and settlement through the original account. Do not restore the old receipt constraint while tagged receipts exist.

## Remaining external checks

1. **WooCommerce staging** — Use a separate shop with a reachable HTTPS callback and synthetic catalog. Confirm both webhook subscriptions, read back variation images, prices and quantities, then place and cancel a test order. Replay a delivery, interrupt an import and compare remote orders against local sales and holds after retry. Verify one invoice per external order, a single stock release and a clean reconciliation after correcting any known drift.
2. **SSLCommerz sandbox** — Use the business owner setup screen in staging with the merchant’s sandbox credentials. Confirm the provider receives the intended callback URL. Verify one receipt for repeated delivery, late payment review, cancellation, refund and bank reference matching against provider records. Exclude secrets and customer data from evidence.
3. **Operational acceptance** — Observe a complete 02:00 Asia/Dhaka cycle with real staging volume. Check missed notifications, alert routing and recovery. Benchmark longer runs with production-like traffic and workers. Split checkout remains cash on delivery only. A prepaid split needs independently verified allocation, reversal and partial-refund handling before release.
