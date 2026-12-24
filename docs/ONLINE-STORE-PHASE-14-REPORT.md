# Online store and POS · Phase 14 readiness report

13 December 2026 · Asia/Dhaka · Local qualification

**Release decision — hold.** Checkout can sell from a bounded page and stock, payment and recovery tests passed within the scope below. The simultaneous same-item checkout target remains open. Bank settlement, carrier behavior and branch peripherals still need direct evidence. No deployment, live charge, external booking, customer notification or Phase 15 work took place.

[Phase 13 findings](ONLINE-STORE-PHASE-13-REPORT.md) · [Verification record](ONLINE-STORE-PHASE-14-TESTS.txt) · [Measurements](ONLINE-STORE-PHASE-14-METRICS.json)

## What changed

| Area | Implementation and evidence |
| --- | --- |
| 14.1 Architecture review | Traced the checkout route, product administration, cart, speed keys, held sales, bundles, scanner, allowances, receipts, stock, customer and merchant paths. Multiple components independently subscribed to the entire catalog. Fixing the product grid alone would have left those downloads in place. The existing Express, PostgreSQL, Drizzle, React, TanStack Query, Zustand, IndexedDB and Next.js applications remain in place. |
| 14.2 First sale | [Checkout](../apps/web-pos/src/features/pos/components/pos/ProductList.tsx) requests 48 active products at a time. The first response contains the rows needed to add a line. Cashiers can search for a name, SKU or barcode before reaching the relevant page. The browser test rejects full-catalog, unrelated purchase, due and invoice requests on the unbound cashier route. |
| 14.3 Concurrent writes | The existing per-business, overlapping-variant queue and transaction locks remain authoritative. The alert calculation reuses already locked product metadata. Independent receipt line and payment reads run together after the location check. A [new payment index](../apps/api/drizzle/0227_receipt_payments.sql) follows business, sale and receipt order. Small product reads of at most 100 rows skip the bulk-read queue. Larger reads retain its throttle. |
| 14.4 Product administration | [Products](../apps/web-pos/src/features/products/pages/ProductsPage.tsx) loads 50 rows using ID cursors. Search, status, category, brand and stock filters run before paging. Search treats percent, underscore and exclamation marks literally. An aggregate query preserves location totals and distinguishes variant counts from product counts. Restricted users receive neither inventory cost nor potential margin. The table uses one set of page controls. Sorting and selection apply within a page. Export CSV follows all matching pages and refuses an interrupted or cached export. |
| 14.5 Offline inventory | [Catalog page hook](../apps/web-pos/src/features/products/hooks/useCatalogPage.ts) keeps current and recent rows plus cart products under a separate register key. It deducts quantities already in the cart in base units. Only a complete scoped download can feed the allowance refresh. Bound terminals can begin that download after the first online result. Other tools can still explicitly request a full list, including media management and speed-key editing. |
| 14.6 Payment | Rechecked sandbox-form construction and provider response handling using local fixtures. Tests cover invalid or unavailable validation, mismatched references and amounts, ambiguous lookups, a failed refund response, repeated callbacks, payment replay, payout mapping and split deposits. No provider sent a real callback or settlement file. |
| 14.7 Fulfilment | Rechecked invoice and COD matching, uncertain bookings, absent tracking, return status spelling, duplicate events, inspected returns, reconciliation and refund replay. This leaves actual carrier acceptance, delivery updates, remittance and bank matching open. |
| 14.8 Devices | Local bridge tests cover command and device logic. A read-only inventory found one configured printer and no clearly identified thermal receipt printer, scanner, scale or drawer among 152 enumerated devices. Device names alone cannot establish absence or compatibility. No physical output or drawer movement was requested. |
| 14.9 Interruption | Two Chromium tabs competed for one allowance. A reload followed by browser offline mode retained the pending sale and spent grant under the original terminal. Other terminal and branch scopes stayed isolated. An interrupted 4,001-variant download preserved the last complete set. The shopper retried a lost response with one checkout key. A page reload and simulated outage do not prove recovery from power loss. |
| 14.10 Permissions | Exercised role checks, tenant and location restrictions, cost redaction, backup denial, cross-business isolation, restricted finance and stale authorization paths. Requests rejected with an HTTP error cannot use a cached catalog as a substitute. |
| 14.11 Recovery | Tested the existing encrypted backup service and performed a separate PostgreSQL dump and restore into a new local database. Details below. |
| 14.12 Scale | Extended the opt-in [load harness](../apps/web-pos/e2e/core-pos-load.spec.ts) to model 30 cashiers, 100,001 products, 125,001 variants, 100,000 historical invoices, 300,000 sale lines, 2,000 purchase orders and 12,000 purchase lines. Added a 15-minute run on a separate local API port and per-workload reconciliation. |
| 14.13 Review | Results, assumptions, incomplete external evidence, rollback and release criteria are recorded here. |

### Stock and data boundaries

The [catalog endpoint](../apps/api/src/modules/products/products.controller.ts) retains its legacy array response for callers without paging options. Paged requests validate bounded IDs and a maximum of 500 products, request one extra row for the next cursor and build the variants, media, options, costs and stock for that page. It keeps the existing per-request repeatable-read transaction. The [search migration](../apps/api/drizzle/0226_catalog_search.sql) adds PostgreSQL trigram indexes and business/ID ordering. The cost formula follows the existing weighted landed cost across the business multiplied by the stock at the selected location.

Scans and quick additions can retrieve a single exact variant outside the loaded page. When the browser is offline, the scanner can also resolve a primary barcode or SKU outside the recent rows from the complete local snapshot. Online-only aliases still require the server. A register search never replaces the complete IndexedDB catalog. A cached network fallback uses the register scope, and cancellation and HTTP denial do not trigger it. Remaining allowances are enforced again when the offline sale is recorded, and the backend checks stock during posting or replay.

The old first-500 batch limit is removed. The [batch download](../apps/web-pos/src/features/pos/offline/batchSnapshots.ts) requests up to 250 variant IDs per group. The single and grouped endpoints use the same branch, available quantity, expiry, connected-checkout and first-expiring-first-out rules. The client waits for all groups and validates the scope before publishing a replacement. Tests include 751 variants, empty batches, an interrupted group, a register switch and a response containing an unexpected ID. The catalog, grants and batch lists are separate stores or records. They do not form a single database-wide point-in-time image. Inventory can change while pages are downloading.

## Performance and integrity

Times are local wall-clock measurements. A p95 of 295 ms means 95% of the observed requests completed in 295 ms or less. The browser values below are individual observations. They cannot establish a percentile or a service guarantee.

| Check | Phase 13 reference | Final Phase 14 | Target and result |
| --- | ---: | ---: | --- |
| Cashier navigation through first sellable search result | Different start point | 1286 ms | Under 2,000 ms · Met |
| Cashier search through sellable result | 7,835 ms | 152 ms | Under 200 ms · Met |
| Warm search for last catalog product | 51 ms | 87 ms | Under 200 ms · Met |
| Click through enabled charge action | — | 161 ms | Item in cart |
| Product administration navigation through final product | Different start point | 1241 ms | Under 2,000 ms · Met |
| Product administration search | 10,973 ms | 133 ms | Under 200 ms · Met |
| Simultaneous checkout p95 | 1,312 ms with 20 cashiers | 1,343 ms with 30 | Under 1,000 ms · Missed |
| Paced checkout p95 | 168 ms over five minutes | 295 ms over 15 minutes | No failed requests |
| Sales and purchase history search | — | 1104 ms and 669 ms | Separate from catalog target |

**Cold checkout** includes navigation, session restoration and filling the search box. It ends when the returned card is available. The test separately clicks it, confirms the charge action, advances to the next page and verifies the remaining quantity after returning. Product administration checks navigation, last-item search, paging and draft filtering. The last-unit race forces two browser cashiers to submit together and verifies only one sale and one payment can commit.

**Burst.** Thirty accounts each bought ten single-unit cash sales against one SKU during competing list reads. The final 300 checkouts took 10318 ms at 29.1 sales per second. Median 935 ms, p95 1343 ms, maximum 1522 ms. All 300 returned success with distinct sale IDs. Payments were ৳30,000, and the database balance moved from 500 to 200. The later browser cart did not post an additional sale. Five 80-line purchase orders produced 400 receipt lines and 800 accepted units. The earlier 30-cashier runs measured p95 values of 3,760 ms during competing work, 1,866 ms after indexing with the paced run active, and 1,782 ms on a separate rerun. The first two rounds in that last rerun reached 2,301 and 1,782 ms. The full distribution, including those first requests, counts toward the goal.

**What changed in the database.** Across 301 recorded receipt-payment queries, average database execution time changed from 22.609 ms to 0.0293 ms and shared block hits from 280,952 to 902. EXPLAIN confirmed the new index. That is one query, not end-to-end checkout. The fixture now explicitly refreshes planner statistics after bulk seeding. Different machine contention and planner statistics prevent assigning the whole checkout change to the index. Hot-item requests still wait for previous sales of that item. No lock, idempotency, stock, tax or ledger check was removed to improve a benchmark.

**Catalog and offline preparation.** All 201 sequential pages matched the legacy response row for row. The legacy response was 95,534,865 bytes and took 3316 ms. The 500-product pages took 10217 ms in total, with a median of 45 ms and p95 of 62 ms. That comparison is for a complete register download. Checkout and administration no longer wait on this work. The test requested grants for all 125,000 generated variants in 63 calls. Their summed request duration was 21618 ms with a p95 of 381 ms. The database and returned IDs agreed. This does not test writing 125,000 grants into IndexedDB on a physical register.

### Sustained test

Thirty cashier accounts were paced at approximately eight aggregate sales per second, alongside five readers. The final 900-second run included 7,188 checkouts and 1,497 read requests. Every request succeeded. Each new sale had a distinct checkout key and one payment. The 107,188 invoices were distinct. Payments on the new sales totaled ৳718,800 and stock reconciled from 15,000 to 7,812. The before-change run had 7,187 sales, zero failures and 770 ms checkout p95 while sharing the PC with builds. The final run also overlapped other local work. The two 15-minute runs used separate test databases. The paced and burst loads answer different questions.

| Workload | Count | Median ms | p95 ms | Worst ms | Failed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Checkout | 7188 | 95 | 295 | 946 | 0 |
| Catalog | 300 | 93 | 273 | 597 | 0 |
| Sales history | 300 | 25 | 239 | 398 | 0 |
| Purchase list | 299 | 63 | 137 | 364 | 0 |
| Purchase search | 299 | 420 | 954 | 1165 | 0 |
| Receiving lines | 299 | 28 | 156 | 395 | 0 |

The sampler recorded 449 observations, zero sampling errors, up to six database connections and no observed blocking edges. Sampling can miss short locks. Waiting in the application queue does not appear as a PostgreSQL lock. Purchase search also deserves attention at 954 ms p95.

## Merchant and recovery checks

**Member journey.** The merchant published through the local website, a signed-in shopper ordered, and staff reconciled COD and a proportional refund. The extended trading-day scenario recorded four sales, ৳540 in cash, ৳120 in refunds, zero dues, zero pending holds and zero conflicts. There were six units remaining across two branches, eight posted journals and zero unbalanced journals. Closing amounts were ৳720, ৳300 and ৳400. The accounting check returned a zero balance difference, ৳420 revenue and ৳160 cost.

**Guest journey.** A committed checkout lost its first response and re-used its checkout key. A stale policy required review. The order kept the selected delivery fee refund rule. A ৳240 order refunded ৳90 and then ৳150. Stock returned to ten and the drawer closed at ৳500 with zero variance. A wrong tracking request was rejected. The browser also checked keyboard use, Bangla status and the 320-pixel layout.

**Backups.** Nineteen application tests covered encryption, integrity, downloads, selective restoration, typed confirmation, role and tenant restrictions, preserving newer records and recall protection. Separately, a local logical dump from PostgreSQL 16 was restored into a new database twice, first at 227 migrations and again at 228. The PostgreSQL 18 client emitted a transaction_timeout setting unsupported by the target version. The restore rehearsal removed only that setting from the temporary SQL copy. The final dump and source comparison took 4.72 seconds. Creation, restore and comparison took 23.86 seconds. Sorted row-content digests and counts matched in all 12 selected tables, including 340 sales, 227 payments, 59 refunds, 20,212 products, 226 inventory balances, 262 journal entries and 890 journal lines. This small fixture does not establish a production recovery time or recovery point. Real object storage, image content, encryption key recovery, external payouts and provider state were outside the dump comparison.

## Test record and limits

- **475 distinct backend integration and scheduler cases** across the grouped runs. Fifty targeted cases were also repeated after the final migration. The first group runs overlapped implementation. The record identifies the groups that ran again.
- **24 provider, queue and payment validation cases**, **21 hardware bridge tests**, **291 distinct POS tests**, **50 website tests** and **19 storefront tests**. The POS figure counts one additional network-error test in a 60-case rerun and one new offline scanner case in a 17-case rerun. Combined total of **880** excludes repeated cases, Playwright and standalone browser smoke checks.
- **34 browser smoke assertions** across the merchant workspace, editor, shopper and offline storage scripts. Separate Playwright scenarios covered member and guest journeys, the final-unit race, cross-merchant catalog and batch isolation, off-page scanning with a broken request, and the workload tests.
- Backend, POS and strict Playwright TypeScript checks and the local Vite production-mode build passed. The 100,001-product timings precede the final offline-only scanner fallback. The final scanner, isolation and last-unit scenarios were rerun on the rebuilt POS. The merchant and shopper tests reused the local Next.js qualification builds. No Next.js application source changed. Vite reported existing annotation, chart chunk dependency and large bundle warnings. The main JavaScript file is approximately 943 kB before compression. Slow-device testing is still needed.
- An early checkout build exposed a missing API import. An old all-products comparison timed out at 12 seconds under contention. Only the opt-in full-array comparison was given a 90-second request timeout. The overall fixture budget also accommodates setup and allocation checks. A back-navigation assertion initially targeted hidden cart text, the batch fixture omitted an opening batch number and the scanner scenario encountered the owner setup prompt. The final allowance-count assertion initially had a SQL delimiter typo. Those issues were corrected and checked again. None of the merchant-facing latency targets changed.

## Repeatable local procedure

Use disposable PostgreSQL databases on loopback with the database name `ezpos_test`. Set the backend and Playwright database variables to the same scratch instance for each run. Keep payment mock, console email, local storage, sync off and background jobs off. Use separate databases or sequential runs. Never point these fixtures at a real store. The scripts write synthetic merchants, sales, inventory and allocations.

1. Run the repository migration runner through 0227 and the existing E2E setup. The two new migrations are [catalog search](../apps/api/drizzle/0226_catalog_search.sql) and [receipt lookup](../apps/api/drizzle/0227_receipt_payments.sql). Check extension availability and privileges for pg_trgm, free space, write locks and migration duration on a production-like copy before any rollout. These are ordinary index builds. Large live tables may need a separately reviewed maintenance plan.
2. Use the Next.js qualification builds for merchant and shopper tests. For isolated POS tests from `pos`, set `E2E_ISOLATED_PORTS=1`, `VITE_API_URL=http://localhost:3015/api` and `VITE_WEBSITE_URL=http://localhost:3016`. Build Vite into `node_modules/.cache/merchant-isolated`. The preview uses 5173. Merchant and shopper use 3016 and 3017. The isolated test routes the previously built browser API origin to the test backend. Default developer services are left running.
3. Run `node node_modules/@playwright/test/cli.js test -c playwright.merchant.config.ts` with MERCHANT_GUEST set to 0 and then 1. For workload runs set E2E_CORE_POS_LOAD, E2E_COMMERCIAL_SCALE and E2E_PHASE14 to 1. Run the concurrency and large-catalog tests. For the separate 15-minute run also set E2E_CORE_POS_SUSTAINED to 1 and E2E_CORE_POS_LOAD_MINUTES to 15, and select the test matching “sustains mixed”. Its API runs on localhost port 3014 with a test-only 30-minute token lifetime. The production lifetime was unchanged. This run does not test token renewal.
4. Run the [test groups](ONLINE-STORE-PHASE-14-TESTS.txt) against fresh fixtures and compare duplicate counts, stock, receipt lines, tender totals, return records, journal balance and query timings. Treat synthetic IDs and local results as test data. The production merchant, payment account and courier account were untouched.

## Release gates before Phase 15

| Priority | Required evidence |
| --- | --- |
| Blocking for performance sign-off | Meet the simultaneous checkout p95 goal on representative hardware, with repeated hot-SKU bursts, independent carts, actual cash sessions, an activated ledger, realistic products and more than one API process. Check that the target holds under real network latency. Keep the oversell, idempotency and accounting checks intact. |
| Blocking for payments and COD | Use provider-issued sandbox credentials and a reachable test callback to check redirects, duplicate and delayed delivery, ambiguous capture, refund completion, reversals, fees and settlement. For the courier verify issued consignment IDs, declared COD, failed delivery, partial returns, signed events and actual remittance against the bank record. Local HTTP fixtures cannot settle funds or prove provider delivery. |
| Blocking for branch rollout | Check physical receipt width and print quality, duplicate print prevention, cash drawer, scanners, weighted and serial products, supported browsers, terminal handover, power loss, long offline sessions, IndexedDB capacity, recovery and reconnect. Check a full real bound-register download and offline sale at merchant scale. Browser fixtures separately exercised the API and local storage. |
| Blocking for operations | Confirm migration lock duration, production-size restore, key and media recovery, proxy and TLS, email delivery, alert routing, backup retention and operator sign-off. Verify delivery-refund language and finance treatment with the merchant. |

**If a discrepancy appears**, stop accepting affected sales and pause the relevant storefront. Preserve the original checkout key, pending outbox and provider or courier reference. Reconcile receipts, ledger, physical stock and drawer balances before retrying a payment or booking. A compatible application rollback can leave additive indexes installed. Avoid removing a shared database extension or restoring an old database over newer sales. Rehearse restoration into a separate environment, compare affected transactions and resume only after reconciliation.

All three disposable PostgreSQL servers were shut down. Automatic approval review blocked the cleanup command under the local execution policy, so the synthetic database files and dumps remain under the Windows temporary directory in `ezphase14-a8645b`.

Phase 15 remains unstarted.
