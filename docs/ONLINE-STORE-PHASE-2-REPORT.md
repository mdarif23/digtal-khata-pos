# ezPos Online Store · Phase 2 implementation and verification

13 December 2026 · Local workspace · Phase 3 has not started

[Implementation plan](ONLINE-STORE-IMPLEMENTATION-PLAN.md#phase-2--make-every-advertised-purchase-path-usable) · [Phase 0 findings](ONLINE-STORE-PHASE-0-REPORT.md) · [Phase 1 baseline](ONLINE-STORE-PHASE-1-REPORT.md) · [Selected test output](ONLINE-STORE-PHASE-2-TESTS.txt)

**Decision** — Phase 2 can proceed to review. The automated checks support moving to the next engineering phase. Keep unrestricted commercial release on hold pending the operational checks in section 6.

## 1. Merchant experience

Open [Online Store](http://localhost:3001/account/online-store) and select an entitled store. The dashboard shows saved design validity, hosted URL, branch, inventory, payment, fulfillment and whether at least one item can actually be bought. Each evaluation includes a timestamp, corrective links, blockers and warnings. Recheck refreshes the saved state. The design editor displays the same checks. The backend recomputes them on publish and when restoring a historical version.

| Merchant situation | Behavior |
|---|---|
| New store | Cash and online payments start disabled. Choose payment methods in Settings. |
| Existing store without any payment rows | Historical delivery COD remains available, with a settings warning. The first saved policy replaces this default. |
| Both methods explicitly off | No new delivery or pickup purchase. A published site remains online. The shopper cannot force a disabled method by posting it. |
| Pickup | Enable pickup, cash on delivery and the separate cash-at-pickup permission. The default branch must be an active store. Earlier pickup stores need this explicit permission before pickup can resume. |
| Product problem | Unsupported serial items cannot be newly published. Existing unavailable items cannot be ordered. Stockouts can stay visible and are counted separately. |
| Delivery | Enter exact supported city or area names, a fee and optionally a free-delivery threshold. A valid branch, matching active zone and payment method must coexist. |
| Test checkout | Expand the dashboard simulation for a purchasable sample. Choose quantity, method and an eligible zone or pickup. Inspect merchandise, shipping and total before launch. |

A custom domain stays optional. The optional catalog-only launch mode was omitted. Existing sites retain their publication status if a purchase option stops working. Restore validates the selected design against **current** inventory and checkout options. It does not roll back inventory, payments, zones or product visibility.

## 2. Architecture and implementation

| Area | Code and effect |
|---|---|
| Shared product evaluation | [Sellability](../ezPosBackend/src/modules/storefronts/sellability.ts) joins active products and variants to the store's published assortment. Publication evaluates the candidate before its visibility row exists. Unsupported tracking and invalid prices block the candidate. Stock and checkout issues remain visible so merchants can set up the store in stages. |
| Inventory and pricing | Reuses price lists, [online availability](../ezPosBackend/src/modules/commerce/reservations.service.ts), [batch eligibility](../ezPosBackend/src/modules/inventory/batchAvailability.ts), existing holds and assembly definitions. Component demand is combined across the cart. Assembled products require delivery. The existing reservation and FIFO workflows still control order creation and confirmation. |
| Publishing | [Readiness](../ezPosBackend/src/modules/storefronts/readiness.ts) checks the hosted domain record, certificate status, schema, theme, operating mode, active branch, products and compatible paths. [Lifecycle](../ezPosBackend/src/modules/storefronts/storefronts.service.ts) retains the original snapshots and version numbering. |
| Catalog | [Catalog service](../ezPosBackend/src/modules/storefront/storefront.catalog.service.ts) replaces the 5,000-ID visibility cutoff with a scoped database subquery. The [product cards](../ezPosStorefront/src/components/product-card.tsx), detail page and product metadata prefer a purchasable variant. Hosted configuration and catalog requests now request fresh data. |
| Cart and checkout | [Cart review](../ezPosStorefront/src/components/use-cart-review.ts) uses the existing host-resolved bridge. [Checkout](../ezPosStorefront/src/components/checkout-form.tsx) sends the displayed prices and total. [Order creation](../ezPosBackend/src/modules/commerce/orders.service.ts) repeats checks inside the transaction, resolves price lists, applies threshold and fee, and returns a new quote for missing or changed acceptance. A 409 retains the cart and address in the current page and requires confirmation. |
| Payment availability | [Gateway initiation](../ezPosBackend/src/modules/commerce/orderPayments.service.ts) uses the existing provider. A failed first initiation marks the payment failed, cancels that pending order through the existing service and releases its reservation. Retry failure on a pre-existing payment preserves the earlier session. A 60-second pause applies per store on that server process. |
| Simulation | [Merchant endpoint](../ezPosBackend/src/modules/storefronts/storefront.controller.ts) uses the existing store management permissions and business ownership check. It supplies a synthetic identity, bypasses replay lookup and stops at the order service's pricing boundary before invoice creation. No gateway or courier method runs. Public review and merchant simulation use separate routes. |
| Merchant screens | [Readiness panel](../ezPosWebsite/src/components/account/store-readiness.tsx), [dashboard](../ezPosWebsite/src/components/account/store-dashboard.tsx), [editor](../ezPosWebsite/src/components/account/customize-editor.tsx), [settings](../ezPosWebsite/src/components/account/store-settings.tsx) and [product publisher](../ezPosWebsite/src/components/account/products-publisher.tsx) reuse the portal API and locale controls. |

**Counts** — Published counts saved visibility rows marked true. Purchasable counts products with at least one eligible variant and payment/fulfillment path. Sold out counts supported products whose eligible variants lack stock. Other causes remain separate. Consequently purchasable plus sold out may be less than published. An inactive product can remain flagged in management while it is absent from the public catalog.

The 10-minus-4 test found a second defect after the portal map count was corrected. The store list's SQL subquery matched the wrong ID and returned zero. Qualifying the outer storefront ID corrected it.

## 3. Verification results

| Run | Passed | Failed |
|---|---:|---:|
| Backend integration, eight suites | 71 | 0 |
| Merchant website, seven test files | 43 | 0 |
| Customer storefront, six test files | 16 | 0 |
| **Distinct selected tests** | **130** | **0** |

The eight suites cover bundles, commerce, import/export, online fulfillment, ledger posting, profitability, direct storefront API and hosted storefront platform. After the wider run, additional assertions and policy changes were verified by rerunning all 23 hosted platform tests. That run had zero skips and is counted once. Final TypeScript checks passed for all three changed applications. Git whitespace validation passed. Git reported line-ending conversions and Vite warned about a future configuration loader change.

Tests used synthetic data on an isolated local PostgreSQL cluster with the Phase 1 schema, explicit hosting fixtures, expanded trial test entitlements, mock payments and console mail. The isolated cluster was stopped. No production deployment, merchant data migration, external payment or dispatch was performed. No POS frontend changes or POS frontend suite rerun were required for this phase.

## 4. Acceptance evidence

| Case | Observed result |
|---|---|
| Empty store, missing zone or missing payment | Publication rejected. Hosted subdomain alone sufficed once the store was configured. An unverified hosted record blocked readiness. |
| Ten published, four withdrawn | 6 in store list, detail, published visibility rows and active public catalog. Portal counts only true flags. |
| Serial, zero price, hidden or inactive item | New serial publication rejected. Hidden item checkout, invalid-price simulation and inactive-variant simulation rejected. Sold-out item remained distinguishable in cart review. |
| Delivery and pickup compatibility | An assembly-only assortment could not launch on pickup alone. An inactive branch blocked launch. An eligible pickup-only store passed and quoted ৳200 for two units. Two assemblies using all four components passed. Adding one separate component failed. |
| Explicit payment disablement | Checkout returned 400, public methods were empty and catalog availability was zero. Restore failed while the current site stayed published. Legacy COD checkout and idempotent replay still passed. |
| Address and free delivery | Blank zone entries and a mismatched area failed. Case and whitespace normalization passed. One ৳100 item plus ৳50 delivery cost ৳150. Two items reached the ৳200 free-delivery threshold. |
| Quote acceptance | Changing delivery from ৳50 to ৳80 returned 409 with ৳180. A matching total with an incorrect item price also returned 409. Explicit acceptance created one sale and reduced stock from 10 to 9. |
| Test isolation | Cross-business simulation returned 404. COD and online simulations plus rejected attempts left stock, reserved quantity, sale, hold, journal, payment and analytics counts unchanged. |
| Provider downtime | Missing credentials hid online payment and left COD usable. With only the unavailable gateway configured, publishing failed. A simulated session exception produced a cancelled sale, failed payment, zero stock held and unchanged physical quantity. |
| Last unit | Two competing submissions produced exactly one order and zero final units. |
| Rendered UI | Server-rendered component tests checked readiness counts, corrective links, simulation labels, live-site warnings, disabled cash fallback, pickup-only messaging and the outage alternative. |

[Integration test cases](../ezPosBackend/src/test/storefrontPlatform.integration.test.ts) · [Merchant rendering](../ezPosWebsite/src/components/account/store-readiness.test.tsx) · [Checkout rendering](../ezPosStorefront/tests/checkout-options.test.tsx) · [Bridge and variant tests](../ezPosStorefront/tests/purchase-options.test.ts)

## 5. Rollout considerations

- No new schema migration. Keep Phase 1 migration 0215. Payment settings reuse the existing method rows and COD configuration. Deploy backend and renderer together because hosted orders now require reviewed line prices and total. Refresh old open checkout pages.
- Review pickup merchants and zone names before rollout. A label such as “Outside Dhaka” has no geographic meaning to an exact-match resolver. City or area matching is a first-stage eligibility rule. Full structured address lookup, zone precedence and selectable branches remain later work.
- Validate that the intended merchant subscription includes hostedStorefront. Standard seed plans failed this prerequisite during Phase 0. Pricing and entitlement policy were left unchanged. No universal access was granted.
- The backend checks configuration, environment and recent initiation failures. Mock payments are limited to tests for hosted checkout. Production sandbox credentials are excluded. Successful live authentication, DNS, TLS and real gateway or courier operation still require separate verification. The temporary failure state is per process and resets on restart.
- Simulation checks a sample purchase without persisting a test order. Its authenticated API can quote multiple lines. It cannot prove gateway settlement, inventory consumption or fulfillment. A purchase submitted through ordinary live checkout remains a commercial order.

## 6. Remaining release work

The tests did not cover a signed-in desktop/mobile browser walkthrough, a production build, large-catalog load under concurrent traffic, cross-worker outage coordination or simultaneous counter versus online stock changes. Readiness is a point-in-time check, not a stock reservation. Existing assembly component consumption timing remains in effect. A custom launch policy for catalog-only merchants was not introduced.

Phase 3 remains untouched. Its first priorities include the Phase 0 expired-payment hold discrepancy, payment callbacks and late captures, optional manual COD acceptance and the complete pickup lifecycle. The new failure handling applies to starting a payment session only. It does not resolve expiry of an already-issued session.
