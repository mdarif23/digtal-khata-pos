# Phase 12 · Online store and POS commercial workflow review

13 December 2026 · Local qualification · Bangladesh time

**Decision — continue local acceptance work. Keep rollout and real transactions on hold.** The local checks support the scenarios below. External providers, real equipment, merchant approval and the target environment still need verification. No deployment, staging change, real charge, courier booking, customer message or Phase 13 work was performed.

[Phase 11 findings](ONLINE-STORE-PHASE-11-REPORT.md) · [Selected test results](ONLINE-STORE-PHASE-12-TESTS.txt) · [Measured load](ONLINE-STORE-PHASE-12-LOAD.json)

## What changed and how it was verified

This work uses the existing Express and Drizzle services, PostgreSQL, the Next.js merchant and shopper apps, and the React POS with TanStack Query, Zustand and IndexedDB. It keeps the same order, sale, ledger, permissions, stock and offline sync records. No new service, database migration, live secret or third-party account is required for the local changes.

| Workstream | Result and evidence |
| --- | --- |
| 12.1 Merchant setup | The [dashboard](../apps/website/src/components/account/store-dashboard.tsx) points to the first launch problem. The [readiness panel](../apps/website/src/components/account/store-readiness.tsx) supports a test on a live store for managers, enforces 1–99 whole units, reports failures and blocks repeated clicks during a request. A browser created a store, ran the simulation, checked zero sales and published locally. Fixture checks covered draft, pause, suspension, multiple stores, access and recovery. |
| 12.2 Commercial UX | Setup now leads to an actionable test. Handover separates money, dispatch, reservations, courier payouts, customer messages and checkout alerts. English and Bangla guidance includes the store reference and safe support instructions. Links retain store context and only appear for staff with order access. Three [render tests](../apps/website/src/components/account/store-handover.test.tsx) cover roles, missing data and language. |
| 12.3 Buying journey | [Hosted qualification](../apps/web-pos/e2e/hosted-merchant.qualification.ts) covers publication, member and guest order paths, campaign attribution, a coupon, corrected quote, explicit acceptance, tracking, COD fulfillment and returns. Guest response loss exercises replay with the same key. A wrong phone number does not reveal the invoice. |
| 12.4 Branches and registers | A transfer between two locations checked both in-transit and received balances. Two cashier accounts operated distinct drawers. The wrong location returned 403. A cashier's sold-item history was checked for branch filtering and cost removal. Two browsers also competed for one remaining unit. |
| 12.5 Payments and refunds | [Checkout](../apps/storefront/src/components/checkout-form.tsx) explains proportional delivery refunds in both languages when delivery costs money. The dashboard uses net sales including shipping and excluding VAT. The scenario checks partial and full returns, cash collection and drawer impact. Payment cancellation, expiry, callback validation, denied actions and retries have local tests. Existing refund math was preserved pending merchant approval. |
| 12.6 Courier and COD | Used the existing fulfillment and finance flows. Tests cover supplier response handling, COD collection, Steadfast Excel and CSV statement matching, remittance replay, fees, returns and reversal. Handover directs staff to match open payouts against deposits. Actual provider delivery and bank credit are unverified. |
| 12.7 Offline | [Grant service](../apps/api/src/modules/offline/offline.service.ts) keeps the stock locks, expiry and unique terminal allocation. It reads stock separately and upserts grants together. [Browser preparation](../apps/web-pos/src/features/pos/offline/allocations.ts) requests up to 2,000 variants at a time, builds the replacement before committing and checks for intervening sales. The initial catalog triggers preparation even if it arrives after bootstrap. The watcher renews expiring grants while online and limits simultaneous batch lookups to eight. [Legacy handling](../apps/web-pos/src/features/pos/offline/db.ts) is described below. |
| 12.8 Large lists | [Catalog API](../apps/api/src/modules/products/products.controller.ts) supports an optional increasing ID cursor, retains legacy list callers and preserves cost and location checks. [POS adapter](../apps/web-pos/src/features/products/product.api.ts) validates page order and combines complete pages. [Sales history](../apps/api/src/modules/sales/sales.service.ts) restricts invoices to allowed branches before fetching lines within one consistent read. [Startup](../apps/web-pos/src/hooks/useInitializeApp.ts) defers sales history and checks permissions before prefetch. The customer card only requests dues for an eligible operator and selected customer. It no longer describes an unknown balance as zero. |
| 12.9 Mobile and access | Chromium covered 320 px tracking and checkout, 375 px merchant workspace, 200% CSS zoom, keyboard navigation, Bangla text, pickup switching, a late quote, and payment cancellation. The checkout button contrast measured 6.37 to 1 on the fixture. Checkout status announcements and policy navigation have accessible labels. These are targeted checks. Real devices, independent screen reader review and comprehensive accessibility certification remain open. |
| 12.10 Commercial day | The member scenario combines shopper and staff screens with real local APIs and SQL assertions. It includes direct fixture creation of terminal identities. The table below shows the figures from one synthetic trading day. |
| 12.11 Operations and support | Staff can open the handover, follow the relevant queue, verify money and stock, and share a reference without credentials. It reuses existing operations data. It does not introduce a background pager, delivery guarantee or permanent signed shift record. Local scheduling tests cover delayed work, overlap protection and recovery after failure. |
| 12.12 Regression | Local builds, type checks, API and UI suites, PostgreSQL reconciliation, browser journeys and mixed traffic are summarized below. |

### What the commercial references influenced

[Shopify's POS launch checklist](https://help.shopify.com/en/manual/intro-to-shopify/shopify-pos-launch-checklist) informed the setup and test flow. [Square's cash drawer sessions](https://squareup.com/help/us/en/article/8344-start-and-end-a-cash-drawer-session) informed the opening, expected cash and physical count checks. [Square's restaurant shift report](https://squareup.com/help/us/en/article/8140-run-shift-report-with-square-for-restaurants) provided a reference for unresolved work at shift close. These are workflow comparisons. They do not establish feature parity, regulatory compliance or comparable production capacity.

## Trading day reconciliation

The owner started the drawer at ৳500. Finance opened with ৳1,000 cash and ৳400 inventory against ৳1,400 capital. The drawer float is a count of cash on hand, separate from revenue. The order had two ৳100 units, a ৳20 coupon and ৳60 shipping. The customer accepted ৳240. One unit returned with ৳90 of product value and ৳30 of shipping.

| Check | Expected and observed |
| --- | --- |
| Hosted channel | ৳240 COD collected less ৳120 refunded gives ৳120 net sales. Counter activity did not change the store's net figure. |
| Owner counter | One ৳100 sale took ৳40 immediately and ৳60 later. Two simultaneous attempts at the same collection posted once. |
| Owner drawer | ৳500 + ৳240 − ৳120 + ৳40 + ৳60 = ৳720. Difference ৳0. |
| Transfer | 10 opening units − 2 sold + 1 restocked − 1 counter sale = 8 units. Four shipped to Riverside. Source and destination had 4 and 0 available in transit, then 4 and 4 after receipt. |
| Two cashiers | One connected sale and one submitted through offline sync, each ৳100. Replaying the offline request returned the same sale. The drawers closed at ৳300 and ৳400 from opening amounts of ৳200 and ৳300. Both differences were zero. |
| All channels | Four sales. Cash collected ৳540, refunds ৳120, net revenue ৳420, cost of goods sold ৳160 and gross profit ৳260 before other expenses. Drawer totals rose by ৳420. |
| Closing controls | No unpaid balance, reserved units or recorded sync conflict. Three units in each location and six across the remaining inventory batches. Posted debits equaled credits. All eight posted journals balanced individually. |
| Separate guest fixture | Two returns of ৳120 restored all ten units. Refunds totaled ৳240 and net sales and outstanding amounts both reached zero. Excluded from the member totals. |

## Handling a lost connection or an older till

- Bind the correct operator, business, location and terminal while online. Confirm the latest catalog and allowance refresh before disconnecting. The product, customer and batch caches now use the register scope. An older cache is ignored until the first connected refresh. A missing, blocked, invalid or expired grant stops the offline sale. Server stock and permissions are checked again on sync.
- Two real Chromium tabs shared one IndexedDB database for the offline test. Only one could consume the last three available units. The second attempt and duplicate sale were rejected. With simulated grant responses, 4,001 allowances took three pages. An interrupted second request left the prior complete client snapshot intact. Each server request still commits independently. The server rechecks any later sync.
- Unassigned legacy records stay out of normal history and automatic replay. Preserve browser storage. A manager with `pos_terminal.manage` on the original bound register should verify the merchant, operator, receipt, location and pending transaction against the server. In [Sync history](../apps/web-pos/src/features/pos/components/pos/SyncStatus.tsx), enter the full copied reference and matching total, confirm the identity and move the sale to review. Check for a prior posting before retrying once with the original key.
- A short printed reference is insufficient. Missing historic ownership cannot be reconstructed with certainty. An amount match alone is insufficient. Records with contradictory tags, missing evidence or unsupported operation types must stay isolated for support. A pending older sale can prevent replenishment of allowances. Do not clear storage or create a replacement sale to work around it.
- Serial-tracked or otherwise blocked products still require a connection. The existing offline batch snapshot is limited to the first 500 batch variants. A missing eligible batch must be handled online. No result here establishes durability after a browser storage purge, concurrent use of two real devices or a power outage.

## Performance and failures investigated

[Reproducible load scenario](../apps/web-pos/e2e/core-pos-load.spec.ts) · [Final timing data](ONLINE-STORE-PHASE-12-LOAD.json)

The fixture seeded 10,000 catalog products and 12,500 variants, plus one selling product with one variant. It added 6,000 sales with 18,000 lines and 2,000 purchases with 12,000 lines. The JSON seed counts exclude the extra selling product. All measured times are for this local machine. The mixed reads used the existing full-list endpoints.

| Observation | Final result |
| --- | --- |
| Eight cashiers × ten sales each | 80 unique successful sales, 8.27 seconds of mixed activity, 9.7 checkouts/s. Median 565 ms, p95 1,011 ms, maximum 1,179 ms. Payments and selling stock reconciled. |
| Concurrent reads | Six samples per list. p95 values were 2,013 ms for catalog, 1,643 ms for sales history, 372 ms for purchase summaries and 1,713 ms for receiving items. All returned successfully. With six samples p95 is the slowest observation. |
| Larger purchases | Five 80-line orders and corresponding receipts. p95 was 49 ms to create and 283 ms to receive. The SQL check reconciled accepted quantities. |
| Catalog paging | The legacy response was 9,566,770 bytes in 333 ms. All 21 pages matched the legacy payload item for item on an unchanged catalog. Maximum page 478,381 bytes, approximately 95% smaller. First page 63 ms, page p95 61 ms, combined 9,567,419 bytes in 1,094 ms. Invalid and duplicate parameters returned 400. The cashier's page omitted purchase cost. |
| Offline preparation | 2,001 requested variants were returned in groups of 2,000 and one. The two API calls took 380 and 31 ms. The second response contained only the requested variant. |
| Browser samples | From filling search to seeing the sale item took 1,021 ms, then 158 ms to add it. Searches on catalog, sales history and purchase list took 1,663, 941 and 558 ms respectively. These are individual observations. |

**The smaller pages have a cost.** The current POS consumes a complete in-memory list and waits for all pages. Total bytes were slightly higher and completion took about 3.3 times the legacy request in the direct comparison. The benefit is bounded response size and retention of the last complete cache during a network failure. Each page has a consistent database read. A price or stock change during paging can cross page snapshots. Final checkout uses server validation. Full history and receiving payloads still warrant pagination for much larger stores.

**What failed during development.** An initial fixture used invalid SQL for creating a test register. That was separated from the subsequent read. The typed test header also needed to allow authorization after staff login. A fresh bulk import then exposed a 12-second sales-history request timeout. A query plan for a tenant with sparse statistics estimated two rows and used a nested join with a materialized tenant line list. The new read filters accessible invoices first, loads the matching lines once and combines them by ID. The same separation was applied to stock reads during allocation. The final warm sales-history p95 was 396 ms over 12 samples.

An intermediate cashier browser timed out filling search. The precise cause was not isolated. The allocation fixture was moved after browser measurements to avoid changing terminal state before checkout. The next successful run exposed four avoidable 403 responses for purchase and ledger data. The final check asserts that the cashier made none of those requests or a sales-history request before the search succeeded. The last two load runs passed the browser workflow. Timings vary with background load. No request timeout was raised to obtain a pass.

## Evidence and limits

| Check | Passing cases |
| --- | ---: |
| Backend integration and scheduling, six groups | 377 |
| Checkout queue, sales validation, courier and payment contract fixtures | 22 |
| POS targeted Vitest suites | 155 |
| Merchant website Vitest | 50 |
| Shopper site Vitest | 19 |
| Hardware bridge tests using local fixtures | 21 |
| Playwright member, guest, last-unit race and large mixed workload | 4 |
| **Total runner cases** | **648** |

The count excludes retries, superseded runs and repeat verification of the 40 offline and terminal tests. Separately, 33 scripted browser checkpoints passed across workspace and editor (19), shopper (10) and IndexedDB (4). The shell and checkout fixture scripts use simulated APIs. The four integrated Playwright scenarios use the local services and PostgreSQL. The reported tests are scoped to this work and cover a subset of repository suites. No five-minute soak, full backup restoration, upgrade from an old schema or physical peripheral run was repeated in this phase. See the [prior recovery rehearsal](ONLINE-STORE-PHASE-11-REPORT.md) for the earlier evidence.

Both Next.js production builds, the POS Vite build and TypeScript checks for backend, POS and the browser scenarios passed. The existing main POS JavaScript chunk still exceeds the Vite warning threshold, about 1.53 MB minified and 480 KB gzipped. Local runs also reported dependency annotation, tooling deprecation, terminal color and test localStorage warnings. No concurrent PostgreSQL client query warning appeared in the regression groups. The denied cross-branch request, tracking mismatch, quote conflict and deliberately lost response are expected negative tests.

### Reproduction on a disposable machine

Use the [isolated setup instructions](ONLINE-STORE-PHASE-10-REPORT.md) and [build and browser instructions](ONLINE-STORE-PHASE-11-REPORT.md). Use a fresh loopback PostgreSQL 16 database named `ezpos_test`, seed the test trial, and use separate media and build directories. These tests insert synthetic business records. Only use the disposable database. The local run used PostgreSQL 16.16, 224 migrations, console email, mock payments and disabled background jobs. Chromium connected to the local backend, merchant site, shop and POS on ports 3000, 3001, 3002 and 5173.

Backend groups, using the previous report's helper, with the TypeScript loader and a single worker per group

```powershell
Invoke-LocalStoreChecks "offlineTerminal offlineReplay multiTerminal terminals"
Invoke-LocalStoreChecks "storefrontPlatform cashRegisters onlineOrderLedger onlineOrderFulfillment orderAssignment storefront"
Invoke-LocalStoreChecks "cashManagement commerce exchanges locations onlineProfitability rbac stockTransfers storefrontScheduler financeLedger financeOverview financeReports due-management"
Invoke-LocalStoreChecks "payments webhooks saleIntents salesUom salesReportingAmounts"
Invoke-LocalStoreChecks "batchFefo purchaseList purchasesReceive purchaseLifecycle"
Invoke-LocalStoreChecks "reportingConsistency saleVoid variantVisibility"
node --import tsx --test --test-concurrency=1 --test-force-exit src/modules/sales/checkoutQueue.test.ts src/modules/sales/sales.validation.test.ts src/modules/commerce/steadfast.client.test.ts src/modules/subscriptions/gateway-contract.test.ts
```

Run the full Vitest command in each Next app and the bridge tests from the bridge folder. In the POS folder with isolated services and the appropriate local build variables

```powershell
node node_modules/vitest/vitest.mjs run --maxWorkers=2 src/features/online-orders offline PermissionGuard register delivery receipt barcodes terminalBinding useProducts useCustomers useSales CartItems
node offline-allowance-smoke.mjs
node store-shopper-smoke.mjs
# Only while the isolated website runs on 3001
node store-workspace-smoke.mjs
node store-editor-smoke.mjs
# Stop that website before Playwright starts its own four servers
$env:MERCHANT_GUEST='0'
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts
$env:MERCHANT_GUEST='1'
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts
$env:E2E_CORE_POS_LOAD='1'
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts --grep "two browser cashiers|measures large catalogs"
```

## Before authorizing a pilot

1. **Merchant and finance** should approve the proportional shipping rule, the customer wording and the revenue breakdown. Compare a real statement, deposit, fee, failed delivery and refund against the provider records in an authorized test environment.
2. **Payment and courier operators** should validate issued credentials, signed callbacks, delayed and duplicate notifications, cancellation, reversal, booking recovery and payout matching. Local contracts cannot confirm provider or bank behavior.
3. **Branch managers** should reconcile existing unassigned records before changing tills, test two physical registers, receipt printers, scanners, scales and drawers, then exercise network loss, restart and operator handover. Verify the counted float independently.
4. **Operations** should rehearse the actual DNS, TLS, reverse proxy, mail, media storage, alert delivery, restore and rollback procedures. Review slow-client performance with the merchant's large catalog. Repeat sustained traffic and concurrent catalog edits on representative infrastructure.
5. **Stop criteria** include duplicate charges, unexplained stock or cash differences, a cross-store data disclosure, missed settlement or unexplained offline replay. Pause new orders for the affected store, preserve receipts and sync records, verify external status before retry, and reconcile the order, drawer, ledger and stock with an assigned owner. Keep the new API compatible with older clients, retain browser data, and use the [Phase 11 rollback checklist](ONLINE-STORE-PHASE-11-REPORT.md) for a controlled recovery decision.

This report ends Phase 12 local work. Deployment and Phase 13 require a separate decision.
