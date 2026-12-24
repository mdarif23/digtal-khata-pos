# Phase 15 · Online store and register qualification

13 December 2026 · Local environment · Before Phase 16

**Release decision — hold.** Stock and cash reconciled, but the 50-cashier checkout, first-load and browser search targets remain open. External provider and physical device checks also remain open. The changes are local. No deployment, live payment, carrier booking, customer communication, push or Phase 16 work took place. The completed checks cover the code and the test platforms identified below. They do not establish parity with Shopify POS or Square.

[Phase 14 findings](ONLINE-STORE-PHASE-14-REPORT.md) · [Measured results](ONLINE-STORE-PHASE-15-METRICS.json) · [Test inventory](ONLINE-STORE-PHASE-15-TESTS.txt)

## Findings and implementation

| Workstream | What changed and how it was checked |
| --- | --- |
| 15.1 Architecture | Traced the existing Next.js merchant and shopper apps through the Express API, Drizzle, PostgreSQL, React POS, TanStack Query, Zustand, IndexedDB and Windows hardware bridge. Kept the existing data stores, access checks, invoice sequences, receipt renderer, terminal bindings and provider adapters. Used the Phase 14 release gates to select checks. |
| 15.2 Checkout | The process-local queue still admits competing carts in order. Eligibility checks now precede the invoice sequence lock. Combined two settings reads. For a product locked and verified as untracked, skip the batch-only policy subqueries. Expiry dates, free stock, recall, reserved units, manual selection, serials and component consumption remain enforced. Warranty configuration loads once per cart with disabled overrides preserved. Receipts load charges with the sale and options with the lines. [Sale service](../apps/api/src/modules/sales/sales.service.ts) · [Warranty resolution](../apps/api/src/modules/warranty/warrantyEngine.service.ts) |
| 15.3 More than one API | An idempotency lookup could race another process and then fail on zero stock. Added a transaction-scoped PostgreSQL lock by merchant and sale key before lookup. The original payload check and unique constraint remain in place. Two servers shared one database, JWT key and active register. The runner retries the final unit, changes a request under the same key, competes with two distinct keys and sells 40 additional units across four SKUs. [Concurrency scenarios](../apps/web-pos/e2e/core-pos-concurrency.spec.ts) |
| 15.4 History and reporting | [Invoice and purchase number substring indexes](../apps/api/drizzle/0228_history_search.sql) extend the existing trigram search. The query matches variants through tenant-scoped SKU, product, barcode or option fields as applicable. Literal percent, underscore and escape characters are escaped. Numeric ID substring work only runs for numeric queries. A bounded history page and one selected purchase bypass the queue for unbounded downloads. Purchase search waits 100 ms after input. [Catalog search](../apps/api/src/modules/products/catalogSearch.ts) · [Purchase list](../apps/api/src/modules/purchases/purchasesList.service.ts) |
| 15.5 Offline capacity | Changed the single grant record to a versioned header plus up to 256 buckets in the same store. Checkout reads and rewrites only the affected buckets and commits the sale and stock debit together. The previous format remains readable. A refresh validates requested IDs, duplicates, expiry and balance arithmetic. It replaces all buckets in one transaction after the last response. Pending or failed sales prevent silent replenishment. Missing serial or blocked variants are valid exclusions. [Allocations](../apps/web-pos/src/features/pos/offline/allocations.ts) |
| 15.6 Payment recovery | Session initiation checks HTTP success and the configured sandbox or live gateway origin. Ambiguous transaction lookups cannot settle an invoice. A refund needs a usable provider reference. An echoed bank reference or amount must match. Existing pending, submitted and manual review paths handle uncertainty. Adapter tests replace HTTP entirely. [Payment adapter](../apps/api/src/services/payments/sslcommerzProvider.ts) |
| 15.7 Courier and COD | Status polls normalize delivery and return wording consistently with callbacks. Reject mismatched echoed shipment IDs or invoice references where available. Kept the existing checks for mismatched COD, uncertain booking, duplicated notifications, returns, reversals and ledger posting. A provider response without a COD echo still requires separate verification. [Courier adapter](../apps/api/src/modules/commerce/steadfast.client.ts) |
| 15.8 Devices | The bridge now requires a matching command, terminal and state acknowledgement before sending drawer bytes. Missing confirmation stops execution. An unconfirmed transmission cannot be marked successful. The API rejects expired execution and sweeps interrupted execution into unknown outcome. A late true result can settle it without issuing another kick. [Bridge loop](../apps/hardware-bridge/src/services/commandLoop.ts) · [Server transitions](../apps/api/src/modules/hardware/commands.service.ts) |
| 15.9 Recovery and switching | Restored the retry timer after reconnect. A register change while preparation is running queues another attempt. A failed batch snapshot is retried. Catalog readiness follows IndexedDB commit. Failed disk writes leave the online catalog usable. The full query key includes the signed-in user, business, branch and terminal. [Watchers](../apps/web-pos/src/features/pos/offline/offlineStore.ts) · [Catalog](../apps/web-pos/src/features/products/hooks/useProducts.ts) |
| 15.10 Frontend | Deferred the back-office layout and removed an unused variant-options startup fetch. The minified entry fell from 942,730 bytes to 781,758 bytes, approximately 17%. The new entry is still above Vite’s 500 kB warning threshold. The entry alone excludes additional route chunks, network overhead and rendering. |
| 15.11 Access and privacy | The public receipt and customer display now mount without staff bootstrap. They use a separate HTTP client without register headers or staff refresh. The display stream uses the configured API origin. The service worker caches only clean shell navigations and removes only its own old caches. Real Chromium checked the receipt, revocation, absence of staff requests and the pairing view. [Public entry points](../apps/web-pos/src/App.tsx) · [Service worker](../apps/web-pos/public/sw.js) |
| 15.12 Recovery | Exercised encrypted backup verification and separate PostgreSQL restore drills described below. |
| 15.13 Scale | Extended the opt-in [workload](../apps/web-pos/e2e/core-pos-load.spec.ts) to 50 accounts, 150,001 products, 187,501 variants, 250,000 historical invoices with 750,000 lines and 2,000 purchase orders with 12,000 lines. The paced workload and the simultaneous burst are separate experiments. |
| 15.14 Decision | This report records observed results, remaining risks and the evidence still required. |

## Findings during testing

- **Dhaka collection cutoff.** An integration run after 18:00 local time returned zero for two COD collections totaling ৳160. PostgreSQL used local wall time as the default for a timestamp without time zone. The report treated it as UTC, moving it into the next reporting day. [Migration 0229](../apps/api/drizzle/0229_payment_clock.sql) makes new default timestamps UTC. Campaign collection cutoffs now use the same UTC conversion and delivery-fee refund exclusion as store totals. A regression case places payments one microsecond before midnight and exactly at midnight. Historical values and explicit date inputs were left unchanged. Identify the session time zone and writer for older rows before correcting any historical period.
- **Receipt-link test.** The original assertion failed when digits from a short numeric sale ID appeared by chance inside a random 48-character token. It now requires the exact token-only relative path, excluding any additional path segment, query or fragment. The hash-at-rest and revocation assertions remain.
- **Hardware evidence.** Tests used scripted device adapters, a local HTTP backend and a refused loopback TCP connection. They cannot show that a drawer physically opened. Barcode scanning and weighted sales were exercised in software. Physical scale readings, printer output and power-loss recovery remain outstanding.

## Performance and release criteria

Browser figures below are single observed interactions. The API p95 values include the slowest rounds and compute the nearest-rank percentile across all requests. The two paced runs differ in duration and code snapshot. The two burst trials use the same final implementation and scale. These are local results on one machine.

| Measure | Target | Overlapping work | Isolated |
| --- | ---: | ---: | ---: |
| Simultaneous checkout with 50 cashiers, p95 | < 1,000 ms | 7,457 ms · missed | 2,584 ms · missed |
| Paced checkout, p95 | < 250 ms | 1,440 ms · missed | 85 ms · met |
| Cashier navigation to sellable result | < 1,000 ms | 3,949 ms · missed | 1,458 ms · missed |
| Cashier search to first result | < 150 ms | 548 ms · missed | 290 ms · missed |
| Warm cashier search, last product | < 150 ms | 234 ms · missed | 164 ms · missed |
| Product administration search | < 150 ms | 1,875 ms · missed | 904 ms · missed |
| Sales history search | < 150 ms | 398 ms · missed | 270 ms · missed |
| Purchase order search | < 300 ms | 489 ms · missed | 489 ms · missed |

### Concurrent checkout and reads

**During regression** · 500 successful sales. Median 3,462 ms, p95 7,457 ms and maximum 8,792 ms. Throughput across the mixed workload was 11.5 sales per second. Each cashier’s first through tenth requests had group p95 values of 8,487, 7,620, 7,457, 4,049, 3,542, 3,762, 3,540, 3,314, 3,153, 3,559 ms.

**Isolated** · 500 successful sales. Median 1,106 ms, p95 2,584 ms and maximum 3,208 ms. Throughput across the mixed workload was 38.4 sales per second. Each cashier’s first through tenth requests had group p95 values of 3,141, 2,251, 1,159, 1,131, 1,137, 1,095, 1,122, 1,071, 1,095, 1,080 ms.

Both runs reconciled 500 distinct sale IDs, ৳50,000 in cash and stock decreasing from 700 to 200. Each also received five 80-line orders, covering 400 receipt lines and 800 accepted units. A browser cart reduced the displayed amount by one without posting another payment. The separate two-browser race posted only one sale for the last unit.

The isolated catalog comparison matched the unpaginated response against all 301 bounded pages in order. The original response transferred 143,607,365 bytes in 4,963 ms. Page one took 85 ms. The largest page was 480,757 bytes. The full walk took 14,620 ms. The allowance API returned exactly the requested 187,500 generated variants across 94 calls, p95 412 ms. The browser register test separately included the cashier product.

| Final API route | Warm p95, 12 calls | During burst p95, 6 calls |
| --- | ---: | ---: |
| catalog | 70 ms | 614 ms |
| salesHistory | 24 ms | 404 ms |
| invoiceSearch | 216 ms | 652 ms |
| purchaseSearch | 175 ms | 614 ms |
| productSearch | 263 ms | 695 ms |
| purchaseList | 54 ms | 477 ms |
| receivingItems | 22 ms | 494 ms |

### Sustained cash sales

| Measure | 30 minutes with shared resources | 5 minutes isolated on final code |
| --- | ---: | ---: |
| checkout p95 | 1,440 ms | 85 ms |
| catalog p95 | 486 ms | 100 ms |
| salesHistory p95 | 65 ms | 30 ms |
| purchaseList p95 | 173 ms | 63 ms |
| purchaseSearch p95 | 81 ms | 77 ms |
| receivingItems p95 | 397 ms | 33 ms |

**30 minutes** · 14,231 unique checkout keys, 14,231 matching cash payments, ৳1,423,100 total. Final stock 15,769 units. 264,231 distinct invoices including history. Median 97 ms, peak 14,492 ms. Average 7.9 sales per second. The 898 samples observed a minimum of 228 MiB free host memory and no blocked database sessions at the sample times.

**5 minutes** · 2,399 unique checkout keys, 2,399 matching cash payments, ৳239,900 total. Final stock 2,601 units. 252,399 distinct invoices including history. Median 55 ms, peak 234 ms. Average 8 sales per second. The 150 samples observed a minimum of 2,189 MiB free host memory and no blocked database sessions at the sample times.

All scheduled workload categories returned successfully. The worst minute in the long test reached 13,582 ms checkout p95, while the final minute was 98 ms. Low free memory and concurrent jobs coincided with the slowdown. Sampling cannot rule out short locks or application queueing. PostgreSQL measurements during the two-API run showed elevated waits on the shared document sequence. No sequence was moved outside the sale transaction to improve timing. The Phase 14 reference was 1,343 ms for 30 cashiers and 295 ms for a 15-minute paced run. The scale, readers and machine pressure changed, so this comparison cannot establish a speedup.

**Decision before Phase 16.** The short final-code paced run met its p95 target. The simultaneous burst missed the target even without the other jobs. The last eight isolated rounds still ranged from 1,071 to 1,159 ms at p95. The longer run showed a large slowdown under contention. A fresh 30-minute final-code qualification and repeated fast bursts are still required before signing off performance.

**Next engineering work.** Instrument the wait before each sale enters the transaction, time inventory validation and document-sequence lock acquisition, then measure ledger posting and receipt assembly separately. Compare repeated hot-SKU and independent-cart runs at 10, 20, 30 and 50 terminals. Trace the browser from navigation through session restoration, first product response and render. For search, compare the query plan, response time and rendering time for both broad and selective terms. Change one bottleneck at a time and preserve the existing rollback, replay, accounting and access assertions.

## Test evidence

**902 passing automated checks** across 476 backend integration and scheduler cases, 41 backend adapter, checkout and warranty tests, 293 targeted POS tests, 23 hardware bridge tests, 50 merchant website tests and 19 storefront tests. Complete reruns of the two initially failing groups passed. Counts exclude duplicate runs, standalone browser scenarios and restore checks. The POS suite is a selected regression set. The backend groups span checkout, ledger, reporting, returns, storefront tenancy, inventory, coupons, backup and access control. These counts are not a percentage of code coverage.

The backend, POS app, bridge and strict ES2024 Playwright harness type checks passed. The isolated POS production build passed with a chunk-size advisory. The two Next.js suites passed. Browser evidence includes 19 merchant workspace checks, 10 shopper checks, seven standalone Chromium offline scenarios and real local Playwright workflows.

| Exercise | Observed result |
| --- | --- |
| Member order | The merchant published a store. A member checked out, tracked the order and saw the request close. The local trading day reconciled four sales, ৳540 gross cash, ৳120 of refunds, zero due, no unresolved stock holds or conflicts and eight balanced posted journal entries. Drawer closes were ৳720, ৳300 and ৳400. |
| Guest order | Requote after a changed delivery policy, preserve the purchased rule, refund ৳90 then ৳150, replay the payment safely and close with ৳500 counted, zero variance and 10 units on hand. |
| Two processes | The same checkout key returned the same sale for the last unit. Distinct competing keys produced one success and one insufficient-stock response. Forty further simultaneous sales produced p95 values of 2,612 ms and 3,055 ms in two trials. Each trial reconciled 42 sales, ৳4,200 of payment rows, zero units remaining, a ৳4,700 expected drawer including opening float, and no unbalanced posted journals. The final trial also confirmed literal special-character searches, cashier cost redaction and cross-merchant isolation. |
| Bound register | On the isolated local API, Chromium rendered the first item in 2,541 ms. Full preparation took 100,040 ms through 301 catalog pages and 94 allowance requests. The database held 187,501 active grants for that terminal. After the browser went offline, a ৳100 cash sale was saved, the tab closed, and a new tab reconnected. One sale, ৳100 and stock moving from 10 to 9 were confirmed after reload. |
| Local storage | A separate fixture with 187,501 allowances took 821 ms to refresh and 6 ms to debit three variants across two buckets. This excludes server and network time. Two tabs could spend the final allowance only once. Invalid quantities, duplicate rows, foreign IDs, invalid expiration data, an interrupted download, switching registers, reloading offline, legacy quarantine and recovery were checked. |
| Restore at scale | A 233,057,982-byte plain dump. Source checks and dump took 29.9 s. Restore and verification took 126.4 s. All 15 counts and digests matched. Included 250,501 sales, 750,501 lines, 250,501 payments and 187,500 allowances. The extra sale and product came from the separate last-unit browser race. This large fixture had no posted journals. |
| Restore with finance | A separate source check and dump took 6.5 s. Restore and verification took 24.3 s. All 15 counts and digests matched, including 285 journals, 939 journal lines, 70 refunds, 16 online payments, 54 shipments and 805 order events. Encrypted backup tests also covered tampering and cross-tenant denial. No real backup was restored over a running shop. |

## Verification method and scope

- Used three disposable PostgreSQL 16 servers bound to loopback. Kept the developer's databases and regular application ports separate. The backend used mock payment, console mail, local media and disabled jobs. Used a fresh test secret and isolated test identities. No merchant credentials or production records were used.
- Synthetic quantities include one real fixture product in addition to generated history. Each historical invoice has three lines for the same variant. Imported rows do not simulate the distribution of a real shop, long text, customer activity or the hardware path. Cashiers have distinct accounts. The burst sends ten sequential sales per account, with accounts starting together and readers competing. Its rounds are grouped by each cashier's request number. The two-process ledger scenario is a separate workload.
- The 30-minute paced test targets eight cash checkouts per second across 50 users plus five readers, each scheduled every three seconds. It uses a test-only 45-minute access token. It did not exercise refresh-token expiry. The server for that run was started after the search changes, before the later checkout, payment-clock and device changes. Other suites, compilation and data preparation shared this Windows host. Treat the long run as endurance evidence for that snapshot. A separate five-minute run used the final code and schema on a fresh cluster after the overlapping jobs ended.
- The initial public receipt browser test read the URL at the top level of a response instead of under `data`. The corrected harness opened a real issued token. The early isolated IndexedDB test also reused a newly populated terminal for its legacy scenario. The final test uses a distinct branch and terminal for legacy recovery. The separate-key loser in the stock race returns the existing HTTP 404 insufficient-stock response. The test checks the error text as well as status. Reusing a key for a changed payload returns 409.
- The POS production build used the isolated API at localhost port 3015 and merchant app at 3016. The local Next.js previews used the existing qualification builds. Shopper and editor browser fixtures cover simulated failures. The member and guest journeys exercise the local applications and database together. The isolated browser tests do not simulate a real internet connection, low-end mobile CPU, radio coverage or an actual OS crash.

## Reproduction

1. Create a disposable PostgreSQL test cluster on loopback and a database named `ezpos_test`. Point `DATABASE_URL` and `E2E_DATABASE_URL` to that database on an explicit port. Require isolated settings and mock providers. Run `node scripts/migrate.mjs` from the backend. Enable `pg_stat_statements` on the test server for query measurements. Use a separate cluster for each simultaneous test group.
2. Run each backend test group in the inventory serially with Node's test runner and the tsx loader. Enable integration tests. Run the POS targeted suites and the two Next.js test suites with Vitest, then the hardware bridge tests and `node offline-allowance-smoke.mjs` from the POS directory. The offline harness intercepts only the remote adapter and terminal identity. The separate bound-register scenario uses the real local API.
3. Use the isolated ports in [Playwright configuration](../apps/web-pos/playwright.merchant.config.ts). Set `E2E_ISOLATED_PORTS=1`. Build the POS preview into `node_modules/.cache/merchant-isolated`. Use the existing merchant Playwright configuration and `MERCHANT_GUEST` set to 0 and 1 in separate runs.
4. For scale set `E2E_CORE_POS_LOAD=1`, `E2E_COMMERCIAL_SCALE=1` and `E2E_PHASE15=1`. Select “measures large catalogs” for the burst, “a bound register” with `E2E_BOUND_REGISTER=1` for the browser download and “across two API” with `E2E_MULTI_API=1` for ports 3015 and 3018. For a separate sustained run select “sustains mixed” and set `E2E_CORE_POS_SUSTAINED=1` and `E2E_CORE_POS_LOAD_MINUTES=30`. For the short isolated check use 5 minutes. Use a fresh fixture for each scale run. The workload is opt-in and writes synthetic records.
5. For a restore drill, take a PostgreSQL plain dump of the quiescent test database. Restore into an empty, separately named database with stop-on-error enabled. The available PostgreSQL 18 client emitted a transaction-timeout setting unsupported by PostgreSQL 16. Only that setting was removed from the restore copy. Compare table counts and an ordered aggregate of row digests between source and restore. These digests detect accidental differences and are not an authenticity signature.

## Remaining release gates

| Priority | Evidence required |
| --- | --- |
| Blocking · checkout | Meet the latency budgets on representative branch devices and hosting, with mixed catalog distribution, separate registers, active ledgers, hot items and independent carts, multiple API processes and realistic latency. Trace queue wait, database locks, receipt assembly and CPU separately. Keep the rollback-safe document sequence, stock locks and payment replay rules intact. Repeat the full endurance run on the final candidate with token renewal. |
| Blocking · money and delivery | Use provider-issued test accounts and a reachable test callback. Reconcile captures, missing and repeated callbacks, bank references, refund settlement, fees and reversals. Confirm issued courier IDs, declared COD, failed delivery, partial returns, return scans and bank remittance. Validate the configured redirect origin with actual provider responses. Text fixtures cannot certify settlement. |
| Blocking · branch operations | Check receipt paper, scanner models, drawer wiring, serial and weighed items, scale readings, offline cold start, storage pressure, real device handover, power interruption and recovery on supported devices. Record the operating system and browser. Reconcile physical drawer counts and paper receipts. |
| Blocking · data and release operations | Measure write blocking during index creation on a production-shaped copy. Confirm the timezone of historical payment writers and reconcile near-midnight collections against the bank or cashier records. Test key, media and off-site backup recovery, retention, restore objectives, TLS, proxy, email and alert delivery. Obtain operational sign-off before rollout. |

**Rollback and incident handling.** Pause affected checkouts and preserve the original idempotency keys, device outbox, provider references and drawer events. Do not repeat an ambiguous charge, booking or physical command. Reconcile stock, receipts, payment allocations, journals and cash before resuming. A code rollback can leave the two additive search indexes in place. Review the payment clock separately before changing the default. Older clients cannot interpret bucketed grants. Sync or quarantine pending sales, then refresh allowances online with the selected client before accepting more offline sales. Never overwrite newer sales with a backup.

All three disposable database servers were shut down. Automatic approval review blocked deletion of the synthetic clusters and four dump files under the local execution policy. Test data remains in the Windows temporary directory under `ezphase15-c19b37`. No database dump was added to the repository.

**Phase 16 remains unstarted.**
