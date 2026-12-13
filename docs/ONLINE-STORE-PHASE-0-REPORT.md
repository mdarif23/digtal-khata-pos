# ezPos Online Store · Phase 0 verification report

**13 December 2026 · Commit 68e5e545 · Local baseline · Phase 1 has not started**

**Decision** — Keep the shared POS architecture. Prioritize storefront attribution and measurement. Hold commercial rollout. Phase 0 produced a reproducible technical baseline, with open acceptance items for browser journeys, provider evidence and business sign-off. No application fixes or migrations were applied to the working installation.

[Implementation plan](ONLINE-STORE-IMPLEMENTATION-PLAN.md) · [Selected test output including failures and reruns](ONLINE-STORE-PHASE-0-TESTS.txt)

## 1. Findings that change the roadmap

| Priority | Observed behavior | Business consequence | First owner and release gate |
|---|---|---|---|
| P0 | An empty second store showed 5 orders, ৳1,350 and 500% conversion after one test visit. It had no sales. | Sales cannot be attributed reliably. Summing stores duplicates business totals. | Data and commerce, Phase 1 |
| P0 | Both payment methods were explicitly disabled. A COD checkout still created a completed unpaid sale and reduced stock. | Merchant payment preferences do not reliably control order acceptance. | Checkout, Phase 2 |
| P0 | A store with zero published products and zero delivery zones published successfully. | Live status gives no assurance that a customer can buy. | Storefront platform, Phase 2 |
| P0 | All four standard seeded plans returned 403 for hosted store creation. The local installation has a different catalog with one active paid plan offering hosting. | A fresh installation cannot reproduce a hosted-store onboarding path from its standard plans alone. | Product and subscriptions, before self-service testing |
| P0 | A hosted gateway payment remained pending after its stock hold expired. The general commerce expiry suite still passed. | Staff can see an open order with no active stock hold. Late payment and recovery need a defined policy. | Payments and inventory, Phase 3 |
| P1 | A serial-tracked product could be published. Checkout returned a generic failure. | An electronics seller can advertise an item that cannot be ordered. | Catalog, Phase 2 exclusion and Phase 5 fulfillment |
| P1 | The offline counter-delivery fixture still fails with OFFLINE_BATCH_REQUIRED. | The later steps of that mixed workflow remain unverified. | POS and QA, before offline delivery release |

The earlier readiness percentage was a qualitative estimate. These results replace it with specific evidence and release conditions. Passing test counts measure selected cases only.

## 2. Scope, environment and safeguards

- Inspected the current account site, customer renderer, backend routes, commerce jobs, schema, POS order components and finance services. Read only aggregate counts from the local database configured by the backend, using a read-only PostgreSQL connection. These counts describe this workstation, not a deployed production environment.
- Started a separate PostgreSQL 18.6 cluster on loopback port 55961. Applied the repository's 215 migrations to disposable databases. Ran the guarded integration tests only against the isolated database named ezpos_test. This matters because the platform test setup clears storefront media and certain prior fixtures.
- Used the existing backend on an isolated port and temporary frontend source copies, with Next development servers on ports 35961 and 35962. Used mock payments, synthetic owners, example.test accounts and console email. Disabled the scheduler for manual probes and called the actual expiry sweep explicitly. No real payment, courier dispatch, domain change or customer message.
- Browser control was unavailable during this run. Local HTTP rendering, authenticated owner API requests, checkout bridge requests, component tests and database verification were possible. The earlier signed-out check of port 3001 reached sign-in. This report does not certify authenticated screenshots, mobile interactions, visual quality or Bangla layout. Temporary services were stopped after testing.

### Working installation baseline

| Aggregate | Result | Interpretation |
|---|---:|---|
| Migration journal entries | 215 | Same count as the fresh test cluster. This alone does not establish schema equality. |
| Active plans / plans with hostedStorefront | 5 / 1 | One active paid plan includes hosting. Three plans expose customStorefront. These flags are different. |
| Active or trialing subscriptions on a hosting-enabled plan | 0 | Check the intended merchant's plan before expecting Create Store to work. |
| Products / serial-tracked | 34 / 0 | Synthetic fixtures were needed for electronics. |
| Storefronts / custom_storefront orders / analytics events | 0 / 0 / 0 | No historical customer conversion or revenue baseline can be inferred here. |
| Active reservations / stale active reservations | 0 / 0 | No aged holds at sampling time. |
| Captured sale payment intents without any payment on the same sale | 0 | Limited existence check. Hosted payments also use a separate table. No provider statement reconciliation was possible. |

## 3. What ran and what failed

| Suite | First usable configuration | Follow-up | Scope |
|---|---:|---:|---|
| Website Vitest | 39/39 | — | Six files, including nine online-store API/helper tests. No authenticated dashboard interaction. |
| Storefront Vitest | 5/5 | — | Theme and rate-limit tests. No checkout browser coverage. |
| POS selected Vitest | 17/17 | — | Order tables, status, labels, Steadfast returns, refund workflow and queue |
| Hosted storefront platform | 18/18 | — | Lifecycle, tenancy, visibility, checkout, payment mock, shopper accounts, pickup, domains, analytics |
| Storefront API | 9/9 | — | Catalog, scopes, orders, isolation, media, quota |
| Online order ledger | 4/5 | 5/5 | Trial lacked advanced reporting. Expanded fixture passed the complete payout test. |
| Online order fulfillment | 6/8 | 7/8 | Trial location cap blocked rerouting. Expanded fixture passed rerouting. Offline batch case still failed. |
| Commerce core | 8/8 | — | Reservations, allocation, concurrent orders, cancellation, sweeps, shopper linkage and business modes |
| Bundle scenarios | 8/8 | — | Component stock, promotions, refunds and concurrency. Hosted pickup bundles remain a separate restriction. |

**116 of 117 distinct selected cases passed under the final test configurations.** Counts include 61 frontend cases and 56 backend cases. Reruns are counted once. This is not a clean default-plan run. The first four backend suites together passed 37/40 after normal seeding, then 39/40 with suitable fixture entitlements. The two additional backend suites ran with the expanded fixture.

### Why the configurations matter

1. Migrations alone left the free-trial plan absent. The first hosted suite failed 18/18. Its helper updates an existing subscription and silently changes zero rows when no subscription exists. Recreating a clean isolated database and running [seed-plans.ts](../ezPosBackend/scripts/seed-plans.ts) restored the setup prerequisite.
2. Platform tests supply plans with explicit hosting. To test onboarding separately, a synthetic owner with an active subscription was assigned each standard plan in turn. Free trial, Starter, Professional and Enterprise all returned 403 when creating a hosted store. An explicitly entitled fixture returned 201. Confirm the commercial plan policy before changing any feature flags. Do not grant hosting universally to make tests pass.
3. The fulfillment failure at [line 231](../ezPosBackend/src/test/onlineOrderFulfillment.integration.test.ts#L231) was a one-location limit. The ledger failure at [line 419](../ezPosBackend/src/test/onlineOrderLedger.integration.test.ts#L419) was at the profitability report, after remittance assertions. The [report route](../ezPosBackend/src/modules/reports/reports.routes.ts#L200) requires advancedReports. Changed only the disposable trial fixture to three locations, multiLocation and advancedReports. Both scenarios passed on rerun.
4. The persistent [offline fixture](../ezPosBackend/src/test/onlineOrderFulfillment.integration.test.ts#L699) submits a batch-tracked item without a physical batch. The [sales service](../ezPosBackend/src/modules/sales/sales.service.ts#L1630) rejects it. Preserve this rule. Add an explicit negative case and provide a valid batch in the positive fixture. Verify the actual offline client separately before classifying this as a customer-facing defect.

## 4. Architecture map and ownership

| Boundary | Verified implementation | Reuse decision |
|---|---|---|
| Account management | [OnlineStoreCenter](../ezPosWebsite/src/components/account/online-store-center.tsx) loads stores and themes for the active business. [StoreShell](../ezPosWebsite/src/components/account/store-shell.tsx) exposes overview, customization, pages, products, domains, analytics and settings. | Extend the existing routes. Preserve business, store and location context on links to POS. |
| Access and subscriptions | [Storefront routes](../ezPosBackend/src/modules/storefronts/storefronts.routes.ts) use membership, storefront.view for reads and full access plus storefront.manage for writes. Creation, custom domains and analytics activation have separate feature checks. | Retain entitlement enforcement. Inspect editor versus publisher separation and plan visibility. |
| Publishing | [Lifecycle service](../ezPosBackend/src/modules/storefronts/storefronts.service.ts#L437) validates theme config, serializes version creation and publishes a snapshot. Restore creates a new version. | Keep snapshots. Add a shared readiness decision and define snapshot scope. |
| Rendering | [Tenant resolver](../ezPosStorefront/src/lib/tenant.ts) and [internal controller](../ezPosBackend/src/modules/internal/storefront.controller.ts#L100) resolve hosted config, preview, pages, active zones and enabled payment methods. | Use the same renderer for previews. Verify mixed live and versioned fields. |
| Catalog | [Catalog service](../ezPosBackend/src/modules/storefront/storefront.catalog.service.ts#L229) filters published products, uses active variants, price rules, images and allocation-aware availability. | Preserve POS product and variant IDs. Review the 5,000 visibility-row ceiling before scaling. |
| Orders | [Checkout bridge](../ezPosStorefront/src/app/api/checkout/route.ts) forwards the cart. [Internal checkout](../ezPosBackend/src/modules/internal/storefront.controller.ts#L318) resolves the business, zone and shopper. [Commerce](../ezPosBackend/src/modules/commerce/orders.service.ts#L269) reprices and reserves on the existing sale. | One sale, one inventory source. Persist origin for all hosted orders at creation. |
| Operations | [POS online orders](../pos/src/features/online-orders), [fulfillment](../ezPosBackend/src/modules/commerce/fulfillment.service.ts), [pickup](../ezPosBackend/src/modules/commerce/pickup.service.ts), [order routes](../ezPosBackend/src/modules/commerce/ordersAdmin.routes.ts) and timeline already support differentiated staff actions. | Add scoped views over these operations. Keep order, payment, stock and shipment states independent. |
| Finance | [Order payment verification](../ezPosBackend/src/modules/commerce/orderPayments.service.ts), [Steadfast payouts](../ezPosBackend/src/modules/finance/steadfastPayouts.ts), refund follow-ups and SSLCommerz matching already exist. | Surface existing services. Distinguish a customer payment from the courier remitting money. |
| Background processing | [Scheduler](../ezPosBackend/src/jobs/scheduler.ts) and [commerce sweeps](../ezPosBackend/src/jobs/commerceJobs.ts) handle reservations, pickup expiry and reminders. | Verify each job against the records written by its real entry point. |

## 5. Direct reproductions

The main fixture was one omnichannel business with two stores, two locations by the end of the run, and a separate business for isolation and plan tests. A1 sold a ৳100 variant. A2 had no published products or delivery zones. IDs below are fixture identifiers only.

### R1 · Store attribution and conversion

| Checkpoint | Actual business facts | A1 report | Empty A2 report |
|---|---|---|---|
| Existing COD fixture | One unpaid order, ৳260 | 1 / ৳260 | 1 / ৳260 |
| New COD plus retry | Two unpaid orders, ৳420 | 2 / ৳420 | 2 / ৳420 |
| Last-unit test and one visit per store | Four unpaid orders, ৳1,240 | 4 / ৳1,240 / 400% | 4 / ৳1,240 / 400% |
| Added pending gateway order and expired its hold | Four unpaid COD orders plus one pending ৳110 payment | A1 not resampled | 5 / ৳1,350 / 500% |

Visits were deliberately posted after orders to expose the mismatch between tracked traffic and all orders in the reporting window. These percentages are synthetic. [Analytics query](../ezPosBackend/src/modules/storefronts/analytics.controller.ts#L103) scopes events to a store but counts pending and completed custom_storefront sales at business level. Top-product aggregation uses the same broad scope. This is a within-business attribution defect. The separate cross-business isolation tests passed.

### R2 · Payment settings, quote review and retries

Saved COD off and SSLCommerz off through the owner API. Verified both rows were false. Posted one published item with a ৳60 zone charge through the customer application's checkout endpoint. A reviewed total of ৳150 returned 409 and a corrected quote of ৳160. Accepting ৳160 returned 201 despite the disabled methods. Retrying the same submission returned the duplicate marker. Quantity changed from 8 to 7 exactly once. The sale was completed and unpaid.

The [checkout page](../ezPosStorefront/src/app/%28site%29/checkout/page.tsx) supplies COD when the returned method list is empty. [Order submission](../ezPosBackend/src/modules/internal/storefront.controller.ts#L326) checks pickup and delivery conditions, but the observed method choice remained accepted. Separate never-configured defaults, deliberate disablement and provider outages. Preserve the existing quote and retry behavior.

### R3 · Last-unit concurrency

Re-enabled COD, bought six units to leave one, and submitted two simultaneous one-unit checkouts with distinct order keys. One received 201 and the other 400 for insufficient availability. Final on-hand and reserved quantities were both zero. This verifies this online-versus-online scenario only. A simultaneous connected counter sale and an offline conflict still need independent tests.

### R4 · Hosted payment expiry

Enabled the gateway in the test store. The actual checkout bridge created a mock ৳110 hosted order. Before expiry the sale and online payment were pending and the stock hold active. Advanced only the fixture reservation's expiry and ran sweepExpiredReservations. It reported one expired reservation. The hold became expired, the sale and online payment remained pending, and A2 included that amount in revenue.

The [hosted payment writer](../ezPosBackend/src/modules/commerce/orderPayments.service.ts#L129) creates online_order_payments. The [expiry classifier](../ezPosBackend/src/jobs/commerceJobs.ts#L57) checks sale_payment_intents. The passing commerce test exercises the latter path. Decide how to close an abandoned hosted payment and handle a late verified capture without inventory. Test both together before launch. No actual late capture was attempted.

### R5 · Publishing and serial items

Created A2 and published immediately. Creation returned 201 and publishing returned 200. Its detail returned published with zero products. On A1, a synthetic product with serial tracking saved as published, but checkout returned 400 with a generic message. [Commerce rejects serial tracking](../ezPosBackend/src/modules/commerce/orders.service.ts#L330). After unpublishing the product, visibility returned two records, one false and one true. Store detail correctly returned one. [ProductsPublisher](../ezPosWebsite/src/components/account/products-publisher.tsx#L188) displays map size, which would count both rows. The rendered count still needs browser confirmation.

## 6. Order transition and reconciliation matrix

The rows below describe the current system. They are the proposed baseline for operations and finance review. An order in completed sales status may still be unpaid and waiting for packing.

| Event and actor | Starting condition | Stock and fulfillment effect | Money, retry and reversal | Evidence |
|---|---|---|---|---|
| Shopper submits delivery COD | Valid cart and active zone | Reserve, then automatically confirm through FIFO. Confirmed fulfillment, completed sale. | Full amount due, no customer payment. Ledger test posts receivable, revenue and cost. Identical retry reused sale. | R2, ledger |
| Staff cancel pending order | Pending sale | Release holds and record cancellation. | No collection. Standard cancellation rejects completed sales, including auto-confirmed COD. Define a pre-dispatch reversal experience. | Commerce test and [cancel service](../ezPosBackend/src/modules/commerce/orders.service.ts#L945) |
| Pending COD hold expires | Pending, no gateway intent | Normal 30-minute hold released. Timeline records expiry. Later confirmation rechecks stock. | Sale stays open. No new payment. This differs from the automatic hosted delivery path. | Commerce test and sweep |
| Shopper starts online payment | Accepted quote | Pending sale, stock reserved. | Pending online payment linked to store. Browser redirect alone does not post money. | Platform suite and R4 |
| Provider verification or IPN | Validated payment and amount | Confirm stock consumption. | Payment, sale and confirmation are transactional. Mock verification and IPN passed. Reconcile live fees against provider statements. | Platform and ledger suites |
| Gateway hold expires | Hosted payment still pending | Reservation expired. | Pending sale and payment survived. No observed capture. Need late-capture, retry and compensation tests. | R4 |
| Shopper requests pickup | Pickup enabled, eligible default branch | Initial 24-hour hold. Staff mark ready and issue collection code. | No delivery charge. Cash collected at handoff. | [Pickup service](../ezPosBackend/src/modules/commerce/pickup.service.ts), platform tests |
| Staff collect, cancel or expire pickup | Valid code and active hold for collection | Consume once at pickup or release on cancellation/expiry. | Cash posting once on successful collection. Cancelled and expired pickups did not record payment. | Platform suite |
| Staff reroute, pack and ship | Eligible live reservation or confirmed order | Move eligible holds together. Processing, packages, ready-to-ship, dispatch and tracking use existing workflow. | Shipping is separate from collection. Duplicate booking and uncertain response recovery covered by simulated provider tests. | Expanded fulfillment suite |
| Staff deliver and collect | Shipped COD | Delivered. No second stock deduction. | Collection settles receivable, separating cash and fees. Verify uncollected delivery and failed delivery policies with operations. | Fulfillment and ledger |
| Finance posts courier payout | Matched remittance lines | No inventory action. | Match collection, fees and remaining amounts. Tests cover repeat posting, partial collections and refund follow-ups. | Expanded ledger |
| Staff return or refund | Eligible original sale and quantity | Partial/full return mirrored in fulfillment. Bundle component adjustments tested separately. | Preserve payment and refund references. Damaged stock, partial delivery and exchanges need full hosted tests. | Fulfillment, ledger and bundle suites |

Order events and internal updates exist. Automated customer email, SMS, bilingual message content, retries and suppression have not been proved for these transitions. Do not count an internal timeline entry as customer notification.

## 7. Audit register and remaining work

**Evidence classes** — Reproduced means direct local behavior. Tested means an existing test passed within its fixture. Source means inspected implementation. Open means there is insufficient evidence to certify the customer journey.

| ID | Status | Finding and next acceptance test | Owner / phase |
|---|---|---|---|
| AUD-01 | Reproduced R1 | Require per-store orders, lines, refunds and cash. Empty A2 must remain zero. Store totals plus unattributed must equal the comparable business figure. | Data / 1 |
| AUD-02 | Reproduced R5 | Block selling-mode launch with no purchasable items or valid fulfillment/payment pair. Keep a hosted subdomain sufficient. | Platform / 2 |
| AUD-03 | Reproduced R2 | Disable both methods and verify no delivery order can be created. Retain quote review and duplicate protection. | Commerce / 2 |
| AUD-04 | Reproduced R2 | Immediate COD consumption is current policy. Validate manual acceptance, hold expiry, pre-dispatch reversal and explicit automatic mode. | Operations / 3 |
| AUD-05 | Source | [Checklist](../ezPosWebsite/src/components/account/store-dashboard.tsx#L96) derives published, products and domain only. Design and delivery/payment lack completion checks. Non-draft status is too broad for current live status. Test draft, live, paused and suspended. | Account / 2, 4 |
| AUD-06 | Reproduced data, UI inferred R5 | Count published flags consistently after toggling, filtering and reload. Separate sellable from published. | Account / 2 |
| AUD-07 | Source and R1 | [Beacon](../ezPosStorefront/src/components/analytics-beacon.tsx#L16) generates a reference per mounted component. Visit and product-view senders exist. No cart-add or checkout-start sender found. Test one session across navigation and opt-out with no optional sends. | Analytics / 1 |
| AUD-08 | Tested backend, UI gap | Pickup enablement exists in API and actual pickup lifecycle passes. No account setting found for storePickupEnabled. Test enablement, branch choice, hours, readiness and expiry from merchant screens. | Account and POS / 3, 6 |
| AUD-09 | Reproduced R5 | Reject unsupported items before publication. Require branch-specific serial assignment, warranty and reversal tests before enabling. | Catalog / 2, 5 |
| P0-10 | Reproduced | Align seeded plans, plan marketing and hosted creation gates. Test permitted and denied plans separately. | Subscriptions / 0–2 |
| P0-11 | Reproduced R4 | Use a hosted checkout fixture in expiry regression. Include late success after stock is sold elsewhere. | Payments / 3 |
| P0-12 | Source | Restore writes a new snapshot and updates the published pointer. The renderer reads current theme ID, contact and SEO from the store row. Verify what actually reverts after changing each field. | Design / 5 |
| P0-13 | Source | Checkout verifies an active zone belonging to the store. Address-to-zone matching was not apparent. Verify out-of-area addresses, overlapping zones, fees and valid pickup combinations. | Commerce / 2, 6 |
| P0-14 | Reproduced | Offline delivery test stops before the full scenario. Verify physical batch selection in the real offline client, then rerun the full workflow. | POS / 3 |

### Wider roadmap coverage

| Capability | Existing assets to retain | Unverified or incomplete acceptance |
|---|---|---|
| Merchant home and roles | Store list, checklist, active business, separate order permissions | Daily KPIs, action queues, cross-application filter handoff, editor/publisher separation, business switch tests |
| Visual editor, SEO and domains | Draft/publish, preview token, version history, structured pages, domain verification, sitemap, robots and product structured data | Device preview, accessible reordering, autosave conflict handling, menu management, real DNS/TLS, media upload and restore scope |
| Product operations | Shared catalog, availability, gallery and price-list resolution | Bulk selection, scheduled visibility, online attributes, variant warnings, large-catalog completeness. The 5,000-row lookup limit is a code finding. No 20,000-item test ran. |
| Delivery and finance | Steadfast booking and returns, payout imports and reversals, gateway matching, fulfillment reassignment | Actual courier credentials and statements, line-level partial delivery, rider workflow, address matching, optional providers and multi-branch end-to-end tests |
| Customer experience | Guest checkout, cart, product variants, tracking, [shopper sign-in and history](../ezPosStorefront/src/components/shopper-account.tsx), new-total confirmation | Mobile and Bangla completion, saved addresses, reorder, self-service returns, reviews, wishlists and back-in-stock alerts. Verify recovery after cart clearing on gateway redirect. |
| Growth | Existing POS promotion rules, customer groups, loyalty, analytics endpoint and tracking toggle | Hosted coupon accounting through refund, abandoned-cart suppression, campaigns, feed delivery, consent-aware advertising integrations and reliable session attribution |
| Operational resilience | Existing scheduler, permission middleware, timelines, reservation locking and existing test suites | Simultaneous online/counter contention, network failure, provider retries after timeout, disconnected terminals, recovery rehearsal, alerts and support ownership |

## 8. Baselines and repeatable verification

### Local response times

One warm-up per route followed by five sequential HTTP requests, all HTTP 200. Medians below measure local development server response completion using a one-product fixture. They exclude client hydration and network/device experience.

| Route | Median | Observed range |
|---|---:|---:|
| Store homepage | 130 ms | 103–142 ms |
| Product list | 97 ms | 96–106 ms |
| Checkout shell | 94 ms | 74–136 ms |
| Account online-store shell | 129 ms | 118–165 ms |

The shopper homepage returned the expected fixture name and ৳100 product. The account shell returned “Loading your account…”. The first development compiles took approximately 17 seconds. Establish production-build percentiles and mobile rendering separately. Proposed regression gate is no more than 10% p95 deterioration under matched staging data and concurrency, with zero missing catalog items or unexplained money/stock differences. This target has not been performance-tested.

### Reproduction recipe

1. Provision an isolated local cluster and fresh ezpos_test database. Apply repository migrations and normal plan seeding. Use the repository test guards, INTEGRATION_TESTS enabled, mock payment and console email. Never aim the platform suite at a shared database.
2. Run the hosted and direct storefront suites, ledger and fulfillment sequentially. Record plan-related failures before supplying explicit multi-location and advanced reporting fixture entitlements. Rerun ledger and fulfillment, then commerce and bundle suites. Test filenames and case results are in the evidence file.
3. Reuse the platform shopper fixture with an entitled omnichannel owner, one visible ৳100 product, a second hidden ৳50 product, ৳60 delivery and a prior ৳260 COD order. Republish after the suite leaves it in draft. Add one empty store to the same owner and a second location. Retain a separate business for permission checks. Resolve generated IDs afresh.
4. Exercise R1–R5 in sequence using business-scoped owner API calls and the renderer checkout endpoint. Use a separate submission key for each genuine order. Repeat one identical submission. Enable analytics for both stores before posting one visit each. Use only the mock provider for expiry and synthetic serial fixtures. Compare ledger, order, hold and physical counts after each transition.
5. Run website and storefront Vitest, then POS tests matching online-orders and Steadfast. For release qualification add the missing browser actions and live-provider sandbox evidence. Store only sanitized results.

### Outstanding journey evidence

| Actor | Completed evidence | Still required for Phase 0 sign-off |
|---|---|---|
| Owner | Authenticated store creation, plan gates, publish, methods, visibility, analytics via API | Desktop/mobile English and Bangla walkthrough, screenshots, click counts, store switching, readiness and publishing |
| Shopper | Rendered catalog, checkout HTTP, quote correction, mock payment, pickup, tracking and account tests | Actual cart gestures, refresh, browser back, failed payment recovery, translations and small-screen validation |
| Cashier and packer | Component and integration tests, location movement, COD, packing and simulated dispatch | Restricted staff sessions, simultaneous counter/online sale and offline physical batch workflow |
| Finance | General ledger, mock payments, statement import and refund tests | Finance review of timing, exceptions, real sandbox statements, rounding and reversal agreement |
| Operations | Sweep reproduction, local timing baseline, service map | Provider outage drill, failed delivery, manual acceptance policy, traffic targets and operational approval |

## 9. Phase 1 handoff and stop condition

**Preserve three existing attribution clues.** [Pickup sales](../ezPosBackend/src/db/schema/sales.ts#L146) reference a storefront. [Online payment records](../ezPosBackend/src/db/schema/onlineOrderPayments.ts#L34) also reference a storefront. [Shopper accounts](../ezPosBackend/src/db/schema/shoppers.ts#L30) are store-specific. Reconcile all available links against business ownership. Quarantine conflicts. Historical guest COD without a reliable link belongs in an unattributed group. Do not infer store identity from the current number of stores, a phone number, a branch or channel alone.

The [direct Storefront API](../ezPosBackend/src/modules/storefront/storefront.v1.controller.ts#L168) also writes custom_storefront. Across the mixed synthetic suites, 61 sales carried that channel and 53 lacked all three direct reference fields. This is a fixture-coverage warning, not an estimate of customer data loss. The working installation had zero such sales. Preserve business-wide totals for direct API and historical orders.

**Proposed acceptance contract** — A1 and A2 order and product drill-downs reconcile separately. Under one business their totals plus unattributed reconcile without join duplication. Report placed value, confirmed sales, discounts, shipping, refunds, net merchandise sales, collected funds and courier receivables independently. Apply the business timezone and document the date basis. Count distinct converted tracked sessions only against eligible tracked sessions. Show unavailable when tracking is off. Verify double callbacks, multiple orders per session, midnight boundaries and partial refunds.

**Status** — Technical baseline delivered. Full Phase 0 sign-off remains open for the journey evidence above, subscription policy, settlement/expiry decisions and the failing offline scenario. These are distinct from the confirmed attribution defect. No Phase 1 implementation or migration has begun.
