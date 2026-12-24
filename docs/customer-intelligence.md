# Customer intelligence

The implementation extends the existing POS Customer directory and uses the same sales, refund, inventory, receivable, loyalty, and pricing records as ezPos operations. Phase 0 was read-only. The implementation and this report cover phases 1–9.

## Codebase audit

| Area | Findings and source |
| --- | --- |
| Customer directory and data model | The business owns the directory across locations. `ezPosBackend/src/db/schema/customers.ts` holds contacts, group, an optional LAN identity UUID, credit limit, and two consent flags. `modules/customers/customers.routes.ts` supports create, list, edit, consent, dues, and store credit. The directory in `apps/web-pos/src/features/Contacts/pages/CustomersPage.tsx` already searches and links to existing contact import/export and edit flows. The audit found no dedicated prior Customer 360 page. |
| Customer groups and pricing | `src/db/schema/pricing.ts` and `modules/customerGroups` contain pricing groups. Sale records snapshot the group and line adjustments. A customer's current group can differ from the one used on an earlier sale. |
| Sale attribution | `src/db/schema/sales.ts` records tenant, location, customer, channel, external order, shopper, salesperson, status, and idempotency. POS walk-ins normally have a null customer. Online/orders and offline replay use the same sales tables. `saleItems.ts` holds quantities, cost at sale, taxes and pricing snapshots, with separate refunds, payments, and charges. |
| Financial authority | `modules/customers/customers.service.ts` recomputes outstanding balances per sale from original totals, payments, refunds, and write-offs. `src/services/storeCredit.ts` reads the separate store-credit ledger. `modules/finance` uses posted journal entries and reconciled obligations. |
| Profit and refund risks | `modules/reports/onlineProfitability.service.ts` and `modules/sales/sales.reportingAmounts.ts` define merchandise revenue and proportional refund VAT. Batch consumption and sale cost snapshots exist. Zero-cost and line-less records have ambiguous coverage. Joining raw lines, payments, and refunds directly can multiply revenue or count split tenders as sales. |
| Loyalty and promotions | `src/services/loyalty.ts` manages balances, tiers, earn, redeem, expiry and reversal. `modules/pricing/pricing.salePromotions.ts` and existing promotion, coupon, bundle and profitability-preview APIs own discounts and margin protection. |
| Online identity | `modules/commerce/orders.service.ts` previously selected the first matching directory phone or email, then could overwrite existing contact data. Storefront shopper authentication lives in `modules/storefronts/shoppers.service.ts`. WooCommerce orders have integration/order identifiers. Contact-only orders lacked a dependable individual identity. |
| Communications | `src/services/comms.ts` and `src/db/schema/comms.ts` provide templates, provider settings, consent checks, caps, and message history. Existing official connectors remain authoritative for their delivery statuses. CRM records preparation for manual review as a distinct event. |
| Existing analytics | `modules/reports` covers sales, profitability, refund and receivable reporting. Inventory Forecasting, Inventory Health, Product Demand Tracker, and loss prevention have separate services. Current customer groups handle pricing. Dynamic behavioral segments, cohorts, predictions, and CRM campaigns required new data and APIs. |
| Relevant integrations | `modules/demandTracker` owns product-request workflow and stock arrival notifications. `modules/warranty` owns registration and claims. `modules/finance/finance.forecast.service.ts` learns collection timing from posted cash evidence. `modules/pricing` owns bundles and promotion rules. Storefront analytics beacons in `storefrontAnalyticsEvents.ts` are pseudonymous, without customer-linked acquisition evidence. |
| Security and SaaS | `src/middleware/business.ts`, `location.ts`, `permissions.ts`, and `entitlements.ts` verify the tenant, active/assigned location, RBAC, and plan. Profit, ledger and communication actions have separate permissions. `src/services/audit.ts` provides atomic audit recording. Unit tests use Node or Vitest and integration suites require the dedicated `ezpos_test` database. |

## Phase reports

### 1. Customer identity and consent

- `customerIdentity.ts` compares canonical international numbers and normalized email for review. Bangladesh local mobile formats are interpreted using the business country. A contact match produces a suggestion, with the matching fields available to the reviewer.
- Authenticated storefront shoppers receive a tenant-scoped, concurrency-safe link. New guest orders retain fulfillment contact in the order. Storefront tracking verifies the checkout phone, with a legacy customer-phone fallback for non-pickup orders. WooCommerce order webhooks retain the signed payload's registered account ID. An owner explicitly links a seen account from a specific connected store to a customer using a verification reference. The owner can unlink it, and CRM rolls the history back to anonymous. Legacy contact-only orders and checkout with WooCommerce account ID zero remain anonymous.
- The business owner reviews both customer records and their respective dues, loyalty, store credit, sales and linked-account counts. A reversible CRM link rolls purchase activity up to the selected identity. The original sale, loyalty, warranty, consent and credit references remain authoritative for operations. Graph changes serialize per business and write an audit event in the same transaction.
- Consent changes record before and after state. A directory email or phone change revokes existing marketing consent, because the replacement contact is a different destination.
- Customer identity is shared across the business. Assignment-sensitive operational evidence remains scoped to the selected location. Business-wide identity review requires owner-level access.

### 2. Analytics and Customer 360

- `customerAnalytics.ts` builds one fact per sale. Eligible activity uses recorded sale creation timestamps in the business timezone, aligned with the existing online reporting convention. Refunds are assigned to their original sale as known at the reporting cutoff. Thus a closed sale-date period can change after a later refund.
- Net merchandise equals historical order total less VAT, delivery, sale charges and merchandise refunds. Refund VAT follows the reporting allocator. Profit uses the sale item's historical cost and reverses COGS for recorded restock returns. Entire filtered profit totals are unavailable when any included sale lacks positive historical cost coverage. Legacy zero-cost items and genuinely free inventory cannot currently be distinguished reliably.
- A transaction counts once, with complete refunds excluded from frequency. Split tenders, due payments, drafts, pending orders and cancelled sales do not count. Anonymous sales remain in business totals and are excluded from individual metrics. Net monetary values are rounded to integer minor units at the sale level. Average order value divides scope net sales by eligible purchases.
- The existing Contacts directory links to `/customers/:id` and `/customer/intelligence`. The profile exposes net sales, purchase activity, recency, refund and cadence metrics, channel breakdown, active-location timeline, and permission-scoped related records.

### 3. Segments and retention

- RFM uses tie-aware quintiles of recency, frequency, and net merchandise within the reporting scope. Default segments are Champion, Repeat, At risk, and New / one-time. Stored segment definitions contain validated minimum purchases, maximum recency, minimum net sales, and default segment filters. Membership recalculates from sales history on read.
- A new customer has their first eligible recorded purchase in the chosen scope and period. Returning customers have earlier eligible activity in the scope. Repeat rate uses identified purchasing customers with at least two eligible purchases. Period retention uses identified active customers in the previous equal-length period as its denominator. Monthly cohorts group first eligible purchases and omit incomplete observation months. Refunds and incomplete legacy identities may change historical membership.

### 4. Predictions

- Purchase cadence uses the median between distinct purchase dates. An individualized window requires at least three observed intervals. The window uses median absolute deviation with a two-day minimum allowance. A configurable day threshold applies when cadence evidence is insufficient.
- The 90-day revenue estimate uses half of recent 180-day net merchandise for established customers with usable cadence and no current inactivity warning. The profile can save the first version of a location forecast per business day. Evaluation links later retained purchases and reports observed 90-day net sales only after the full horizon.
- The dashboard historical backtest trains on preceding retained purchase dates and compares with the next date. Historical data is reconstructed from surviving records and can be affected by later voids and refunds. Saved forecasts retain their original estimates for forward evaluation. No calibrated churn probability or guaranteed lifetime-value estimate is presented.

### 5. Product intelligence and POS

- `customerProducts.ts` checks the active location, available stock, active variants and usable non-expired batches. Buy-again suggestions are based on retained lines from at most 50 recent purchases. Serial and weight-based variants use their existing POS entry flows.
- Association reporting samples up to 1,000 recent baskets in 90 days. Pairs require at least three observed baskets and a lift above one. The UI displays support and lift and links to existing bundle/promotion pricing.
- The POS assistant fetches only on explicit open with a selected customer. It returns product evidence and no finance, consent, or contact fields. Explicit Add uses the standard cart and stock guard. It can suggest a live bundle containing a previous purchase when every component has sufficient unexpired stock. Explicit Add bundle reuses the existing quote and quick-add paths. Existing checkout validation remains authoritative.

### 6. Loyalty and offers

- Customer 360 reads the existing loyalty overview for balance, tier, earn, redeem, and expiry. Loyalty rules and ledger mutations stay in their existing services.
- An authorized user can attach an individual or segment snapshot to an inactive location discount. The existing quote and checkout evaluator tests the stored membership alongside existing promotion rules. The feature never activates a draft from CRM. Existing promotion profitability preview and minimum-margin controls remain in the normal tooling.
- Customer groups and dynamic bundles keep their native rule formats. Targeting currently applies to discount promotions only.

### 7. Campaigns and reactivation

- Campaigns support drafts, audience preview, approval, scheduling, cancellation, and a frozen audience. An approved campaign can use the existing configured Resend email or HTTP SMS provider. Manual preparation remains available, including for WhatsApp.
- The worker rechecks consent, channel preference, suppression, contact validity, sender access, location, plan and subscription before every attempt. Dispatch operates between 9 am and 8 pm in the business timezone. A normalized destination is attempted at most once per campaign and a customer's previous contact is checked over 24 hours. Consent withdrawal and dispatch share a customer advisory lock. Ordinary POS checkout does not take that lock.
- Set the optional public HTTPS API origin with `CRM_PUBLIC_API_ORIGIN` to enable scheduling and include a signed opt-out link. Opening the link requires an explicit confirmation to opt out. Existing provider settings supply all credentials. The scheduler records provider acceptance, skipped attempts, test simulations and uncertain outcomes. A send with unknown acceptance is kept for reconciliation to avoid duplicate delivery. Manual preparation and provider acceptance are tracked separately from delivery or read evidence.
- An optional targeted promotion links tracked redemptions within 30 days after preparation or provider acceptance to campaign-associated net merchandise. Reported revenue includes pricing discounts already booked to the order and nets refunds. The UI reports estimated costs based on accepted attempts and the configured unit estimate.

### 8. Related records

- Profiles show the selected location's Product Demand Tracker and warranty records. Authorized staff can record, resolve, and reopen feedback with an optional observed rating. Feedback is scoped to a tenant, location, and customer.
- Payment evidence uses the existing receivable calculation and posted due collections. Dated overdue balances use recorded due dates. The profile links to the existing cash forecast, whose ledger inputs remain authoritative.
- Customer 360 records a verified acquisition source and evidence reference. The acquisition report groups the first observed retained purchases at the active location by source and month. Finance can record verified acquisition spend for the same location, source and month. Cost per acquired customer appears for closed months with both spend and attributed first purchases. An unknown source remains explicit. The customer value estimate uses 90-day revenue, so the report omits a lifetime contribution-to-CAC ratio.
- Referral links use unique codes issued to known customers. Qualification uses a verified new customer, a minimum first-purchase amount and a return window. Shared contacts, self-referrals, cross-tenant references, and duplicate claims are rejected. Refunded first purchases are reevaluated from sales evidence. Referral reporting shows qualification, repeat purchases and associated sales. Automatic referral rewards require a separate reward program and are outside the verified workflows.

### 9. Deployment and verification

- The API is served under `/api/customer-intelligence`. Reads require the existing Advanced Reports entitlement and appropriate permissions. Active location is the default. Consolidated reporting uses the membership's accessible locations. Owner-level scope includes unassigned legacy sales. Cross-tenant links are constrained in SQL and application checks.
- Controlled writes audit segment saves, identity links, campaign transitions, manual preparation, offer audience changes, consent and feedback. CRM error handling logs failure codes without SQL parameters. Responses use `Cache-Control: no-store`.
- Reporting accepts up to 100,000 sale facts per scope and uses an eight-second query timeout. Dashboard requests with the same tenant, verified location scope, channel, profit visibility and filters share results for fifteen seconds. Campaign audience approvals, profiles and exports use fresh facts. POS recommendations are opt-in and separate from checkout. Targeted promotion selection adds an indexed audience predicate to the existing promotion query.
- Use the existing Drizzle migration runner to apply migrations 0160–0165 before deploying the backend and POS builds. Migration 0160 adds CRM identity, segments, engagement and feedback records. Migration 0161 adds marketing attribution and targeted pricing membership. Migration 0162 adds the guest contact snapshot. Migration 0163 adds historical prediction snapshots. Migration 0164 adds campaign execution, contact preferences and acquisition evidence. Migration 0165 adds audited WooCommerce linkage, feedback lifecycle and duplicate-contact protection. Restart the backend to seed the new permission keys. Grant CRM mutation rights to roles that need them. The default plan decision reuses the existing Advanced Reports entitlement.
- Data quality review should inspect guest attribution, legacy unassigned locations, zero-cost coverage, and explicit revenue-recognition expectations in representative test data. Campaign providers and external AI require their separate approval. No production migration or customer message is part of this work.
- Verification covers scoped sale/refund/COGS facts, SQL queries, anonymous revenue, normalized identity suggestions, concurrent reversible identity links, live consent withdrawal, concurrent message preparation, targeted checkout discounts, cohort denominators, and walk-forward cadence math. Verification results are recorded below.

## API entry points

Paths are relative to `/api/customer-intelligence`.

| Operation | Method and path | Additional access |
| --- | --- | --- |
| Dashboard and ranking | GET `/dashboard` | Sales report visibility, with separate gross profit permission |
| Filtered metrics CSV | GET `/export` | Export entitlement and customer ledger visibility |
| Profile and activity | GET `/profiles/:id` | Related evidence is permission-scoped |
| Stored forecast | POST `/profiles/:id/predictions` | Segment-management permission and write access |
| Available buy-again items | GET `/pos/:id` | POS and customer visibility |
| Basket associations | GET `/baskets` | Sales report visibility |
| Saved segment definitions | GET or POST `/segments` | Segment-management permission for saves |
| Directory review and identity links | GET `/data-quality`, GET `/identity/:id/matches`, GET `/identity/:id/review/:target`, POST `/identity/:id/link` | Business owner, plus write access for changes |
| Feedback | POST `/profiles/:id/feedback` | Feedback permission and write access |
| Marketing campaign | GET or POST `/campaigns`, GET `/campaigns/:id/preview`, POST `/campaigns/:id/approve` or `/cancel` | Campaign permissions, with approval checked separately |
| Campaign messages and response | GET `/campaigns/:id/recipients`, POST `/campaigns/:id/recipients/:customerId/prepare`, GET `/campaigns/:id/performance` | Communications management for contact preparation |
| Promotion targeting | GET `/offers`, POST `/offers/:id/audience` | Promotion management and write access for changes |
| Scheduled campaigns | POST `/campaigns/:id/schedule` | Campaign approval, communications management and active write access |
| Public marketing opt-out | GET or POST `/unsubscribe/:token` | Signed recipient-specific link and explicit confirmation |
| Marketing preference | PATCH `/profiles/:id/marketing-preference` | Customer edit permission |
| Market and referral evidence | GET or POST `/acquisition`, POST `/acquisition/spend`, POST `/referrals/:id/code` | Business-wide CRM access, with finance reporting for spend writes |
| Verified WooCommerce accounts | GET or POST `/identity/:id/woocommerce` | Business-wide identity review permission |
| Feedback status | PATCH `/profiles/:id/feedback/:feedbackId` | Feedback permission and active write access |

## Completion verification

- The full isolated backend regression reported 1,486 passed, zero failed, and one skipped across 196 suites. It exercised the production migration chain on fresh test databases for the cloud/LAN topology. CRM tests used a simulated console provider and a loopback SMS fixture.
- Both application builds completed. The POS suite ran 498 tests, with 494 passing in the parallel run. The four initial failures passed on narrower reruns. The repository-wide POS TypeScript check still reports 122 errors, all outside the changed CRM and POS files.
- The focused CRM suite passed all 16 tests on the isolated PostgreSQL database. It covers scheduled delivery with live consent and quiet hours, loopback SMS acceptance, duplicate destinations, checkout lock independence, acquisition cost, refund-sensitive referrals, WooCommerce linkage, and stock-checked bundle recommendations.
- The expanded Edge workflow verified desktop ranking and mobile layout, cross-tenant profile rejection, changing marketing preferences, recording acquisition evidence, issuing a referral code, and resolving feedback.
- A synthetic 50,000-sale dashboard with 1,000 customers returned all expected rows. Service timing was 8,096 ms cold and under 1 ms for the identical cached call while regressions were running. The cached measurement excludes HTTP, authorization, and response projection.

## Initial verification

- POS Vitest regression suite passed all 498 tests across 101 files.
- The Edge browser smoke test passed against real POS and API servers with isolated data. It checked foreign-tenant profile denial, ranking filters, Customer 360 navigation, a stock-backed buy-again suggestion, and a 390-pixel viewport without page overflow.
- The final targeted backend run passed all 44 tests covering CRM calculations, PostgreSQL scope and concurrency, authenticated shopper linkage, guest order fulfillment and synchronization, promotion evaluation, and loyalty. The standalone cloud/LAN topology run passed all eight tests, and the storefront platform suite passed all 18 tests, including guest tracking and pickup.
- The broader backend run recorded 1,417 passes while the changes were in progress. Failures during that run included mismatches with the new migration, prior phone-match expectations, and storefront tracking. Every failing suite was rerun on the migrated database. The nine-suite rerun recorded 91 passes and one superseded phone-match assertion. The corrected two-test synchronization suite passed independently. The commerce, storefront, and cloud/LAN reruns also passed.
- The POS production build completed. A separate repository-wide POS TypeScript check reported 122 errors in existing files outside the CRM changes.
- Five synthetic dashboard runs over 10,000 sales and 1,000 identified customers took 759–1,334 ms, with a median of 779 ms. The measurement excludes production load and cashier checkout round trips.
- Drizzle migrations 0160–0163 applied on an isolated PostgreSQL instance. Use a deployment window large enough for four indexes on populated sale tables.
