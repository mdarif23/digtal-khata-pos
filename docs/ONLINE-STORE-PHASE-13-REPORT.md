# Phase 13 · Commercial acceptance and production readiness

13 December 2026 · Local testing only · Asia/Dhaka

**Decision — hold public release.** The new code and local results are suitable for review. They do not establish that the live merchant account, settlement bank, courier, physical equipment or infrastructure are ready. No deployment, external provider transaction, real courier booking or Phase 14 work was performed.

[Phase 12 baseline](ONLINE-STORE-PHASE-12-REPORT.md) · [Test evidence](ONLINE-STORE-PHASE-13-TESTS.txt) · [Five-minute traffic](ONLINE-STORE-PHASE-13-SUSTAINED.json) · [Shared-machine burst](ONLINE-STORE-PHASE-13-SHARED-LOAD.json) · [Dedicated burst](ONLINE-STORE-PHASE-13-LOAD.json)

## Architecture and implementation

This work keeps the existing Express routes, PostgreSQL and Drizzle transactions, shared online and POS sales ledger, Next.js merchant and shopper applications, and the React POS. The POS continues to use TanStack Query, Zustand and IndexedDB. No new cache server, payment service, separate sales ledger or dependency is required.

| Phase | Finding and change | Verification |
| --- | --- | --- |
| 13.1 Architecture | Phase 12 left the POS waiting for a complete catalog, sorting and filtering the entire sales history in the browser, and issuing large receiving reads. The purchase list was already paged. The receipt screen used a different summary capped at 500, so older orders could be missing there. | Traced route, query, persistence, RBAC and accounting paths. Installed 226 migrations on a clean scratch database and applied the two new migrations in sequence after the Phase 12 baseline on another. |
| 13.2 Catalog | [Checkout](../apps/web-pos/src/features/pos/components/pos/ProductList.tsx) renders 48 cards per page, builds searchable product text once per list change and shows an initial live lookup of up to 12 products during startup. Names, SKUs and barcodes use the active business. Initial matches cannot grant offline stock or replace the complete catalog. [Stock edits](../apps/web-pos/src/features/products/hooks/useProducts.ts) copy only the affected product and variant instead of cloning every object. | Checked 50,001 products, 62,501 variants, 101 contiguous pages, a cashier's SKU lookup and cost removal. Full-list versus paged results were compared on unchanged data. Loading stock and searching an already available catalog are measured separately. |
| 13.3 History | [Sales API](../apps/api/src/modules/sales/sales.service.ts) applies branch access, date, refund and text filters before paging whole invoices. Receipt details are fetched in one consistent read. The [UI](../apps/web-pos/src/features/pos/pages/Sales.tsx) requests 25 invoices with cancellable requests. Totals and sorting apply to the displayed page. [Receiving](../apps/web-pos/src/features/purchases/pages/ReceiveItems.tsx) now fetches only the chosen purchase and its lines. Non-paged callers keep the original contracts. | Two adjacent pages had 50 distinct receipts. Searching the oldest invoice returned all three lines. Invalid page size and invalid purchase ID were rejected. The oldest of 2,000 purchase orders opened with its six lines. |
| 13.4 Startup | The [POS route](../apps/web-pos/src/routes/AppRoutes.tsx) loads checkout separately. [Initialization](../apps/web-pos/src/hooks/useInitializeApp.ts) avoids checkout prefetch on other entry points. Removed blanket purchase list, receiving and return-history downloads from startup and receiving mutations. | Built POS, checked asset size and used Chromium to guard against sales history, purchase and ledger downloads during cashier startup. |
| 13.5 Refunds | Added a [store setting](../apps/website/src/components/account/store-settings.tsx) and a [sale snapshot](../apps/api/src/modules/commerce/orders.service.ts) for delivery refund timing. The server computes the rule and requotes when the shopper has stale terms. The [return service](../apps/api/src/modules/sales/sales.service.ts) allocates against the merchandise pool and clears the residual at final return. | Guest and member checkout, quote acceptance, a simulated lost response, partial and full restocking, repeated return submission, customer text, staff text, analytics and cash reconciliation. |
| 13.6 Payments | [SSLCommerz adapter](../apps/api/src/services/payments/sslcommerzProvider.ts) checks one validation result, the requested validation reference, a usable transaction reference, currency format and positive monetary precision. Credentials are not followed across redirects. A success-shaped error response cannot approve a refund. Ambiguous lookups leave reconciliation unresolved. Existing invoice checks and callback replay protections remain in place. | Local gateway fixtures include missing and changed references, ambiguous and malformed responses, mismatched invoices, bad amounts, unavailable refund responses, browser return and IPN concurrency. No live provider claim. |
| 13.7 Courier | The [Steadfast client](../apps/api/src/modules/commerce/steadfast.client.ts) compares the COD amount when the provider echoes it. Malformed, conflicting and uncertain bookings enter review. The existing claim, tracking and webhook recovery paths remain responsible for deciding whether a booking already exists. No automatic second booking was added. | Fixtures tested matching and mismatched invoices and COD, explicit rejection and uncertain responses. Existing settlement tests cover Excel and CSV imports, matched remittance replay, fees, returns and reversals. |
| 13.8 Offline | [Sync replay](../apps/web-pos/src/features/pos/offline/offlineStore.ts) checks the bound scope on both sides of a request. Acknowledgement must identify the submitted operation and an allowed result. Missing or ambiguous confirmations, lost connections and selected temporary HTTP failures preserve the pending key and stop subsequent replay. Business rejections remain reviewable. | Targeted tests include a wrong acknowledgement followed by a successful retry, register change, 503 interruption and replay order. IndexedDB tests exercise two tabs, duplicate protection, 4,001 grants, failed refresh, branch isolation and legacy recovery. |
| 13.9 Branch operations | Kept branch assignments, cost sanitization, the stock lock, terminal allocations and original operation keys. A denied cross-branch attempt must return 403. A second cashier sees only their own location's sold item and no cost field. | Two branches, three drawers, a transfer, offline replay, due settlement and the two-browser last-unit race. |
| 13.10 Merchant and shopper UX | English and Bangla settings and checkout explain the delivery rules. Staff see the applicable message on the hosted return. Cashiers see progress, early matches, grid navigation and recovery on failed catalog loads. | Merchant workspace and editor, desktop and mobile checkout, Bangla, 320 px reflow, 200% zoom, keyboard tracking and payment cancellation. Physical-device verification and full accessibility review remain open. |
| 13.11 Monitoring | The existing [operations monitor](../apps/api/src/modules/storefronts/operations.ts) counts unresolved Steadfast bookings under review and requests still in progress after ten minutes. The existing owner notification job and [shift review](../apps/website/src/components/account/store-dashboard.tsx) use the new alert. It directs authorized staff to dispatch and tracking checks. | Database test verified no early alert, a stalled booking, explicit review and clearance after booking. Render tests check queue scoping, localized guidance and withheld links. Jobs were disabled for the browser fixtures. No external alert delivery was tested. |
| 13.12 Load and failures | [Integrated harness](../apps/web-pos/e2e/core-pos-load.spec.ts) has an opt-in 20-cashier fixture, paged background readers and invoice, stock, receiving and browser checks. | Five-minute paced workload, overlapping writes to one item, bulk receipts, interruptions and replay checks. |
| 13.13 Release review | Findings, measurements, repeatable checks and remaining business decisions are recorded below. | No live credentials or production data were required. |

## What changed for merchants

The default remains proportional delivery refunds. I chose a second, opt-in rule that defers delivery reimbursement until the last item comes back. Both rules return the full delivery fee on a complete return. The second rule is a proposed business option, not a change to existing merchant settings. The sales ledger and refund service remain authoritative. Existing orders retain the default. The new setting covers hosted orders with a delivery charge. Pickup and free delivery have no fee to distribute.

The local browser scenario used two items at ৳100 each, a ৳20 discount and ৳60 delivery. The shopper accepted a corrected total of ৳240.

| Observation | Proportional, member | Deferred, guest |
| --- | ---: | ---: |
| First unit returned | ৳120 | ৳90 |
| Order net after that return | ৳120 | ৳150 |
| Remaining merchandise value | ৳90 | ৳90 |
| Delivery amount still retained | ৳30 | ৳60 |
| Additional refund exercised | None in this scenario | ৳150 |
| Closing hosted net | ৳120 | ৳0 |

In the guest run the store setting changed after checkout. The return still used the accepted rule. The first checkout response was deliberately lost after commitment. Retrying reused the original key, the guest received one invoice, both returns were replayed without duplicate refunds, ten units were restored and the drawer returned to ৳500. Analytics retain gross delivery as a reference amount and subtract the full refund from the merchandise reporting line. Use net sales including shipping when comparing with cash. A stale browser may need to review the terms even if the total is unchanged.

The separate member day reconciled four sales across the branch and online channels. The owner collected a partial counter payment and submitted the remaining collection twice. A transfer moved four units. Two cashiers then sold one unit each, including one offline replay. The three drawers closed at ৳720, ৳300 and ৳400 with zero variance. Cash receipts of ৳540 minus refunds of ৳120 gave revenue of ৳420. Cost of goods was ৳160 and gross profit was ৳260. Each of eight posted journals balanced. Three units remained in each branch, matching the six remaining batch units. No unpaid amount, reserved stock or sync conflict remained.

## Performance

The [five-minute run](ONLINE-STORE-PHASE-13-SUSTAINED.json) used a single machine, local Chromium and API services, a separate PostgreSQL database and synthetic tills. Twenty authenticated cashier sessions were staggered by 125 ms, each submitting every 2.5 seconds. Five background readers accessed bounded results. Other development and verification processes shared the machine. This is evidence for a paced workload, not a maximum capacity estimate.

| Five-minute workload | Requests | Median | p95 | Maximum | Non-success |
| --- | ---: | ---: | ---: | ---: | ---: |
| Checkout | 2,396 | 78 ms | 168 ms | 264 ms | 0 |
| Product page | 100 | 93 ms | 172 ms | 237 ms | 0 |
| Sales history | 100 | 24 ms | 110 ms | 151 ms | 0 |
| Purchase page | 100 | 61 ms | 104 ms | 115 ms | 0 |
| Purchase search | 100 | 179 ms | 419 ms | 511 ms | 0 |
| Receiving lines | 99 | 21 ms | 127 ms | 146 ms | 0 |

The run ended with 52,396 sales, including the 50,000 historical invoices. All 2,396 new payments reconciled to ৳239,600. The selling variant ended at 2,604 units from 5,000. Stock and payment counts matched unique successful sale IDs. The soak exercised the paged API before the final early-match UI enhancement. The final browser and burst run covers that enhancement.

The [shared-machine burst](ONLINE-STORE-PHASE-13-SHARED-LOAD.json) used 20 workers competing for the same item, ten writes per cashier, simultaneous reads and separate 80-line purchases. It completed all 200 checkouts without a failed write. Checkout median was 948 ms, p95 was 1,587 ms and the maximum was 1,820 ms. The initial cashier search waited 7,076 ms for the full catalog. A subsequent search took 38 ms. Those two timings motivated the early lookup. Background backend tests were active during this run.

### Dedicated 20-cashier run

The [final run](ONLINE-STORE-PHASE-13-LOAD.json) waited for the regression and type-check processes to finish. It used the existing local browser and API stack on the same machine. It shares the earlier load cluster with separate synthetic merchants, so data volume, plans, cache warmth and CPU scheduling can differ. These numbers are observations, not controlled comparisons or guaranteed response times.

| Target or check | Final result | Assessment |
| --- | --- | --- |
| 20 cashier accounts | 200 new sales, 20 workers, ten each. All targeted one variant. | Passed correctness |
| At least 50,000 products and 50,000 prior sales | 50,001 products, 62,501 variants, 50,000 invoices with 150,000 lines, 2,000 purchase orders with 12,000 lines | Passed |
| Checkout p95 below 1,000 ms | 168 ms paced, 1,312 ms in the final burst. Burst median 1,161 ms, max 1,732 ms, 16.4 sales/s. | **Burst target missed by 312 ms** |
| Checkout search result below 300 ms | 222 ms to the first live match, 51 ms after loading. One observation per case. | Met for displayed matches on this run |
| Cold catalog ready for sale | 7,835 ms until the complete checkout list was available. Subsequent add took 343 ms. | **Open performance issue** |
| Other screens | Product administration search 10,973 ms, sales history search 1,120 ms, purchase history search 567 ms. Each sample starts with a new screen. | Product administration still needs faster cold access |
| Duplicate prevention | Reconciled all 200 new sales and payments. The 200 new invoice numbers and idempotency keys were each distinct. | Passed |
| Stock | 500 opening pieces minus 200 sold gave 300 remaining. Two real Chromium sessions also raced for a final unit in a separate fixture. | Passed |
| Receiving | Five orders with 80 lines each were created and received. The SQL assertion verified the line count and accepted quantities. | Passed |

The burst used simultaneous API clients. The browser race used two separate sessions. No physical terminals were connected. A separate SQL check counted distinct invoice numbers and idempotency keys for all three load merchants. They matched each run's counts of 2,396, 200 and 200. Repeated scenarios do not count as additional test cases.

### Interpretation

- The largest product page in the last run was 480,757 bytes. Fetching 101 pages took 8,966 ms and 48,065,500 bytes. A single compatibility response took 2,554 ms and 48,062,271 bytes. Pagination bounds individual responses. It does not reduce total bytes while the POS requires a full list. The grid bounds rendered cards and avoids cloning all product objects for one stock change. No measured browser heap reduction is claimed.
- Checkout and stock remain serialized for competing carts on a single variant. The burst exceeds the p95 objective. Before approving that level of contention, profile transaction and lock time on the intended database and reduce repeated queries without bypassing inventory checks. The test retained the same stock restrictions, receipt and payment reconciliation.
- Early search results are informational until the stock catalog is complete. The lookup is disabled for a specific category, a single character, or a search longer than 120 characters. A connection failure on any catalog page cannot publish that partial page as a complete offline catalog. The previous complete cache remains the offline fallback. Cross-page edits can still occur while loading. Checkout revalidates stock and price.
- The browser now requests sales in invoice-sized pages and reports totals and sorting for the current page. Search covers receipt numbers, IDs, products, SKUs and option values. Each page uses a consistent transaction. Offset-based history can shift under concurrent new sales. For reconciliation use the ledger and channel reports, not a sum of moving page totals.
- The main Vite entry fell from about 1,534 KB to 942 KB minified, roughly 39%. Its gzip size went from 480 KB to 301 KB. The separate checkout chunk is about 191 KB minified and 54 KB compressed. Checkout still needs additional chunks. The entry reduction is not a 39% reduction in total checkout traffic.

## Tests and reproducibility

| Runner | Passing cases |
| --- | ---: |
| Backend regression and scheduling | 377 |
| Payment and courier contracts, sale validation, scheduling queue | 24 |
| POS targeted Vitest | 254 |
| Merchant website Vitest | 50 |
| Shopper storefront Vitest | 19 |
| Hardware bridge with local fixtures | 21 |
| Playwright guest, member, last-unit race, burst and sustained traffic | 5 |
| **Total** | **750** |

The total counts unique test cases across the specified suites. It excludes repeated runs and separately counts **33 browser checkpoints** across the merchant workspace and editor (19), shopper fixtures (10), and two-tab IndexedDB tests (4). Some checks use simulated third-party responses and local HTTP fixtures. Real Chromium, a local Express backend, PostgreSQL, both Next applications and the POS preview were used for the integrated journeys. No full-repository coverage or external acceptance is claimed.

**Issues discovered and corrected during qualification**

- The first storefront type check exposed a flag read from the wrong level of the tenant configuration and a missing quote type field. The checkout now reads the nested flags and accepted quote. The new early-lookup variable also initially collided with the scanner lookup. It was renamed and the POS rebuilt.
- Two receiving tests initially lacked active business and location in their Axios mock. The fixture now supplies both and asserts that summary and item requests carry the chosen order ID.
- The hosted-card success fixture was missing the validation reference. The first run correctly rejected it. The successful fixture now echoes the reference. A separate assertion verifies that a missing reference cannot create a sale. The relevant 32 backend cases passed on rerun.
- The guest campaign check assumed the default delivery rule after the fixture opted into the deferred rule. The ledger, shopper refund and campaign detail all showed ৳90. The corrected test checks both configurations and the complete guest journey passed.
- The Vite size warning remains. Some dependency annotation, terminal color, Node loader deprecation and test localStorage warnings appeared. The wrong-phone 404, requote 409, deliberately lost reply and denied location request are expected negative cases. There was no concurrent PostgreSQL client-query warning in the final backend groups.

### Local reproduction

Use the [disposable setup](ONLINE-STORE-PHASE-10-REPORT.md) and [local build configuration](ONLINE-STORE-PHASE-11-REPORT.md). Run only on loopback with a fresh PostgreSQL 16 database called `ezpos_test`. The harness seeds businesses, accounts and invoices and the regressions change test subscriptions. Use separate clusters for concurrent integration and browser work. Configure mock payments, local media, console email, disabled external jobs and local origins. The browser harness uses 3000, 3001, 3002 and 5173. Do not point it at an existing merchant database.

Check the migrations [0224](../apps/api/drizzle/0224_delivery_refund_rule.sql) and [0225](../apps/api/drizzle/0225_history_lookup.sql) and the Drizzle journal. The first adds default-false columns to storefronts and sales. The second adds two indexes on tenant and product, and tenant and sale ordering. Apply with the existing migrator. The index build is a regular PostgreSQL index build. Measure lock and disk requirements against a realistic restored database before scheduling any installation.

In the backend, use the Phase 10 helper with a single worker per group

```powershell
Invoke-LocalStoreChecks "offlineTerminal offlineReplay multiTerminal terminals"
Invoke-LocalStoreChecks "storefrontPlatform cashRegisters onlineOrderLedger onlineOrderFulfillment orderAssignment storefront"
Invoke-LocalStoreChecks "cashManagement commerce exchanges locations onlineProfitability rbac stockTransfers storefrontScheduler financeLedger financeOverview financeReports due-management"
Invoke-LocalStoreChecks "payments webhooks saleIntents salesUom salesReportingAmounts"
Invoke-LocalStoreChecks "batchFefo purchaseList purchasesReceive purchaseLifecycle"
Invoke-LocalStoreChecks "reportingConsistency saleVoid variantVisibility"
node --import tsx --test --test-concurrency=1 --test-force-exit src/modules/sales/checkoutQueue.test.ts src/modules/sales/sales.validation.test.ts src/modules/commerce/steadfast.client.test.ts src/modules/subscriptions/gateway-contract.test.ts
```

Run Vitest in both Next apps and the bridge tests in the bridge folder. Build both Next apps with the isolated qualification output and build the Vite preview in its test cache. From the POS folder, with the test database and local origins set

```powershell
node node_modules/vitest/vitest.mjs run --maxWorkers=2 src/features/online-orders offline PermissionGuard register delivery receipt barcodes terminalBinding useProducts useCustomers useSales CartItems purchases
node offline-allowance-smoke.mjs
node store-shopper-smoke.mjs
# Against the isolated website on 3001 with API fixtures
node store-workspace-smoke.mjs
node store-editor-smoke.mjs
# Stop the standalone site before Playwright starts its own services
$env:MERCHANT_GUEST='0'
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts
$env:MERCHANT_GUEST='1'
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts
$env:E2E_CORE_POS_LOAD='1'
$env:E2E_COMMERCIAL_SCALE='1'
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts --grep "two browser cashiers|measures large catalogs"
$env:E2E_CORE_POS_SUSTAINED='1'
node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts --grep "sustains mixed"
```

## Release decision and recovery

| Responsible party | Evidence still needed before rollout |
| --- | --- |
| Merchant and finance | Approve the new timing choice, default, wording and gross shipping reporting. Review rounding, promotion, mixed-tender and refund outcomes for the actual product mix. |
| Payments | Check real sandbox validation responses against the stricter reference and amount rules. Verify redirects, callback delivery, reconciliation, settlement fees, ambiguous capture, reversals and provider refund status. A provider acknowledgement does not prove receipt of funds. |
| Delivery | Confirm carrier-issued credentials, webhooks, invoice lookup, COD discrepancies, failed delivery and bank remittance. A missing COD echo cannot establish the booked amount. Always compare the provider statement with the deposit. |
| Branch managers | Check physical tills, cash drawers, printers, scanners, scales, browser restart and network loss. Verify older queue records before changing devices. The Phase 12 receipt-matching requirement and 500-variant batch snapshot limit remain. |
| Operations | Rehearse the actual migration, backup, restoration, proxy, TLS, email, media storage and notification delivery. Check latency on real branch hardware and network conditions. The local results are not a service-level guarantee. |

**Stop and recovery guidance.** Pause the affected storefront if receipts, inventory or cash diverge, a duplicate appears or another merchant's data is visible. Preserve local browser data and original operation IDs. Confirm the external transaction or courier invoice before retrying. For an uncertain booking, inspect tracking and the existing claim first. For an unresolved payment, reconcile the gateway reference with the order, payout and ledger before collecting again. Reconcile every drawer and stock location before reopening. Use the [previous recovery procedure](ONLINE-STORE-PHASE-11-REPORT.md) for a controlled restore rehearsal. This phase did not repeat a full restore.

**Rollback compatibility.** Keep the additive database columns and indexes. Setting the storefront back to proportional changes future orders only. An older refund implementation ignores the new snapshot. Pause affected returns during a rollback and retain the snapshot-aware refund service for orders already on deferred terms. Never discard the offline outbox. No rollout or rollback was executed outside the scratch databases.

Phase 14 remains unstarted.
