# Integration readiness · Phases 26–30

14 December 2026 · Local test environment only

**Decision** · Local engineering checks passed. External acceptance and production rollout remain open. No deployment was performed. The configured development database was not migrated.

[Merchant instructions](INTEGRATIONS-COMMERCE.md) · [Bilingual store checks](INTEGRATIONS-STORE-CHECKS.md) · [Performance procedure](INTEGRATIONS-CAPACITY-29.md) · [Load results](INTEGRATIONS-SCALE-29.json)

## Delivered behavior

| Phase | What changed | Verification |
| --- | --- | --- |
| 26 · Setup | Guided setup recommends a business mode from the selected online channel and counter use. It opens the store or sandbox form and focuses the chosen existing record. The checklist distinguishes delivery evidence from connection status. | Tested preview without changes, cancellation, switching merchants, mode restrictions, failed reads and the sandbox path. |
| 27 · Developers | The explorer derives 22 routes from OpenAPI and provides Node.js, Next.js, PHP and Laravel samples. The simulator shows checkout, retry, a changed-cart conflict and reset. The key screen shows usage and minute limits. The explorer links to test delivery and webhook history. | Chromium checked 88 previews and clipboard copies offline at 360px. The backend pilot exercised Node SDK, Postman and OpenAPI sandbox examples. Next.js, PHP and Laravel snippets were copied and previewed without running them in separate applications. PHP CLI was unavailable. |
| 28 · Operations | A store snapshot groups payment, order, inventory and sync alerts. Staff can open the affected connection, inspect activity, check recent changes and use the existing permission-controlled recovery actions. | Verified branch filtering, separate audit access, minimal audit fields, paused stores and queue errors. The snapshot refreshes on demand. It is not a continuous monitoring service. |
| 29 · Performance | The storefront now reads current business status with the key, persists usage atomically, and counts catalog rows without deduplicating primary keys. Counter checkout allows concurrent foreign key references while keeping stock locked. | Verified 100,000 authenticated reads, 100,000 products, shared stock contention, checkout retries and worker restart. |
| 30 · Acceptance | Expanded the browser pilot, tested the permissions boundary, ran integration regressions, and rehearsed restore. | See the scorecard below. |

## Findings resolved during testing

- **Usage counters.** The original lifetime counter update constructed a database query without executing it. Rate limits worked but the total remained zero. The corrected build counted all 100,000 timed requests and seven preliminary reads. The lifetime counter starts from the recorded value. Historical missing requests cannot be reconstructed. The existing integer field saturates at 2,147,483,647.
- **Competing checkouts.** A counter locked the variant before waiting for stock. An online order held stock while inserting a sale line that referenced that variant. PostgreSQL detected a deadlock. The new catalog lock permits that reference and still protects price, status and tracking updates. Ten independent 30-checkout races against 20 units each completed with exactly 200 accepted sales and 100 stock rejections. Every hold was cleared after confirmation.
- **Webhooks.** The default worker cutoff now uses PostgreSQL time, matching the queue timestamp precision. The fan-out fixture provisions its own two-endpoint plan instead of relying on a shared trial altered by another test.
- **Recovery.** Two workers handled 80 expired leases in multiple batches. One safe job succeeded, 49 obsolete exports were cancelled and 30 uncertain refund tasks went to review. The active lease was left untouched. This used simulated lease expiry.

## Local capacity

The final read test ran 24 clients with a test-only ceiling of 120,000 requests per minute. It comprised 40,000 category reads, 30,000 brand reads, 20,000 inventory queries covering all variants, and 10,000 product detail reads. Three extra catalog page checks verified the first, middle and last pages. A catalog count query with the same filters went from 57–73 ms to 38–51 ms across four paired local measurements.

The final run averaged **200 requests per second**. Batch p95 ranged from 142–276 ms and batch p99 from 154–410 ms. Resident memory ranged from 598–749 MiB, including the test client and server in one process. Some checks overlapped on the same machine. These measurements cannot predict production latency, peak throughput or long-term memory use.

A separate mixed run at the ordinary limit included 1,560 requests, 240 accepted orders, 60 expected stock conflicts, 240 successful replays and no duplicate sales. The mixed run includes catalog and quote traffic. It does not represent 1,560 purchases.

## Acceptance scorecard

| Local check | Result |
| --- | --- |
| Backend integration regression | 365 passed across 32 suites, zero failed or skipped |
| Website regression | 54 tests passed across 9 files |
| Static checks | Both TypeScript checks, targeted lint and whitespace checks passed |
| Merchant pilot automation | Local Chromium checked English and Bangla guidance, narrow screens at 360px, keyboard navigation and API counts against PostgreSQL |
| Branch permissions | An operator saw only the assigned store. Revoking audit access hid recent changes. |
| [Mixed checkout run](INTEGRATIONS-MIXED-30.json) | 3 rounds with 16 clients, checkout p95 by round between 335 and 493 ms |
| Database recovery | All 11 table fingerprints matched. Both read-only SQL reviews completed on the restored database. |
| Release readiness | `review_required` on the synthetic data. External acceptance remains open. |

### Restore evidence

The rehearsal used a PostgreSQL 18 custom-format backup from an isolated `ezpos_test` database on loopback. It restored into a separate `ezpos_restore_test` database. With writers stopped, `scripts/channel-fixture-fingerprint.mjs` read each table in ID order, hashed full rows with SHA-256 and compared the resulting manifests byte for byte. Both manifests had SHA-256 `3B7F3DE470C5F90A73DE4D73072CA14BCCFA45E8F87BC7CBFA2007B6E9C11A13`. This comparison covers the following tables only.

| Table | Matching rows |
| --- | ---: |
| products | 235,551 |
| product_variants | 201,784 |
| inventory_stock | 200,263 |
| inventory_batches | 263 |
| inventory_reservations | 921 |
| sales | 1,089 |
| sale_items | 1,061 |
| sale_payments | 185 |
| purchases | 35 |
| purchase_items | 37 |
| online_order_payments | 35 |

### Before any rollout

The restored test schema had no pending migrations, changed channel migrations or invalid required indexes. The readiness tool still flagged the simulated payment gateway, missing public HTTPS callbacks, incomplete WooCommerce setups, missing merchant configuration, missing clean nightly runs and queued work needing review. These fixtures deliberately include failure cases. The counts do not describe any real merchant. Migrations 0226–0229 were previously pending in the configured development database and were left untouched.

1. Use a separate authorized provider test environment to verify WooCommerce synchronization, signed HTTPS callbacks, SSLCommerz sandbox payments and refunds, and courier delivery updates.
2. Run the [merchant pilot](INTEGRATIONS-PILOT.md) with an owner and a restricted branch operator. Record usability findings in both supported languages.
3. Observe an actual scheduled nightly reconciliation, investigate outstanding jobs and confirm the resulting balances. Repeat the readiness review against that environment before considering rollout.

See the [local pilot guide](INTEGRATIONS-PHASES-20-25.md) to repeat the automated checks with disposable data. No deployment, public callback setup or live payment was performed.
