# ezPos Online Store implementation plan

**Planning draft · 13 December 2026 · No implementation included**

**Goal** — A Bangladesh merchant can launch a hosted store without developer help, sell the same stock online and at the counter, fulfill orders from the POS, and reconcile each store's sales to collections and returns.

**Release recommendation** — Prove the order and money flows before expanding design or marketing. Pilot one storefront with a limited catalog and a single fulfillment branch. Then prove multiple stores and branches under the same business before general availability. Keep existing merchants operating throughout.

## 1. Scope and sequencing

The starting evidence is the source review of the account site, hosted storefront, commerce backend and POS. The signed-out local browser redirected to sign-in. Authenticated UX, provider behavior, production data, load capacity and existing test results still need verification. Treat missing features as candidates for discovery before building. Shopify POS and Square provide workflow benchmarks. Exact feature parity is outside the release definition.

| Phase | Deliverable | Depends on | Primary owners | Release point |
|---|---|---|---|---|
| 0 | Baseline, fixtures, state transitions and controls | — | Product, engineering, QA | Scope agreed |
| 1 | Store identity and reliable reporting | 0 | Backend, analytics, finance | Internal comparison |
| 2 | Sellable catalog, checkout and launch checks | 0, store identity from 1 | Commerce, storefront, account | Internal test store |
| 3 | Stock, payments, COD, pickup and reversals | 1–2 | Commerce, POS, finance, QA | Controlled pilot |
| 4 | Merchant onboarding and daily operations | 1–3 | Account, POS, design | Merchant self-service |
| 5 | Catalog at scale and visual publishing | 2, 4 | Account, storefront, catalog | Expanded pilot |
| 6 | Bangladesh delivery, service and settlement | 3–4 | Operations, finance, integrations | Core release candidate |
| 7 | Customer experience and growth | 1–3, 5–6 | Storefront, CRM, analytics | Optional staged releases |
| 8 | Qualification and rollout | 0–6 for core, 7 for growth | QA, operations, support | General availability |

Design and research for 4–7 can start during Phase 0. Build independent features behind separate release controls. Repeat Phase 8 checks for each optional capability. Size work after Phase 0 measures reuse, provider availability and team capacity. No delivery date is assumed.

## 2. Architecture boundaries

| Existing owner | Extend here | Keep authoritative |
|---|---|---|
| ezPosWebsite account Online Store | Launch wizard, store switcher, dashboard, design, catalog, settings, filtered operational links | Selected business and storefront context |
| ezPosStorefront | Tenant rendering, mobile shopping, checkout, shopper account, tracking, analytics | Customer presentation and cart intent |
| Backend storefronts and internal storefront controller | Store configuration, domains, preview, publication, checkout eligibility, attribution | Published state and storefront-specific rules |
| Backend storefront catalog, products, pricing, promotions, productImages | Availability, channel price, collections, merchandising, media | POS product, variant, price and stock identities |
| Backend commerce, inventory, sales and payments | Reservations, orders, payment verification, fulfillment, pickup and returns | Existing sales, lines, payments, refunds and stock movements |
| POS online-orders and finance | Staff queues, packages, courier bookings, collection, settlement and exceptions | Operational actions and accounting entries |
| Existing roles, subscriptions, auditLog, jobs, notifications and comms | Permissions, entitlements, history, retries and lifecycle messages | Platform policies and delivery records |

**Rules for all phases**

- Use one sale ID throughout. A storefront identifies the source, a location identifies fulfillment, and the channel identifies the sales path. Keep these independent. Preserve direct Storefront API, WooCommerce, offline and counter behavior.
- Reuse existing services through shared endpoints or context-preserving links. A dashboard action should open the correct business, storefront, location and filter. Never duplicate order transitions in the account site.
- Count stock, payment and refund effects once per business event, including retries. Keep order acceptance, fulfillment, payment and courier settlement as distinct dimensions. Display a combined timeline without collapsing their meanings.
- Enforce business membership, location access, permissions and plan limits for every new action. Record actor, time and before/after state for publishing, payment settings, stock adjustments, refunds and settlements. Keep identifiable customer data out of analytics.
- Prefer additive schema changes, compatible readers, controlled write activation, comparison reports and reversible feature switches. Keep historical references when stores close. Rollback must preserve accepted orders and financial history.

## 3. Phase-by-phase backlog

### Phase 0 — Establish the baseline

**Deliverables**

1. Walk the authenticated merchant, shopper, cashier, packer and finance journeys on desktop and mobile in English and Bangla. Capture screenshots, clicks, failures and missing permissions. Compare the current application with the earlier online-order plans before estimating new work.
2. Prepare non-production fixtures with business A owning stores A1 and A2, two branches, and an unrelated business B. Include guest and signed-in shoppers, shared variants, last-unit stock, serial items, bundles, expired holds, a refund and a failed delivery.
3. Inventory existing API routes, jobs, notifications, roles, plan gates and test coverage. Classify each backlog item as already working, hidden, incorrect, incomplete or missing. Specifically verify Steadfast payouts, SSLCommerz matching, shopper accounts, pickup expiry, promotions and loyalty.
4. Produce a transition table for COD, prepaid and pickup. Each row specifies actor, allowed previous state, stock delta, payment delta, ledger effect, retry behavior, customer notification and reversal. Map to actual existing states before adding any enum values.
5. Record current storefront response times, catalog size, checkout errors, reservation age, unmatched payments and analytics differences. Establish representative data volumes and performance targets. Assign a staging provider or simulator to each external workflow and label simulated outcomes.

**Exit** — Each audit item has a linked reproduction or evidence of existing coverage, owner, acceptance test and release group. Finance and operations agree on the expected movements for each order path. No live customer sends or production payments in test runs.

### Phase 1 — Store attribution and trustworthy numbers

**Addresses AUD-01 and AUD-07.**

1. Add a general originating storefront reference on the existing sale for hosted checkout. Carry it through guest, shopper, pickup, COD, online payment, retries and order detail. Keep the existing pickup reference for pickup-specific behavior. Validate the storefront belongs to the sale's business.
2. Add a business/store/date query path and indexes based on measured query plans. Include store filters in POS orders, exports, finance drill-downs and analytics. Keep business-wide reports available.
3. Backfill only from reliable order-level evidence, such as recorded pickup storefront IDs. Validate each mapping. Put ambiguous legacy or external orders in an explicit **Unattributed** group. Never assign them to every store or silently allocate by current store count.
4. Define report dates in the business timezone. Show placed order value, pending payments, confirmed sales, shipping, discounts, refunds, net merchandise sales, collected payments and unsettled COD separately. Use existing finance calculations and documented date bases. Prevent join duplication for multi-line orders and multiple payments.
5. Extend the existing analytics beacon and server events. Record a consistent anonymous session across navigation, product view, successful cart addition, checkout start and accepted order. Exclude preview and test traffic. Deduplicate retries. Respect tracking settings. Keep transactional reporting available when tracking is off.
6. Define conversion as tracked sessions with at least one accepted order divided by eligible tracked sessions in the same store and measurement window. Show unavailable when tracking is off or the denominator is zero. Display coverage and definitions. Keep delivered and paid conversion separate.

**Exit tests** — A1 has 20 converting sessions out of 1,000 and A2 has 5 out of 100. Reports show 2% and 5%. Two orders in one session count once for session conversion. Each report reconciles to its own sales lines. Store totals plus unattributed equal the comparable business total. Refunds, pending orders, midnight boundaries and repeated callbacks produce expected totals.

### Phase 2 — Make every advertised purchase path usable

**Addresses AUD-02, AUD-03, AUD-05, AUD-06 and the initial AUD-09 restriction.**

1. Create one sellability check used by product publishing, catalog rendering, cart review and checkout. Verify active product and variant, storefront visibility, supported tracking type, valid price, fulfillment eligibility and available stock. Recheck when placing the order. Keep intentionally visible sold-out items distinguishable from purchasable ones.
2. Replace visibility-map counts with consistent measures for published products, purchasable products and sold-out products. Return reasons and direct links for products needing attention. Exclude unsupported serial and pickup-incompatible products from affected purchase paths.
3. Resolve payment methods from saved merchant configuration and verified provider availability. Distinguish an unconfigured legacy store from deliberately disabled methods. Remove implicit COD fallback for explicit disablement. Treat cash at pickup as an explicit policy. Validate the choice again at checkout. Explain downtime and provide a valid alternative when available.
4. Resolve active delivery zones against structured address eligibility and selected branch. Recalculate charges, free-delivery thresholds, product prices and totals on the server. Require renewed acceptance when a quote changes. Preserve the customer's cart and address.
5. Implement a shared readiness result with blockers, warnings, passed checks, last evaluation and fix links. Require a valid hosted URL, renderable theme, purchasable assortment and at least one compatible fulfillment and payment combination for selling mode. A valid payment and a valid zone in isolation are insufficient.
6. Use this result in the dashboard, editor, publish endpoint and restore flow. Derive design and settings completion from saved data. Keep custom domain optional. Offer an explicitly labeled catalog-only mode if desired. Warn live stores about later outages and pause only affected purchase paths. Do not automatically unpublish an existing store.
7. Provide an isolated test checkout with a visible test marker, no real collection, no courier dispatch and exclusion from commercial metrics. Test orders must not affect real inventory or ledgers.

**Exit tests** — No products, disabled payments, incompatible pickup, unsupported serial items, invalid zone and unavailable provider each produce an actionable outcome. Publish 10 products and unpublish 4. All surfaces show 6 published. A complete hosted-subdomain store can launch without a custom domain.

### Phase 3 — Prove inventory, cash and fulfillment integrity

**Addresses AUD-04 and core AUD-08.**

1. Preserve current automatic COD acceptance for existing merchants. Add optional manual confirmation with a visible deadline, assigned staff, reminders, cancellation reason and expiry. Add merchant-defined conditional confirmation after manual mode passes. Prevent dispatch before acceptance.
2. For manual COD, reserve on submission, release on rejection or expiry and consume once at acceptance through current FIFO confirmation. For automatic COD, retain immediate confirmation and unpaid status. Route post-confirmation cancellations through the appropriate existing reversal flow. Returned goods require disposition before restocking.
3. Exercise SSLCommerz success, failure, abandonment, duplicate callback, delayed payment after reservation expiry and refund. Surface unresolved captures in a finance exception queue. Require a recorded resolution when stock can no longer be fulfilled. Preserve the existing payment and settlement matching services.
4. Expose pickup enablement, existing eligible branch, instructions, hours, preparation time, cash policy and reservation deadline. Reuse ready, pickup code, collection and expiry operations. Start with the existing default-location behavior. Add selectable branches only after location-specific stock and staff permissions pass.
5. Show available, held and physical inventory per variant and branch. Confirm how existing counters account for holds before deriving availability. Exercise counter, online, pickup and offline reconciliation paths, including bundles and simultaneous purchase attempts.
6. Add actionable queues for stale reservations, paid-but-unconfirmed orders, expired pickups, failed reversals and inconsistent totals. Give staff a safe retry or escalation path with an auditable outcome.

**Exit tests** — One available unit and simultaneous connected POS and online attempts result in one sale. Offline conflicts follow a documented resolution policy. Repeated confirmations, callbacks, refunds and expiry jobs produce one intended effect. Failed delivery, partial return, damage, cancellation and pickup expiry reconcile stock, cash and history.

**Pilot gate** — Use a supervised store with verified methods and a daily reconciliation owner. Keep unsupported products and provider flows disabled. Stop expansion on unexplained money differences or duplicate stock movements.

### Phase 4 — Turn the account page into a daily workspace

1. **Store list** — Keep the current route and store IDs. Show business, thumbnail, store name, public URL, live state, unpublished changes, purchasable count, attention count and last publish time. Provide Manage, Preview, Copy link and View live actions according to state. Show plan usage before creation.
2. **New merchant** — Guide the owner through identity and theme, product selection, delivery or pickup, payments, preview, test order and launch. Save progress between visits. Display mandatory and optional progress separately, with plain-language failures and direct fixes.
3. **Live merchant** — Replace the dominant setup checklist with today's net sales, collections, open orders, visitors and conversion. Add period comparisons, store health, pending confirmation, dispatch, pickup, low stock, failed payments, returns and COD outstanding. Show last refresh, error, empty and tracking-disabled states.
4. **Navigation** — Group Overview, Orders, Products, Customers, Store Design, Delivery, Analytics, Marketing and Settings. Keep existing links working. Route staff to scoped POS queues where those actions already exist. Maintain filters on return. Expose only enabled features.
5. **Roles and localization** — Map owner, catalog editor, fulfillment staff, cashier and finance actions to existing permissions. Allow design editing without publishing privileges. Localize operational labels, dates, BDT formatting and error messages. Make active business and store unmistakable on mobile.

**Exit tests** — A new owner launches from the hosted subdomain without developer assistance. A returning owner reaches the correct pending queue in two interactions or fewer. Switching business clears stale store data. A packing user can process permitted shipments without gaining financial or publishing controls.

### Phase 5 — Scale merchandising and build a safe visual editor

**5A · Catalog operations**

- Extend ProductsPublisher with server-side search, pagination, filters by category, availability, completeness and publish status. Replace the fixed visibility ceiling. Add all-matching selection, a change summary, per-item results, retry of failures, and import/export for website attributes.
- Reuse POS variants, price lists, promotions and product media. Show POS price, online price source, stock by branch, reserved quantity, image quality, missing variants and eligibility warnings. Add store-specific descriptions, collections, sort order, featured items, sold-out policy, related products and scheduled visibility.
- Complete serial selling as a separate opt-in capability. Reserve eligible quantity, assign an available serial at packing or pickup, validate branch and uniqueness, and persist the serial for warranty, cancellation and return. Reconcile this with the existing FIFO consumption timing before enabling. Keep Phase 2 exclusions until all tests pass.

**5B · Design and publication**

- Extend CustomizeEditor and the existing theme schema. Use shared storefront section renderers with preview tokens. Add desktop, tablet and mobile previews, sortable sections, visibility, accessible move controls, undo/redo, autosave feedback, unsaved-change protection and concurrent-edit warnings.
- Provide reusable sections for announcement, navigation, hero, collections, product grids, testimonials and footer. Add typography with Bangla support, colors, logo, favicon, image cropping, alt text, policies, menus and page editing.
- Document which changes are immediate. Keep stock and prices live. Version design, pages and navigation together where feasible. Show pending differences and exact restore scope. Preserve prior versions on rollback. Prevent preview orders, indexing and analytics pollution.
- Improve custom domain setup with record instructions, verification status, certificate readiness, primary URL, redirects and failure recovery. Add canonical URLs, sitemap, social previews and per-product metadata. Preserve the working hosted URL during setup.

**Exit tests** — A 20,000-product fixture has no missing or duplicated rows across filters and bulk changes. A failed bulk item is retryable without duplicating successful work. Two editors cannot silently overwrite one another. Draft changes stay private, a restore preserves current stock and orders, and a mobile shopper can navigate both languages. Serial assignment and returns pass before activation.

### Phase 6 — Local fulfillment, notifications and reconciliation

1. **Address and delivery** — Expand Phase 2 eligibility into searchable division, district, upazila/thana, area, detailed address and optional landmark. Normalize Bangladesh phone numbers. Support inside/outside Dhaka, remote surcharges, free thresholds, estimated dates and branch-specific rates. Define overlapping-zone precedence and unavailable-address recovery.
2. **Pickup and routing** — Add selectable branches with branch hours, capacity, stock and cutoff checks. Route to one eligible location per order initially. Require explicit reassignment with stock checks and a timeline entry. Add rider assignment, proof of collection and no-show handling.
3. **Courier operations** — Reuse Steadfast booking, labels, tracking, webhook processing and returns. Add bulk booking with per-parcel outcomes and safe retries. Support manual couriers first. Evaluate Pathao, REDX and Paperfly individually against merchant demand, contracts, test access and supported operations. Add each through a provider adapter with independent release controls.
4. **Exceptions** — Model failed attempts, reattempt, partial delivery, courier return, damaged return, exchanges and refund follow-up. Track quantities per line, fees, physical receipt, disposition and who approved the adjustment. Enable partial delivery only after line-level reconciliation works.
5. **Money** — Surface existing Steadfast payouts, manual COD, refund follow-ups, payout reversals and SSLCommerz matching. Show customer payment, courier receivable, charges, returns, payout received and remaining balance per parcel and statement. Add unmatched, duplicate and disputed queues with evidence and export. Avoid recording courier payout as a second sale.
6. **Notifications** — Reuse order timeline, jobs and comms. Trigger localized confirmation, payment outcome, ready for pickup, shipped, delivered, failed delivery, cancellation and refund updates. Make channels configurable. Record send status and retries. Keep marketing preference separate from service updates.
7. **Payment expansion** — Verify which bKash, Nagad and card options the existing gateway actually provides. Add direct integrations only for confirmed gaps. Offer delivery-charge advances or partial payments only after split collection, remaining COD, cancellation and refund tests pass.

**Exit tests** — Trace an order through delivery, courier statement, fee, payout and refund. For a simple ৳50,000 courier collection less ৳3,000 charges and ৳40,000 paid out, show ৳7,000 outstanding. Reimporting the statement leaves totals unchanged. Repeated courier events send one notification per intended transition. Every enabled provider passes a controlled end-to-end test.

### Phase 7 — Shopper experience, marketing and retention

**7A · Core shopper experience. Move essential mobile and localization fixes into Phases 2–4 before the pilot.**

- Complete mobile browse, search, filtering, galleries, variants, cart persistence, guest checkout, price-change recovery, payment return and tracking. Include delivery charges, arrival estimate, store policies and support links before the final action. Test slow connections, back navigation, keyboard access and Bangla text wrapping.
- Extend shopper accounts with saved addresses, verified order history, reorder, return requests and status updates. Keep guest checkout available. Link POS customer records only through a verified association. Enable optional WhatsApp or Messenger support.
- Add wishlist, recently viewed, moderated reviews, recommendations, back-in-stock alerts and opt-in social order entry through the existing order service. Preserve both order source and campaign attribution.

**7B · Growth tools, released independently**

- Extend promotions for percentage discounts, coupons, free shipping, campaign dates, eligibility, redemption limits, stacking rules and allocation on refunds. Reuse loyalty and customer groups for segments, rewards and repeat-purchase campaigns.
- Add opted-in abandoned checkout reminders with a defined inactivity window, frequency limits and immediate suppression on purchase or opt-out. Add referral campaigns after reliable purchase attribution.
- Add campaign parameters, Google Analytics, Meta Pixel, Conversions API and product feeds where enabled. Deduplicate browser and server events, exclude test traffic and prevent customer details entering ordinary analytics logs. Give merchants a test view before activation.
- Report product performance, funnel, campaign contribution, returning customers, cancellations, returns and collected revenue by store. Label modeled metrics and distinguish unattributed traffic.

**Exit tests** — A guest can complete checkout on mobile in both languages. Discounts match checkout, order, refund and finance totals. A completed or opted-out checkout triggers no recovery reminder. Tracking disabled produces no optional analytics sends. A single verified purchase produces one conversion per destination.

### Phase 8 — Qualification, release and operations

Run these checks at each gate. Do not wait until the end to begin regression testing.

| Suite | Minimum evidence |
|---|---|
| Baseline regression | Existing storefront, storefrontPlatform, POS online-order, pricing, refund, pickup and finance suites run with before/after results |
| Merchant journeys | Recorded creation, customization, publication, pause, restore, domain verification, plan limit and two-store switching |
| Commerce integrity | Expected versus actual stock, sales lines, payments, refunds, courier and ledger balances for every supported path |
| Reliability | Duplicate submissions, lost responses, delayed provider events, interrupted jobs, stale carts, unavailable services and recovery |
| Scale and accessibility | 20,000-product catalog, realistic peak concurrency, low-bandwidth mobile checkout, keyboard, contrast, zoom, English and Bangla |
| Operations | Dashboards, alerts, escalation owner, provider outage playbook, support guide, migration rehearsal and rollback evidence |

**Proposed release gates**

- All critical money, stock, store isolation and checkout cases pass. Zero unexplained reconciliation differences, double collections, duplicate stock consumption or cross-store reporting errors in controlled tests.
- Core self-service release requires verified mobile checkout, both languages, store launch and restoration, scoped orders, at least one working fulfillment/payment combination per launched store and support coverage. Unverified optional providers remain off.
- Pilot with a single shop, then a business operating two storefronts and two locations, then a small cohort across fashion, grocery and other eligible categories. Add electronics once serial workflows qualify. Observe at least one complete settlement and return cycle before expanding each relevant flow.
- Monitor checkout completion by method, quote failures, overdue holds, payment mismatches, dispatch backlog, failed notifications, analytics coverage and unresolved payouts. Compare performance against Phase 0 targets. Assign each alert to a named operational role.
- Stop rollout on an unexplained financial or stock mismatch, duplicate charge, wrong-store data or inability to fulfill accepted orders. Disable the affected new capability, preserve historical data, continue processing existing orders and provider notifications, reconcile exceptions and rerun the failed suite before resuming.

## 4. First planning handoff

| Work item | Owner | Output required before dependent work |
|---|---|---|
| P0.1 | Product and QA | Authenticated journey map and audit-to-test register |
| P0.2 | Backend and finance | Order transition and money movement matrix |
| P0.3 | QA and operations | Repeatable two-business fixtures, provider test inventory and baseline metrics |
| P1.1 | Data and backend | Store attribution design, migration rehearsal and unknown-history report |
| P2.1 | Commerce and design | Readiness decision table, merchant error copy and recovery links |
| P3.1 | POS and finance | COD, pickup, reversal and settlement acceptance scenarios |
| P4.1 | Design and merchant support | Desktop/mobile prototypes for first launch and daily operations, reviewed with representative merchants |

**Definition of done for each item** — Link the requirement to the existing owner module, document any data migration and rollback, demonstrate the authorized merchant and shopper flows, attach automated and manual evidence, verify relevant reports and translations, and update the support guide. Record unsupported cases explicitly.

## 5. Repository starting points

- Account UI in [online-store-center](../ezPosWebsite/src/components/account/online-store-center.tsx), [store-dashboard](../ezPosWebsite/src/components/account/store-dashboard.tsx), [products-publisher](../ezPosWebsite/src/components/account/products-publisher.tsx), [customize-editor](../ezPosWebsite/src/components/account/customize-editor.tsx) and [store-settings](../ezPosWebsite/src/components/account/store-settings.tsx).
- Customer experience in [storefront components](../ezPosStorefront/src/components) and [checkout route](../ezPosStorefront/src/app/api/checkout/route.ts).
- Publication and reporting in [storefront services](../ezPosBackend/src/modules/storefronts), [catalog](../ezPosBackend/src/modules/storefront/storefront.catalog.service.ts) and [checkout controller](../ezPosBackend/src/modules/internal/storefront.controller.ts).
- Transactional operations in [commerce](../ezPosBackend/src/modules/commerce), [finance](../ezPosBackend/src/modules/finance), [sales schema](../ezPosBackend/src/db/schema/sales.ts) and [POS online orders](../pos/src/features/online-orders).
- Regression starting point in [storefront platform tests](../ezPosBackend/src/test/storefrontPlatform.integration.test.ts) and [storefront API tests](../ezPosBackend/src/test/storefront.integration.test.ts).
