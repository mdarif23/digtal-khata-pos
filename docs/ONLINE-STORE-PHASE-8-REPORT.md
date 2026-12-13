# Phase 8 · Production readiness decision

13 December 2026 · Hosted online store and POS · Local qualification

**Decision — NO-GO for public production and real-money pilot today.** The implementation passed controlled local qualification. It is suitable for a staged deployment rehearsal. No production release, real provider callback, DNS change, customer communication, subscription grant or pilot transaction took place.

The [implementation plan](ONLINE-STORE-IMPLEMENTATION-PLAN.md), [Phase 0 baseline](ONLINE-STORE-PHASE-0-REPORT.md), [selected runner output](ONLINE-STORE-PHASE-8-TESTS.txt), [operator guide](ONLINE-STORE-OPERATIONS.md) and [deployment guide](STOREFRONT-DEPLOYMENT.md) form the release packet. Evidence was collected from the working tree, including previous phases. Freeze and identify the actual release revision before any deployment.

## Decision by gate

| Gate | Local evidence | Remaining release condition |
| --- | --- | --- |
| Money, stock and tenant isolation | Passed controlled cases across checkout, POS, reservations, refunds, ledger, reporting and duplicate submissions. A deliberate one-taka error triggered an alert. | Reconcile all live pilot payments, returns, courier remittances and stock. Immediate halt on any unexplained difference. |
| Merchant launch and recovery | Entitlement denial and allowance, store cap, two-store switching, design, publish, pause, restore, non-owner restrictions and domain proof passed using fixtures. | Read-only check of this installation found one active hosting plan, **zero current eligible businesses and zero stores**. Select an entitled pilot account and confirm its permissions, data, brand, domain and readiness. No universal plan access was granted. |
| Shopper experience | Chromium production builds with fixture services passed guest checkout in Bangla and English, keyboard interaction, contrast sample, low bandwidth, reflow, recovery and payment-return checks. | Confirm touch and screen-reader behavior on representative devices, both languages and real callback routing. Remaining English-only account, support and error text still needs copy review. |
| Scale | Tested 20,000 merchant catalog records, a 16-request stock race and 40 concurrent-batch catalog reads. | No agreed peak mix or matched Phase 0 p95 sample. The proposed 10% limit cannot be certified. Repeat against staging traffic and a populated published catalog. |
| Reliability and support | Scheduled task isolation, exception counters, owner alerts, lost-response recovery, restore drill and runbooks available. | Assign actual people and backups, verify alert delivery, external monitoring and recovery objectives. Rehearse worker interruption and recovery with production-like data. |
| Infrastructure and optional providers | Four application builds passed locally. The Compose file parsed as YAML. Gateway, courier, DNS and media behavior used controlled fixtures. | Deploy rehearsal on the target stack. Docker was unavailable here. Verify real PostgreSQL version, Caddy, TLS, storage, email and required providers. Keep unqualified provider paths off. |
| Rollout | No live traffic was touched. | One shop first, then a merchant with two shops and two branches, then category cohorts. Require a completed settlement and return cycle before each relevant expansion. Hold serial electronics until device-level evidence passes. |

## Phase 8 changes

### Checkout integrity and stock

- [Checkout form](../ezPosStorefront/src/components/checkout-form.tsx) keeps the current retry key in tab storage for up to 24 hours, indexed by a digest of the unchanged submission. Raw customer fields and bearer tokens are not written to this retry record. A successful response clears it. Changed details, another tab or device, storage restrictions and an expired attempt can require an order lookup before retrying. The backend remains authoritative for idempotency.
- [POS exceptions](../ezPosBackend/src/modules/commerce/storefrontOperations.ts) now include coupon redemptions when comparing gross lines and delivery to the final payable amount. A valid discounted sale previously appeared inconsistent. A genuine line mismatch still enters review.
- [Checkout counters](../ezPosBackend/drizzle/0221_storefront_operations_metrics.sql) retain hourly totals by store, method and outcome. The write happens after submission response and can fail independently. Counters contain no contact details or cart data. They complement the existing sales ledger. Attempts can exceed orders because of retries.
- [Catalog feed](../ezPosStorefront/src/app/feed.xml/route.ts) requests batches of 50 instead of 12 and skips unnecessary filter data. The 500-page guard now allows 25,000 catalog products. Page-total changes, missing pages and inconsistent distinct-product counts prevent partial successful exports. The 20,000-row merchant test did not submit a full 20,000-image feed to an external provider.

### Operations

- [Merchant dashboard](../ezPosWebsite/src/components/account/store-dashboard.tsx) displays overdue holds, payment or total issues, dispatch delays, failed notices, statement exceptions and checkout activity by COD, pickup and gateway. Session coverage is shown when tracking is enabled. The full view requires unrestricted location access plus order and reporting permission. Existing branch-restricted queues remain scoped.
- [Store monitoring](../ezPosBackend/src/modules/storefronts/operations.ts) reuses the POS exception query and notification service. Active owners get daily deduplicated alerts per store and category. This is an in-app signal. The operations guide defines team ownership and response actions. Statements with no sale link require business-level review. Provider-managed settlements retain their existing dedicated reports.
- [Scheduler](../ezPosBackend/src/jobs/scheduler.ts) runs hosted deadlines, pickup deadlines and service notices at startup and every minute. Alerts, retention and conversions use separate five-minute intervals. Previously they depended on general scheduling, which defaults to 60 minutes. Slow or rejected provider work cannot hold the deadline timer. The general scheduler guard stays active until all submitted jobs settle. These are polling intervals, not guaranteed response times. Deploy one active scheduler owner and monitor it independently.
- The alert threshold for dispatch is 24 hours from order creation. The checkout warning threshold is three server errors or at least ten submissions without any acceptance per method over the current and prior 23 hour buckets. These are initial operating choices pending merchant calibration. See the [support and incident guide](ONLINE-STORE-OPERATIONS.md).

### Deployment and media

- Corrected storefront media registration to send the signed HEAD method, time out the metadata request and reject a mismatched length or content type. Browser PUT now signs the configured public origin and exact content type. The supplied MinIO defaults use the Caddy CDN host and bucket path. Existing environments must explicitly update previous values that override those defaults.
- Removed the renderer secret from build arguments, excluded local environments, generated artifacts and dependencies from Docker contexts, forwarded the hosted base domain to the merchant build and added a private volume for local product images. **Copy any existing container-local product media to the new volume before replacing that container.** A new empty volume does not migrate files automatically.
- Added [read-only preflight](../ezPosBackend/scripts/storefront-preflight.mjs) and an [isolated migration rehearsal](../ezPosBackend/scripts/qualify-store-migrations.mjs). Updated deployment ordering to migrate before enabling the new services. The environment check deliberately returns exit code 2 when prerequisites are missing.

## Verification results

**400 distinct automated tests passed** in the selected suites. The 29 browser checkpoints and migration drill are separate. No rerun is counted twice. This is a scoped regression result, not a repository-wide pass rate.

| Suite | Result |
| --- | ---: |
| Main API, commerce, finance, permissions and offline integration, 18 suites | 208 / 208 |
| Batch inventory, coupons, import and export, profitability, pricing and subscriptions, 9 suites | 89 / 89 |
| Scheduler isolation unit case | 1 / 1 |
| Merchant website | 47 / 47 |
| Shopper storefront | 19 / 19 |
| POS online orders and permissions | 23 / 23 |
| POS offline sync, receipt and delivery | 13 / 13 |
| Browser, merchant workspace and editor | 12 + 7 checkpoints |
| Browser, shopper storefront | 10 checkpoints |

The initial main run passed 207 of 208. The last-unit race accepted nine orders as expected. The assertion allowed only HTTP 400 on depletion. The reservation service can instead return a 409 conflict under concurrent checkout. The final assertion accepts either only with a stock-related message, verifies all ten sale lines and ensures zero remaining stock and holds. The full run then passed. A subsequent 40-test run repeated all 39 hosted platform cases with the independent scheduler test. Four cases ran again after the final upload correction. HTTP 409 and a network reset in the shopper log were injected to confirm recovery.

### Baseline comparison and Phase 0 register

| Phase 0 finding | Evidence at Phase 8 |
| --- | --- |
| AUD-01 | Two-store attribution, unassigned history, refunds, collections, account isolation and archived history passed. Mixed fixtures intentionally contain unrelated and unattributed sales. |
| AUD-02, AUD-03, AUD-05, AUD-06 | Readiness, live validation, disabled methods, visibility, pricing changes, draft and suspended states and launch simulation passed. Actual activation needs one working fulfillment and payment path per store. |
| AUD-04, AUD-08, P0-11 | Manual and automatic COD, retries, deadline sweeps, late capture after expiry, pickup branch rules and duplicate collection prevention passed. |
| AUD-07 | Store-scoped tracking tests and browser monitoring with tracking off passed. Consent-gated test events were deduplicated. Provider acceptance remains open. |
| AUD-09 | Unsupported-item, serial selection, warranty and reversal scenarios passed at service level. Physical serial handling remains a pilot gate. |
| P0-10 | Unentitled access is denied and explicitly entitled creation works. Commercial plan assignment remains an owner decision. Standard seed plans still do not grant hosted storefront access automatically. |
| P0-12 | Publishing and snapshot restoration, stale saves and version history passed. Stock and orders stay independent of the design snapshot. |
| P0-13 | Address and remote-zone logic, threshold fees, pickup selection and branch capacity passed. |
| P0-14 | Online fulfillment improved from 7/8 with the expanded baseline fixture to 8/8. Offline replay, batch expiry, hold conflicts and receipt tests passed. Verify one real terminal disconnect and reconnect before relying on that path. |

Phase 0 reported website 39/39, shopper 5/5, selected POS 17/17, hosted platform 18/18, direct storefront 9/9 and ledger 4/5 initially, 5/5 with the correct fixture. The current counts are 47/47, 19/19, 23/23, 39/39, 9/9 and 5/5 respectively. Commerce and bundle suites remain 8/8 each. The suite contents have expanded.

## Commerce evidence

| Scenario | Expected and observed |
| --- | --- |
| Ten stock units and a retry | One original order followed by the same key returned the same sale ID. Of 16 concurrent new requests, nine succeeded and seven were refused for stock. Ten unique sales, ten units, ৳1,000 gross, zero stock and zero held units. |
| Attempt coverage | A stale quote plus the original, replay and burst produced 19 attempts, 11 accepted responses, one requote and ten distinct confirmed orders. No gateway errors in that baseline. Three synthetic server errors then triggered the checkout alert. |
| Finance exception | An injected ৳1 line discrepancy appeared in the POS queue and owner view. Two notification workers produced one owner notification. Reversing the synthetic change cleared the mismatch count. |
| Promotion and partial return | Two ৳100 units less ৳20 coupon, free shipping saving ৳60, ৳180 total, ৳90 for one returned unit. With stacking disabled the quote was ৳240. No false total alert. |
| Payment and ledger | COD posting example debited ৳90 cash and ৳10 fee against ৳100 receivable. Prepaid posting and reversal tests balanced. Capture replays, late verification, refunds and pending payment cancellation used synthetic payment responses. |
| Dispatch and returns | Courier booking, uncertain response recovery by invoice, webhooks, COD, fee and remittance matching, statement replay and partial returns passed. A manual statement is evidence only. Bank posting and further installments need Finance review. |
| Recovery | A deliberately reset checkout response preserved the same key after reload. A cancelled payment could restore the saved cart. A successful verification removed recovery access. Slowed provider work did not block the independent deadline task. |
| Domain and media | Local TXT resolver substitution exercised wrong and matching split TXT records. Certificate state was simulated. Signed browser upload, real HEAD method construction, wrong size and MIME rejection and duplicate registration used controlled responses. No public DNS, certificate or object write was made. |

## Response time and accessibility

| Controlled workload | Median | p95 |
| --- | ---: | ---: |
| Shopper home, production renderer, one fixture product | 23 ms | 31 ms |
| Product list, same fixture | 25 ms | 44 ms |
| Checkout shell, same fixture | 28 ms | 35 ms |
| API catalog, one product, eight simultaneous requests, 40 samples, main run | 143 ms | 168 ms |
| API checkout, 16 simultaneous requests, main run | 758 ms | 931 ms |

Renderer rows are 20 warm local requests each. They exclude real provider and network latency. The checkout race includes stock refusals. With only 16 samples the p95 is effectively the slowest request. Later reruns reached **2,270 ms checkout p95** and **266 ms catalog p95** under other build and test workloads. Use those variations as a warning against extrapolating peak throughput. The 20,000-product test verified exact IDs over 200 export pages, batched updates and targeted retry in about 33 seconds on the main run. It did not simulate 20,000 simultaneously purchasable items with media and variants.

Phase 0 had five sequential development requests per route and medians of 130, 97, 94 and 129 ms for home, products, checkout and merchant shell. These are different conditions. The merchant production shell was exercised in Chromium without a matched percentile series. Fix staging resources, catalog, order mix, database snapshot and concurrency, collect baseline and candidate percentiles and reject deterioration above 10% or unexplained data differences.

The shopper test exercised 375 × 810, 320-pixel reflow, 200% CSS zoom, keyboard submission, an injected 220 ms checkout delay and Chromium throttling at 150 ms latency, 125,000 bytes/s down and 62,500 bytes/s up. The sampled button contrast was 6.37 to 1. The theme now chooses a legible foreground for the primary action and configured body background. This is a sample, not full accessibility certification. Merchant and shopper browser journeys used generated API responses. The backend integration runs exercised PostgreSQL separately.

## Build and environment evidence

- Backend TypeScript checks and emitted build passed. Both Next.js builds passed, with isolated output used for production-mode browser checks. POS app TypeScript and Vite production build passed. Git whitespace check passed. Compose YAML and expected volume/build keys were parsed. Container execution was unavailable.
- POS emitted a large main asset warning, about 2.31 MB minified and 688 KB gzip. Measure first-load and route costs on pilot devices. Nonblocking toolchain warnings included Vite configuration loading, experimental Node storage, Rollup annotations and concurrent client queries in the fixture setup.
- A read-only check on local PostgreSQL showed 222 expected and applied migrations, no pending entries and no hash differences from 0215 onward. The only new migration, 0221, preserved 57 sales, aggregate final total, 34 products, payment and communication counts, and zero stores. The new counters were empty. This local check returned the expected hold status for zero current hosting candidates and zero published stores.
- Separate isolated PostgreSQL 18 tests used mock gateway, console email and synthetic tenants. The migration tool created a pre-0215 database, inserted an unassigned ৳123.45 sale, backed it up, migrated to 0221 twice, restored the original 215-entry database into another target and repeated the upgrade. Totals and unknown origin were preserved. The restore took 11.7 seconds and the drill 30.4 seconds. Both scratch databases were removed and the isolated cluster was stopped. Compose targets PostgreSQL 16. Repeat with that target and production-sized backups. No live database rollback was performed.
- The fixture inventory includes deliberately unmatched statements and unattributed transactions from independent suites. These are distinct from the clean reconciliation checks for the controlled checkout cohort. No inference about actual merchant settlement accuracy is possible from an installation without any hosted transactions.

## Reproduction and next gate

1. Provision a disposable local PostgreSQL test cluster. The integration suite resets selected test data. Use only a loopback database named **ezpos_test**, isolated credentials and media, test mode, INTEGRATION_TESTS=1, PAYMENT_PROVIDER=mock, console email and the same plan fixtures as the [Phase 0 recipe](ONLINE-STORE-PHASE-0-REPORT.md). Run the migration runner and initialize plan prerequisites. Never use live customer data or point these tests at production.
2. From ezPosBackend run the following two selections serially. The first command includes the scheduler test. Use Bash brace expansion or expand the file names when using another shell.

```bash
node --import tsx --test --test-force-exit --test-concurrency=1 src/test/{bundleE2eScenarios,commerce,exchanges,onlineOrderFulfillment,onlineOrderLedger,pricingPromotions,rbac,storefront,storefrontPlatform,phase2Comms,notifications,financeLedger,financeOverview,financeReports,pricing,pricingRules,offlineReplay,offlineTerminal}.integration.test.ts src/test/storefrontScheduler.test.ts
node --import tsx --test --test-force-exit --test-concurrency=1 src/test/{onlineProfitability,batchFefo,coupons,dataImportExport,subscriptionCore,pricingApply,pricingGroups,pricingOverride,pricingReports}.integration.test.ts
node scripts/qualify-store-migrations.mjs
```

3. The migration rehearsal needs local PostgreSQL client tools, a nondefault port, database creation rights on the scratch instance and the exact 0221 release journal. It uses separate randomly named targets. The [preflight](../ezPosBackend/scripts/storefront-preflight.mjs) is the separate read-only inventory for a deployed environment.
4. Run Vitest in both Next apps. In pos run the online-orders and PermissionGuard selections plus offline sync, receipt, delivery, axios offline and OfflineSaleRecordedDialog tests. Run backend and POS TypeScript checks, Vite build and both Next builds. Set EZPOS_QUALIFICATION_BUILD=1 during Next build and start to use the isolated output.
5. With Playwright Chromium installed, serve the built merchant app on a free localhost port 3001. From pos run `node store-workspace-smoke.mjs` and `node store-editor-smoke.mjs`. Run `node store-shopper-smoke.mjs` with NODE_ENV=production and EZPOS_QUALIFICATION_BUILD=1. The shopper script starts an isolated renderer and fixture endpoint.
6. Before pilot approval record the exact release revision, target infrastructure check, actual support rota, rollback build, representative device results, provider evidence, matched p95 comparison, first participating shop and enabled methods. Execute the [staged rollout and stop rules](ONLINE-STORE-OPERATIONS.md). No percentage score substitutes for these gates.
