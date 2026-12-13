# Phase 10 · Commercial operations and local qualification

13 December 2026 · Asia/Dhaka

**Decision — keep real trading and deployment on hold.** The local store, POS, register and refund paths reconciled. Checkout latency under simultaneous load and the commercial delivery-refund policy remain open decisions. No staging deployment, production changes, real charges, courier bookings or customer messages were made. Phase 11 has not started.

This report builds on [Phase 9](ONLINE-STORE-PHASE-9-REPORT.md). See [selected test output](ONLINE-STORE-PHASE-10-TESTS.txt) and [load measurements](ONLINE-STORE-PHASE-10-LOAD.json). All figures below use synthetic businesses on a new local PostgreSQL 18.6 cluster. The browser runs used local builds, the existing API in test mode, mock payments and console email. The tests used records created in the isolated database. They did not import merchant data.

## Results by stage

| Stage | Work performed | Evidence and limits |
| --- | --- | --- |
| 10.1 · Branch inventory | Checked storefront routing, pickup eligibility, reservation movement and FIFO stock by branch. | The two-channel race exhausted one unit at the selling branch. The other branch retained all four units in both inventory and batches. Existing transfer coverage includes partial receiving, reversals and serials. |
| 10.2 · Simultaneous sales | Raced POS and hosted checkout against the same last unit. Repeated separately with two real Chromium cashier contexts. Tested a queued POS submission against a hosted hold. | One sale won each last-unit race. During the hold, POS returned 409 and posted zero payments. Repeating cancellation released the hold once. Replaying the POS submission then produced one sale, one payment and zero remaining stock. |
| 10.3 · Staff roles | Preserved separate role and location checks. Scoped the assignee picker, rechecked the target employee’s branch and evaluated the order location under the assignment lock. | Same-branch manager allowed. Cashier assignment denied. Another branch’s manager was excluded from the list, rejected as a target and could not assign the order. Packing staff could process but could not publish, read analytics or record payment. |
| 10.4 · Delivery exceptions | Tested rejection, cancellation, failed delivery, reattempt, split collection, pickup, statement replay, return inspection and refund. | A delivery failure made no cash movement. Retrying after reattempt resulted in one delivery. Courier interactions used local data and existing provider simulations. |
| 10.5 · Returns and exchanges | Replaced the browser test’s direct first refund call with the POS return dialog. Replayed the submitted request and tested a second legitimate unit return. Ran exchange and refund-method regression tests. | The registered shopper returned one unit. The guest returned both in two steps. Approval alone posted nothing. Equal, higher and lower priced exchanges passed in the existing exchange service. No new checkout exchange feature was introduced. |
| 10.6 · Cash reconciliation | Connected manual cash COD, pickup and pending-order cash collection to the existing payment and register transaction. Added safe COD retries and strict drawer checks. | Three closing scenarios had zero variance. Actual session and payment rows were checked. A closing count was supplied through the session API. No physical till or printer was used. |
| 10.7 · Interrupted sales | Dropped a browser response after the real API committed the checkout. Repeated it through the shopper page. Exercised POS replay, disjoint offline allowances, drawer replay and conflict handling. | The customer saw an unknown-result message and recovered the original invoice. The offline terminal’s optional open mode can still record negative stock with a review conflict. Use allocation mode where overselling is unacceptable. |
| 10.8 · Load | Ran catalog, checkout, purchase, receiving and concurrent cashier scenarios. Removed redundant expiry lookups for non-batch purchase lines. | The original receiving read hit the 12 s test deadline. The repeat passed without increasing that deadline. See timings below. |
| 10.9 · Mobile and language | Localized order, payment, fulfillment, pickup and courier status text. Added keyboard form submission, status announcements, line wrapping, and clearing a previous result when details change. | Checked English and Bangla tracking in Chromium, including Enter, wrong phone, 320 px width, clearing results, zoom, reduced network speed and checkout recovery. Physical phones and assistive technology remain untested. |
| 10.10 · Regression | Rebuilt the merchant portal, customer storefront and POS. Ran targeted backend, browser, UI and type checks. Fixed the shopper smoke runner so an exception during a test cannot be hidden by failure logging. | Counts exclude failed diagnostic runs and repeat executions of the same suite. The selection covers commercial operations. Unrelated repository tests were outside this run. |

## Cash and refund findings

The original API accepted cash without a drawer even when the business had enabled mandatory drawers. The failing test got HTTP 200 instead of 409. This could leave a paid invoice and a short drawer report.

The [register service](../ezPosBackend/src/modules/cashRegisters/cashRegisters.service.ts) now uses the same payment reference and transaction for staff cash collections. The [delivery service](../ezPosBackend/src/modules/commerce/fulfillment.service.ts), [pickup service](../ezPosBackend/src/modules/commerce/pickup.service.ts) and [order payment path](../ezPosBackend/src/modules/commerce/orders.service.ts) reuse it. A missing mandatory drawer rolls the transaction back. Where drawers are optional, an unmatched staff cash collection creates an audit entry. Online-only businesses retain their existing drawer exemption. Noncash tender does not enter the drawer.

| Scenario | Opening | Cash in | Cash refunded | Expected | Counted | Difference | Final stock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Registered shopper · one unit returned | ৳500 | ৳240 | ৳120 | ৳620 | ৳620 | ৳0 | 9 of 10 |
| Guest · both units returned | ৳500 | ৳240 | ৳240 | ৳500 | ৳500 | ৳0 | 10 of 10 |
| Reattempt, split COD and pickup | ৳500 | ৳250 | ৳100 | ৳650 | ৳650 | ৳0 | 4 of 6 |

The third case collected ৳75 twice as two separate cash installments, ৳50 by card and ৳100 at pickup. A concurrent retry of the first installment posted once. Reusing its key with a different amount failed. Pickup confirmation and refund retries also posted once.

**API compatibility.** The POS supplies a UUID in `idempotencyKey` for COD collection. A partial hosted COD payment now requires one. Integrations sending partial COD amounts must generate a fresh UUID for a new installment and reuse the same UUID and details on a retry. An identical replay returns success. A changed payment with the same key is rejected. Existing full-payment clients can still submit without a key. The payment table already had the necessary columns. No migration was added.

**Delivery-refund decision.** The original ৳240 order included two ৳100 products, a ৳20 discount and ৳60 delivery. The existing proportional refund pays ৳120 per returned unit. That includes ৳30 of delivery. After one return the report shows ৳60 gross shipping and ৳60 net merchandise. After both it can show negative ৳60 net merchandise offset by ৳60 gross shipping. The combined amount reconciles to the cash retained. The [POS dialog](../pos/src/features/online-orders/components/SteadfastReturnDialog.tsx) and [merchant report](../ezPosWebsite/src/components/account/store-analytics.tsx) now explain the allocation. No refund amount or accounting rule changed. Decide whether to retain this policy before selling to customers.

## Performance

The [receiving query](../ezPosBackend/src/modules/inventory/batchExpiry.ts) now skips three correlated policy lookups when the joined product has no batch tracking. On the same 12,000-line fixture, separate SQL plans recorded 144,725 shared buffer hits and 167.545 ms before, then 725 hits and 44.756 ms after. These warm plan timings do not isolate all causes of the original cold HTTP timeout. Batch expiry and purchase receiving tests passed.

The burst used 10,000 seeded catalog products plus one selling product, 6,000 historical sales, 18,000 sale lines, 2,000 purchase orders and 12,000 purchase lines. Eight cashiers each submitted ten sales against the same stocked variant. The test checked 80 distinct sales, ৳8,000 in payments and 420 units remaining from 500. Five 80-line purchase orders also reconciled to 400 receiving records and 800 units.

| Burst workload | Samples | Median | p95 |
| --- | ---: | ---: | ---: |
| Mixed cashier checkout | 80 | 254 ms | 5,854 ms |
| Mixed catalog reads | 6 | 975 ms | 1,798 ms |
| Mixed sales history reads | 6 | 1,087 ms | 1,323 ms |
| Mixed purchase list reads | 6 | 626 ms | 835 ms |
| Mixed receiving reads | 6 | 687 ms | 935 ms |
| Warm receiving reads | 12 | 276 ms | 385 ms |

Browser product search took 1,113 ms at checkout and adding a result took 265 ms. POS still emits a large main asset of roughly 2.31 MB minified. The small samples give a local point of comparison only. The slowest checkout group deserves further profiling before broad rollout. During mixed load PostgreSQL showed concurrent sales waiting on the same product and variant rows. Keep the stock protection intact when tuning this path.

### Five-minute workload

Eight cashier clients each attempted one sale per second, staggered by 125 ms. Each of the 5 list readers requested data every three seconds. Slow requests could delay the next attempt. Some local regression and type checks ran concurrently near the start.

| Workload | Requests | Median | p95 | Failed |
| --- | ---: | ---: | ---: | ---: |
| checkout | 2,365 | 160 ms | 825 ms | 0 |
| catalog | 100 | 299 ms | 592 ms | 0 |
| salesHistory | 100 | 524 ms | 1,227 ms | 0 |
| purchaseList | 100 | 55 ms | 536 ms | 0 |
| purchaseSearch | 100 | 50 ms | 94 ms | 0 |
| receivingItems | 100 | 258 ms | 470 ms | 0 |

The database contained 8,365 sales including the 6,000 historical records. The 2,365 new sales had 2,365 payments totaling ৳236,500. Stock fell from 5,000 to 2,635 units, exactly matching the sales. Checkout p99 was 1,320 ms and the maximum was 2,201 ms. Minute-by-minute checkout p95 values were 1,322 ms, 505 ms, 350 ms, 461 ms, 539 ms.

The five-minute test paced requests. The burst submitted the next sale immediately after the last response. The different arrival patterns and clients prevent a direct before-and-after comparison. Agree on an acceptable checkout delay and repeat both workloads on representative hardware before deciding on capacity.

## Verification and repeatability

The final selections contained **279 backend checks** and **135 frontend checks**. The Playwright journeys and workload checks are counted separately.

| Selection | Passed |
| --- | ---: |
| Storefront platform, register sessions, fulfillment, online ledger and assignment | 69 |
| Cash management, commerce, exchanges, finance, locations, offline replay, offline terminals, online profitability, RBAC, transfers, storefront API and scheduler | 137 |
| Batch expiry, purchase lifecycle, purchase list and receiving | 73 |
| POS order, receipt, permission, delivery and offline selection | 69 |
| Storefront | 19 |
| Merchant portal | 47 |

Backend TypeScript passed with a 6144 MiB heap limit. POS app TypeScript and the merchant test harness passed separately. Both Next.js builds, Vite production build and whitespace checks passed. The [shopper fixture](../pos/store-shopper-smoke.mjs) completed all ten checks. Simulated provider responses in that fixture are independent of the real local checkout journeys.

### What was corrected during testing

- A manager assignment test expected success with no assigned branch. The fixture now explicitly grants the right location. The revised [role tests](../ezPosBackend/src/test/orderAssignment.integration.test.ts) check both the positive case and a different branch. The [service](../ezPosBackend/src/modules/commerce/orders.service.ts) enforces the location check on writes, independently of the POS picker.
- The first cash test demonstrated the missing drawer check. The final [cross-channel tests](../ezPosBackend/src/test/storefrontPlatform.integration.test.ts) also cover split retries and a held unit racing a queued sale.
- The first large fixture timed out on the receiving list. The revised run used the same 12-second request limit. A POS dialog test initially put the example fee on the wrong order. Correcting that test fixture made the hosted policy assertion exercise the actual displayed fee.
- An earlier smoke command returned success before the final checks appeared. Its error handler referenced a page variable outside its scope. The test now sets failure status before diagnostics and tolerates an unavailable page. The evidence includes the final recovery check.

### Repeat locally

Use a **new disposable** PostgreSQL cluster with psql on PATH. Install the repository dependencies and Playwright Chromium. Set DATABASE_URL and E2E_DATABASE_URL to the same local PostgreSQL URL with host 127.0.0.1, an explicit port and database ezpos_test. Use isolated local media and secrets, NODE_ENV=test, INTEGRATION_TESTS=1, mock payment, console email and disabled jobs and external sync. These suites seed and update test subscriptions and create substantial synthetic history. Never use the normal merchant database.

From ezPosBackend run the migrations and the shared free-trial fixture before running the three test groups serially. The following PowerShell commands describe the selections.

```powershell
node scripts/migrate.mjs
node --import tsx --input-type=module -e "import setup from '../pos/e2e/global-setup.ts';setup()"
function Invoke-LocalStoreChecks([string]$Names) {
  $files = foreach ($name in $Names.Split(" ")) {
    if ($name -eq "storefrontScheduler") { "src/test/$name.test.ts" }
    else { "src/test/$name.integration.test.ts" }
  }
  node --import tsx --test --test-concurrency=1 --test-force-exit @files
  if ($LASTEXITCODE) { throw "Integration checks failed" }
}
Invoke-LocalStoreChecks "storefrontPlatform cashRegisters onlineOrderLedger onlineOrderFulfillment orderAssignment"
Invoke-LocalStoreChecks "cashManagement commerce exchanges locations offlineReplay offlineTerminal onlineProfitability rbac stockTransfers storefront storefrontScheduler financeLedger financeOverview financeReports"
Invoke-LocalStoreChecks "batchFefo purchaseList purchasesReceive purchaseLifecycle"
node --max-old-space-size=6144 node_modules/typescript/bin/tsc --noEmit
```

Run Vitest in each Next app. From pos use `node node_modules/vitest/vitest.mjs run --maxWorkers=2 src/features/online-orders offline PermissionGuard register delivery receipt` and `node node_modules/typescript/bin/tsc -p tsconfig.app.json --noEmit`. Use the [Phase 9 build recipe](ONLINE-STORE-PHASE-9-REPORT.md) for isolated production builds. Leave ports 3000, 3001, 3002 and 5173 free. Run [the merchant configuration](../pos/playwright.merchant.config.ts) from pos with the same E2E_DATABASE_URL. No deployed server is needed.

```powershell
$env:MERCHANT_GUEST = "1"
npm run test:merchant
$env:MERCHANT_GUEST = "0"
npm run test:merchant
$env:E2E_CORE_POS_LOAD = "1"
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts --grep "two browser cashiers|measures large catalogs" --output test-results/burst
$env:E2E_CORE_POS_SUSTAINED = "1"
$env:E2E_CORE_POS_LOAD_MINUTES = "5"
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts --grep "sustains mixed core POS traffic" --output test-results/steady
$env:EZPOS_QUALIFICATION_BUILD = "1"
$env:NODE_ENV = "production"
node store-shopper-smoke.mjs
```

Use a dedicated shell so test variables do not affect everyday development. Save the Playwright measurements before rerunning a selection. Stop the disposable cluster when finished.

## Limits and next decision

- **Keep deployment paused.** The [Phase 8 release gates](ONLINE-STORE-PHASE-8-REPORT.md) still apply. Real payment callbacks, courier remittances, notification delivery, production network latency, target PostgreSQL 16, backup restoration on that target and physical device testing are outside this exercise.
- Confirm delivery-fee refund and financial display policy. The current proportional allocation remains in place. The return dialog explains the policy. It relies on the existing server calculation for the exact payout.
- Cash sales and refunds in the integrated browser runs used the merchant owner’s POS session. Restricted roles, two cashiers and branch denials were tested separately. There was no staffed shift or physical cash handover.
- The app still emits a PostgreSQL client warning for overlapping queries on one client during tests. Review before upgrading the driver. Monitor POS main bundle size and profile the slower checkout requests before any public pilot.
- Phase 11 has not been started.
