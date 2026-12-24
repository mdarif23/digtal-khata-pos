# Phase 11 · Online store and POS production readiness

13 December 2026 · Asia/Dhaka · Local test environments only

**Decision — keep deployment and real-money trading on hold.** The controlled sales, inventory, refund and restore checks passed. No staging or production systems were changed. No customer messages, gateway charges, courier bookings or device commands were sent to real recipients.

[Phase 10 findings](ONLINE-STORE-PHASE-10-REPORT.md) · [Selected test evidence](ONLINE-STORE-PHASE-11-TESTS.txt) · [Load measurements](ONLINE-STORE-PHASE-11-LOAD.json) · [Prior release gates](ONLINE-STORE-PHASE-8-REPORT.md)

## Changes and evidence

| Work area | What changed | What the tests established |
| --- | --- | --- |
| 11.1 Concurrent sales | Added [checkout scheduling](../apps/api/src/modules/sales/checkoutQueue.ts) to the existing [sale transaction](../apps/api/src/modules/sales/sales.service.ts). Carts sharing a variant wait before borrowing a connection. Variant locks have a consistent order. Large catalog, receiving and sales history reads run one at a time per business on each API worker. | Overlapping carts release correctly after an error. Different products and merchants can proceed. POS and hosted checkout competed for one unit. One sale and one payment succeeded, and the other branch kept its four units. A live reservation blocked offline replay until cancellation. |
| 11.2 POS initial load | [16 secondary routes](../apps/web-pos/src/routes/AppRoutes.tsx) now load on demand through the existing React Suspense boundary. The checkout page stays in the initial bundle. | The Vite entry fell from 2,309.88 to 1,529.37 kB minified, a 33.8% reduction. Gzip fell from 687.56 to 478.27 kB. The entry is still large. A route never visited before a network outage may need connectivity to fetch its chunk. |
| 11.3 Database driver | Serialized reads sharing one transaction in [storefront purchase paths](../apps/api/src/modules/storefronts/sellability.ts), [finance](../apps/api/src/modules/finance/finance.overview.service.ts), sales controls, due management, procurement and supplier invoices. Independent pool reads remain parallel. | Trace output identified the financial overview and purchase-path warnings. A separate overlapping insert in the storefront test fixture also needed correction. The corrected tests ran without the client.query deprecation. No warning suppression or driver replacement was used. |
| 11.4 Refunds | Added an additive `netSalesIncludingShipping` value to [analytics](../apps/api/src/modules/storefronts/analytics.controller.ts). The [English and Bangla display](../apps/website/src/components/account/store-analytics.tsx) now shows net sales including delivery, excluding VAT, after refunds. Existing revenue and shipping fields remain available. | The same hosted sale reported ৳240 before a return, ৳120 after one unit and ৳0 after both units. Replaying a refund had no second financial effect. |
| 11.5 Offline sales | [Browser stock grants](../apps/web-pos/src/features/pos/offline/allocations.ts) now cover the full cart in base units. One IndexedDB transaction reserves units and records the sale. New grants, outbox rows and sync history are scoped to the user, business, location and register. The backend debits allocated quantities inside the sale transaction. | Two Chromium tabs competing for three units recorded one sale. A refresh with a pending sale could not replenish it. A duplicate key could not debit twice. A different terminal saw no new entries. Expired or missing server grants flag already-recorded allocated sales for review. |
| 11.6 PostgreSQL 16 | Rehearsed clean installation and upgrade on disposable PostgreSQL 16.16 clusters and tested a logical restore into a separate database. | See migration checks below. The database was local. No production volume, external object store or managed database was accessed. |
| 11.7 Payments and couriers | Exercised the existing SSLCommerz sandbox adapter using intercepted requests. Added [Steadfast contract checks](../apps/api/src/modules/commerce/steadfast.client.test.ts) for mismatched invoices, ambiguous responses, rejection, tracking and return statuses. | Mock payment initiation, verification, invalid responses, duplicate callbacks, statement import and remittance replay passed. There were no configured provider sandbox credentials in the test environment. Provider acceptance is still open. |
| 11.8 Devices and recovery | Exercised local bridge, scanner, receipt, print label, drawer, terminal, backup and restore paths. | Terminal binding, keyboard scanner deduplication, drawer command bytes, lost acknowledgement, unknown outcome, encrypted backup checks, tamper rejection, tenant separation, full restore and selective restore passed. No physical hardware or staffed shift was tested. |
| 11.9 Regression | Rebuilt both Next.js applications and the POS. Repeated the registered and guest commercial journeys and large catalog workloads. | See test counts and tradeoffs below. The merchant used the owner session for fulfillment and POS returns. Restricted roles were checked separately. |
| 11.10 Release decision | Documented prerequisites, operational stops and rollback steps below. | Local evidence is sufficient for further controlled testing. Public readiness remains unproven. |

## What changed for merchants

**Refund policy still needs a business decision.** The existing calculation continues to pay the proportional delivery share. A ৳240 order with two ৳100 items, a ৳20 discount and ৳60 delivery returns ৳120 per unit, including ৳30 of shipping. Shipping charged remains a gross reference amount and should not be added to the new net-sales metric. Refunds count on their transaction dates. A refund-only period can legitimately be negative. No payout, VAT or ledger rule was changed without approval. The separate finance breakdown still allocates the full ex-VAT refund to product revenue.

**Offline requirements have tightened.** A browser checkout now needs a bound register, a branch and valid cached stock for every line. Open-policy items in this browser are also capped by cached availability. The request currently prepares up to 2,000 distinct variants per refresh. An item without a current allowance needs connectivity. Existing physical sales arriving through the legacy replay path are still accounted for even when an overage needs review. Explicit open mode can still result in negative stock on replay. Physical stock, disconnected devices and online reservations cannot be assumed to be in sync at all times.

Before upgrading a shared register, sync older pending entries under their original operator and confirm an empty queue. Pre-upgrade entries have no reliable ownership stamp and retain legacy handling. Never erase browser storage as a recovery shortcut. Bind the register and refresh allowances online before its next disconnected shift.

| Cash reconciliation | Opening | Cash received | Refunded | Expected | Counted | Variance |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Member, one unit returned | ৳500 | ৳240 | ৳120 | ৳620 | ৳620 | ৳0 |
| Guest, two units returned | ৳500 | ৳240 | ৳240 | ৳500 | ৳500 | ৳0 |
| Split COD, pickup and pickup refund | ৳500 | ৳250 | ৳100 | ৳650 | ৳650 | ৳0 |

The last case excluded ৳50 paid by card. The hosted guest lost the checkout response after commit and recovered the same sale. Both journeys used the POS return dialog. The member requested a return, the merchant approved it, and the shopper saw closure. Approval alone paid nothing. Counts were supplied through the register API. The Phase 10 UUID requirement for partial COD payments still applies.

## Performance and tradeoffs

Two stock races, a burst of 80 sales and two five-minute mixed workloads used local builds. Each large fixture had 10,000 seeded products plus a selling product, 12,500 seeded variants, 6,000 historical sales, 18,000 sale lines, 2,000 purchase orders and 12,000 purchase lines. The burst ran eight checkout clients repeatedly against the same SKU with concurrent reads. The two burst comparisons used separate disposable PostgreSQL 16.16 clusters with the same settings. Timings include request and response handling. They are local observations, with no merchant-approved service level.

| Burst metric | Before | After |
| --- | ---: | ---: |
| Successful sales | 80 | 80 |
| Median checkout | 298 ms | 498 ms |
| Checkout p95 | 7,051 ms | 892 ms |
| Maximum checkout | 7,602 ms | 1,136 ms |
| Mixed test elapsed | 10.257 s | 7.371 s |
| Catalog p95 | 1,463 ms | 1,422 ms |
| History p95 | 1,538 ms | 1,501 ms |
| Receiving p95 | 1,466 ms | 1,407 ms |

Checkout p95 fell 87.3%, while the median rose 200 ms. The new scheduling trades some fast responses for a shorter wait at the slow end. The product, sales and receiving responses together still carried about 29 MB per complete round. Pagination and smaller projections remain good candidates for a later iteration. Monitor median and tail together. The queue is process-local. Database locks and idempotency are still required across processes.

The sales history query now supplies the merchant key on both sides of the join and uses two bound integer arrays instead of expanding thousands of parameters. A separate check of 500 purchase cancellation lookups fell from 912.831 ms with repeated sequential scans to 3.533 ms using the new index. These SQL measurements do not represent complete HTTP request time.

### Five-minute mixed traffic

Eight cashier clients targeted one sale per second each with staggered starts. Five readers each requested a large list every three seconds. The clients waited for the previous response before sending the next request. Slow responses therefore reduce the achieved volume. Both runs used PostgreSQL 16.16. One shared the computer with other qualification jobs. The repeat used a separate merchant with no competing build or regression suite during measurement.

| Local run | New sales | Median ms | p95 ms | p99 ms | Max ms | Failed checkouts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Shared machine | 2,104 | 390 | 1,995 | 2,903 | 4,629 | 0 |
| Dedicated run | 2,384 | 91 | 395 | 925 | 1,603 | 0 |

The shared run reconciled 2,104 payments for ৳210,400 and 2,896 units remaining. The dedicated run reconciled 2,384 payments for ৳238,400 and 2,616 units remaining from 5,000. There were no failed read requests. The dedicated run recorded 150 database activity samples. A separate SQL check confirmed 80, 2,104 and 2,384 distinct new sales respectively, each group matching its payment count and value.

| Dedicated reads | Requests | Median ms | p95 ms |
| --- | ---: | ---: | ---: |
| catalog | 92 | 303 | 1,008 |
| salesHistory | 92 | 403 | 1,065 |
| purchaseList | 94 | 205 | 520 |
| purchaseSearch | 100 | 46 | 72 |
| receivingItems | 91 | 257 | 998 |

For context, Phase 10 on PostgreSQL 18 recorded 2,365 paced sales at 825 ms p95. The database, local contention and scheduling changed. Neither this reference nor the burst is a controlled comparison for the paced test. The spread between the two Phase 11 runs warrants capacity testing on the intended infrastructure.

## Verification scope

| Selection | Passed |
| --- | ---: |
| Backend integration and scheduler checks, distinct cases | 382 |
| Checkout, tender validation, SSLCommerz and Steadfast contract tests | 22 |
| POS UI, scanner, barcode, register, terminal, receipt and offline checks | 137 |
| Merchant website | 47 |
| Storefront | 19 |
| Hardware bridge | 21 |
| **Distinct automated checks** | **628** |

The backend total counts 94 core, 137 commercial, 73 purchase, 59 extended, and 42 backup and terminal cases. It subtracts 24 repeated offline and storefront cases and adds one new weight test. Browser, load and database drills are separate. These are selected regressions. This count does not include every repository test.

- Two hosted Playwright journeys, the two-cashier last-unit test, the burst and two sustained workloads ran against real local HTTP services. The [merchant scenario](../apps/web-pos/e2e/hosted-merchant.qualification.ts) tests net sales at each return step. The [load harness](../apps/web-pos/e2e/core-pos-load.spec.ts) now saves all eight cashier timings for each of ten burst rounds.
- The [two-tab test](../apps/web-pos/offline-allowance-smoke.mjs) ran the actual TypeScript grant and outbox code in Chromium against fixture grants. The [shopper smoke](../apps/web-pos/store-shopper-smoke.mjs) completed ten checks, including 320 px, Bangla, zoom, keyboard, recovery and simulated payment return.
- TypeScript passed for the backend, POS application, merchant and load scenarios, and bridge. The scenario type check uses ES2024 because the existing concurrency test uses Promise.withResolvers. Both Next builds and the POS Vite build passed. Git whitespace verification passed. Node and Vite still emitted tooling warnings about module registration, test localStorage and chunk size.
- Tests exposed errors in the first sequencing refactor, including an invalid spread declaration in procurement and two arrays needing explicit types. Both were corrected before qualification. The early fixture warning from inserting four size options concurrently was removed by serializing the setup.

### Database upgrade and recovery

1. [Migration 0222](../apps/api/drizzle/0222_purchase_item_lookup.sql) adds a purchase-first index. [Migration 0223](../apps/api/drizzle/0223_offline_weight_allowances.sql) converts two offline allowance counters to decimal quantities. The POS accepts three decimal places for weight. Previously the grant ledger used integers and refresh rounded down to whole units. A prepared 3-unit allowance, 1.125-unit sale and retry must leave 1.875 units. The [regression case](../apps/api/src/test/offlineTerminal.integration.test.ts) checks this after a server refresh.
2. The disposable upgrade preserved all ten existing allowance rows, 42 units granted and 41 units consumed. Applying the migrator again made no further changes. A separate clean database also installed all 224 entries from zero and accepted a second migration pass. The load and hosted scenarios used whole units before the scale migration. The final offline and multi-terminal checks cover the updated schema.
3. The application's encrypted backup suite tested verification, tamper rejection, full restore with safety backup, selective restore, tenant separation and preservation of active inventory blocks. The test used filesystem storage.
4. A separate PostgreSQL logical restore used the installed PostgreSQL 18.6 client tools with PostgreSQL 16.16 source and destination servers. The script removed the client-generated `SET transaction_timeout = 0` line unsupported by PostgreSQL 16 and used `ON_ERROR_STOP`. The dump excluded owner and privilege statements. Recovery verification compared aggregate sales, tender, refund and stock amounts, register and purchase counts, migration count, allowances and conflict counts. For the final restore, ordered row checksums matched across all eight selected tables. These covered 24,734 sales, 72,672 sale items, 24,554 payments, 52 refunds, 50,280 stock rows, 38 register transactions, 15 offline allowances and 59 sync conflicts. This does not certify other tables, cluster roles, object storage, media, recovery objectives or point-in-time recovery.

## Release checklist

| Owner | Before permitting a real pilot | Stop condition |
| --- | --- | --- |
| Engineering | Freeze the exact revision. Rehearse both migrations on representative data, including write lock duration. Verify a second migration pass, indexes, grant precision and accepted latency limits on the intended worker count. | Failed migration, long write block, lost grant, rising backlog, or checkout latency outside agreed limits. |
| Merchant and finance | Approve the delivery-fee rule and the finance breakdown. Reconcile one sale, split collection, partial and full return, statement, payout and bank deposit through authorized provider test accounts. | Any unexpected payout, duplicate charge or unexplained ledger, drawer or stock difference. |
| Payments and courier operators | Verify provider-issued credentials, callback routing and signatures, delayed or repeated callbacks, failed delivery, booking recovery, remittance and refund confirmation. Keep unverified providers disabled. | Unverifiable callback, unresolved payment state or duplicate booking. |
| Branch operations | Drain old offline queues and test two actual registers, a scanner, a scale, receipt printer and drawer. Include a network interruption, reboot, operator change, physical count and return. Check phone layouts in both languages. | Missing outbox entry, cross-register exposure, incorrect quantity, lost receipt or unexplained drawer variance. |
| Operations | Verify DNS, TLS, proxy, email, object storage and alert delivery. Assign incident owners and verify backup restoration, worker interruption and recovery on the target stack. | No working alert route, unavailable evidence or recovery beyond the accepted time or data-loss limit. |

### Rollback and incident response

1. Pause new checkout and fulfillment for the affected merchant. Record the time, business, location, invoice and provider references. Preserve pending checkout keys, local outboxes, callback records and stock holds.
2. Reconcile uncertain gateway and courier outcomes against their original references before allowing another charge, refund or booking. Keep processing confirmed settlements under supervision. Do not reset browser data or manually duplicate payment rows.
3. Use the last approved app build only after testing compatibility with the updated numeric columns. The purchase index can remain. Avoid casting quantities back to integers when fractional records exist. Prefer a forward fix for incompatible code. Restore a backup into an isolated destination and compare post-backup transactions before any cutover.
4. Reopen one merchant only after duplicate protection, stock, refunds and drawer balances reconcile. Observe a complete settlement and return cycle before adding locations. Nothing in this checklist was executed against a live system.

## Reproducing the local checks

Follow the [Phase 10 disposable database and browser setup](ONLINE-STORE-PHASE-10-REPORT.md) using PostgreSQL 16 and this revision. Use no live credentials. Dedicated test databases are required because the integration suites change test subscriptions and the backup suite restores synthetic tenants. The first cluster handled regressions and recovery. A second cluster handled final load and browser checks. Use psql on PATH and isolated media roots. The test server uses mock payment, console mail and disabled jobs.

In the backend, run migrations, seed the Playwright trial fixture and execute the following groups serially. The [Phase 10 report](ONLINE-STORE-PHASE-10-REPORT.md) defines Invoke-LocalStoreChecks. Add `--trace-deprecation` to node for diagnostic output.

```powershell
Invoke-LocalStoreChecks "storefrontPlatform cashRegisters onlineOrderLedger onlineOrderFulfillment orderAssignment offlineTerminal offlineReplay storefront"
Invoke-LocalStoreChecks "cashManagement commerce exchanges locations offlineReplay offlineTerminal onlineProfitability rbac stockTransfers storefront storefrontScheduler financeLedger financeOverview financeReports"
Invoke-LocalStoreChecks "batchFefo purchaseList purchasesReceive purchaseLifecycle"
Invoke-LocalStoreChecks "payments webhooks saleIntents financeTools financeOwner procurementIntelligence supplierFinanceRisk salesUom salesReportingAmounts"
Invoke-LocalStoreChecks "backups multiTerminal terminals"
node --import tsx --test --test-concurrency=1 --test-force-exit src/modules/sales/checkoutQueue.test.ts src/modules/sales/sales.validation.test.ts src/modules/commerce/steadfast.client.test.ts src/modules/subscriptions/gateway-contract.test.ts
node --max-old-space-size=6144 node_modules/typescript/bin/tsc --noEmit
```

From pos, after the qualification builds, run the two merchant journeys, the burst and the five-minute workload from Phase 10. Save the JSON outputs under separate paths. Run the additional checks below. Run Vitest in each Next application. In apps/hardware-bridge run `npm test` and `npm run typecheck`.

```powershell
node node_modules/vitest/vitest.mjs run --maxWorkers=2 src/features/online-orders offline PermissionGuard register delivery receipt barcodes terminalBinding useProducts
node node_modules/typescript/bin/tsc -p tsconfig.app.json --noEmit
node node_modules/typescript/bin/tsc --ignoreConfig --noEmit --skipLibCheck --strict --module ESNext --target ES2024 --moduleResolution bundler --types node playwright.merchant.config.ts e2e/hosted-merchant.qualification.ts e2e/core-pos-load.spec.ts e2e/core-pos-concurrency.spec.ts
node offline-allowance-smoke.mjs
```

The new index, scale conversion and all test records were applied to disposable databases only. No deployment took place.
