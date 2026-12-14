# Integrations · Phases 20–25

14 December 2026 · Local acceptance report · No deployment

The phase numbers below follow the remaining release checks from the [Phase 19 audit](INTEGRATIONS-PHASE-19.md). This run used a disposable PostgreSQL 18 cluster on loopback, synthetic businesses, test-only credentials and provider simulations. The existing development database was left untouched.

## What changed

| Phase | Local result | What remains outside this rehearsal |
| --- | --- | --- |
| 20 · Migration and restore | Recreated the 0226–0229 gap with later migrations present. Restored a custom-format PostgreSQL dump to a second database. Applied migrations to the first database and repeated the migration command. Verified the extension, seven indexes and UTC default. | Measure locks, write impact and restore time with production-scale data. The four development migrations remain unapplied. |
| 21 · WooCommerce lifecycle | A disabled second subscription used to return success. Setup now stops on an explicit inactive status, wrong topic or unexpected destination. On disconnect the service reads each hook first and checks its ID, topic and URL. If ownership cannot be confirmed, the remote hook is left for review. Local credentials are removed. | Use a real WordPress shop to verify key permissions, signed delivery, product variations, image publication and cleanup. A registration response containing only an ID still requires independent delivery and health checks. |
| 22 · Checkout and refunds | A malformed risk field containing an array with zero previously cleared payment verification. A numeric or string zero is now required for the affected payment paths. Confirmed that the malformed website capture goes to review without a sale receipt. Tested account changes, recovery, duplicate notifications, refunds and invalid checkout responses. Provider failure details are excluded from session initiation errors. | Confirm original bank references, refunds and settlement against an SSLCommerz sandbox merchant. |
| 23 · Courier and fulfillment | Return lookups now check the invoice as well as the consignment ID whenever the courier supplies them. Covered partial delivery, returns, duplicate and stale updates, exchanges and accounting through fixtures. | Exercise real courier test booking, label, partial delivery, failed delivery, return and COD settlement. |
| 24 · Nightly reconciliation | The check now requires the business day starting at 02:00 Asia/Dhaka. A previous success cannot hide a new failure or stand in for a check after WooCommerce re-verification. The dashboard labels previous results and gives English and Bangla recovery guidance. Queue monitoring uses the same five-minute fallback as the worker when a running job has no lease deadline. | Observe an uninterrupted scheduler cycle on staging with real delivery and provider records. |
| 25 · Automated merchant pilot | Exercised the dashboard through Chromium, Express and PostgreSQL. Ran two simulated business days, including a failed job created three days earlier, two competing scheduler calls per day and a clean follow-up report. Checked the public catalog, API key lifecycle, OpenAPI examples, Postman templates, SDK, checkout settings and credential clearing. | The [merchant pilot](INTEGRATIONS-PILOT.md) still needs real participants, including Bangla-speaking staff. |

## Data integrity

The read-only [fixture fingerprint tool](../ezPosBackend/scripts/channel-fixture-fingerprint.mjs) compared ordered row contents and counts before migration, after restore and after upgrade. All 11 tables matched. This covers the tracked tables only.

| Fixture | Row counts |
| --- | --- |
| Catalog and stock | 20,093 products, 94 variants, 94 stock rows, 82 batches, 48 reservations |
| Sales and payments | 57 sales, 57 sale lines, 13 sale payments, 4 online payments |
| Purchasing | 70 purchases, 74 purchase lines |

Two purchase tests originally tried to open a second branch on a single-location trial. Each now assigns its own synthetic business a multi-location plan. The production entitlement logic was unchanged.

## Verification results

- **Backend** · 324 tests passed across 27 suites and standalone tests. No failures, cancellations or skips. The combined run includes the earlier focused checks.
- **Website** · 54 tests passed in 9 files. Both projects passed TypeScript checks. Targeted website lint and the mobile browser test passed.
- **API** · The reference matched 22 versioned routes and scopes. The dashboard exercise verified six operation receipts, key suspension, resumption and revocation.
- **[Mixed load](INTEGRATIONS-LOAD-25.json)** · 30 rounds with 24 concurrent clients produced 15,600 requests. The service accepted 2,400 orders, rejected 600 attempts as expected after stock ran out, and returned the original order for 2,400 retries. There were zero duplicate sales. Checkout p95 ranged from 475 to 916 ms across the rounds.

Each round used 240 reads, 100 quotes, 100 checkouts against 80 available units and 80 retries. The request groups ran sequentially with concurrent clients inside each group. The load test measured local Express and PostgreSQL, excluding fixture creation, external networks, payment providers and WooCommerce. It cannot establish production capacity.

## Repeat the automated pilot

From [ezPosBackend](../ezPosBackend) use a disposable PostgreSQL cluster on 127.0.0.1 with the database name `ezpos_test`, migrations already applied and the test plan catalog seeded. Install the backend and website dependencies including Chromium for Puppeteer. Set `DATABASE_URL` in the test shell to that database. The pilot writes synthetic businesses and orders, so keep it separate from other tests.

```powershell
$env:NODE_ENV = "test"
$env:INTEGRATION_TESTS = "1"
$env:CHANNEL_LOAD_ROUNDS = "30"
$env:CHANNEL_LOAD_CONCURRENCY = "24"
node scripts/channel-local-pilot.mjs
```

The [pilot command](../ezPosBackend/scripts/channel-local-pilot.mjs) checks the target before running. It supplies fresh test secrets, a mock payment provider and a clean child environment. A nonzero exit stops the sequence. Progress goes to standard error and a successful run prints the load report to standard output. Omit both load variables for a shorter three-round run with 16 clients.

For independent checks, use the [read-only readiness script](../ezPosBackend/scripts/channel-readiness.mjs) with the intended environment. Exit code 2 means review is required. It does not contact any provider. The test database includes deliberate failures, disconnected shops, missing provider settings, an unreachable webhook and offline overages. Both read-only SQL reviews ran to completion. The reports found two negative inventory rows in the offline scenario and one pending delivery in the retry scenario. No automated inventory adjustment or repeated payment was made.

## Decision

Keep external acceptance open. The test run did not deploy a build, contact a live merchant gateway, send real courier bookings or change the configured development schema. Use the [bilingual store checks](INTEGRATIONS-STORE-CHECKS.md), [merchant pilot](INTEGRATIONS-PILOT.md) and [recovery procedure](INTEGRATIONS-RELEASE-18.md) for a future staging exercise. Record real provider and user outcomes separately from this automated report.
