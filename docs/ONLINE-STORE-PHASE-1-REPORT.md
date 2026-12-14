# ezPos Online Store · Phase 1 implementation and verification

13 December 2026 · Based on commit 68e5e545 · Local development installation

**Outcome** — Storefront orders now carry their originating store. The analytics numerator and denominator use the same store and calendar window. POS orders, profitability, sales CSV and sale-line CSV can be filtered by that origin. Phase 2 has not started.

[Phase 0 findings](ONLINE-STORE-PHASE-0-REPORT.md) · [Plan](ONLINE-STORE-IMPLEMENTATION-PLAN.md) · [Selected test output](ONLINE-STORE-PHASE-1-TESTS.txt)

## 1. What changed for merchants

| Area | Behavior after Phase 1 |
|---|---|
| Account → Online Store → Analytics | Store-specific placed and confirmed amounts, pending value, discounts, net merchandise, shipping, merchandise refunds, collections and outstanding balances. Reports identify the local date window, session coverage and three conversion measures. New labels are provided in English and Bangla. |
| POS → Online Orders | Choose all stores, one named store or unattributed orders. The list, summary and relevant refund totals share the filter. Rows and order details show store IDs for hosted orders. |
| Online profitability | Filter summary, trends, products and channel breakdown by storefront. Channel-wide operating expenses lack store identity and are excluded from scoped results. The report warns about this. The profitability CSV filename identifies the selected scope. |
| Sales and sale-line CSV | Both endpoints accept storefrontId as a positive ID or unattributed. An origin_storefront_id column distinguishes known stores, unknown custom storefront origins and non-storefront channels. Existing access, location, cost visibility and export limits remain in place. |
| Shopper experience | A common anonymous tab reference connects page, product, successful cart addition, checkout start and accepted order. Optional tracking is disabled for previews and merchants who pause tracking. Checkout is unavailable on the preview page. |

**Caution for existing integrations** — The storefront analytics revenue field now represents net merchandise sales. Use placedValue for placed order totals and collected for positive recorded payments. CSV consumers using fixed column positions should update their mappings. Online order date filters now use the business-local creation date, including pickup orders whose sale date changes at collection.

## 2. Architecture and migration

The implementation extends [sales](../ezPosBackend/src/db/schema/sales.ts), [commerce](../ezPosBackend/src/modules/commerce/orders.service.ts), [hosted checkout](../ezPosBackend/src/modules/internal/storefront.controller.ts), [analytics](../ezPosBackend/src/modules/storefronts/analytics.controller.ts) and the existing [profitability service](../ezPosBackend/src/modules/reports/onlineProfitability.service.ts). No second order system, payment ledger, inventory service or third-party analytics platform was introduced.

- [Migration 0215](../ezPosBackend/drizzle/0215_storefront_attribution.sql) adds a nullable origin, optional session UUID, event UUID deduplication and a partial business/store/date index. The database requires the referenced storefront to belong to the sale's business and to agree with pickup origin when present. Store archival preserves history. Deleting a referenced store is restricted.
- The checkout controller passes its resolved store through the existing COD, pickup, shopper and gateway flows. Order creation writes the origin in the same transaction as the sale. Both initial and concurrent retry lookups compare origin. The customer renderer checks the store resolved from the request host against checkout and analytics payloads.
- Historical evidence comes from pickup references, online gateway payment rows and store-specific shopper accounts. Only a single consistent store in the correct business is eligible. Missing, conflicting or invalid evidence remains null. No estimate based on phone, branch, product or current store count. Direct API orders without a hosted origin appear under **Unattributed**. WooCommerce and counter sales remain separate.
- PostgreSQL migration tests verified repeated backfill, conflicting payment and shopper evidence, a foreign store, a missing reference, archived history and rejection of a cross-business origin. Test cleanup retires referenced fixture stores to preserve prior sale links.
- The local backend had only 0215 pending. After migration the journal increased from 215 to 216. The local database retained **57 sales**, the sum of final totals was unchanged, and zero existing custom storefront orders required inference. No production migration, remote deployment or real transaction was performed.
- Deploy the migration before enabling the new backend and clients elsewhere. For a staged deployment, account for orders placed by old application processes during the transition. Rehearse the backfill and compare unknown counts. For application rollback, retain the additive schema and captured IDs. A rollback to older reporting will reintroduce business-wide analytics and older writers will omit new origins.

## 3. Metric definitions

| Metric | Basis |
|---|---|
| Reporting window | Current business calendar day plus the preceding N−1 days, ending at the next local midnight. UI offers 7, 30 and 90 days. |
| Orders and placed value | Pending, completed and refunded orders by creation timestamp. Excludes cancelled orders. Includes shipping in the order total. |
| Pending value | Full value of pending orders. Includes reservations awaiting pickup or payment. It is not a bank reconciliation figure. |
| Confirmed value | Original final totals of completed and refunded orders before refund deductions. |
| Net merchandise | Existing finance calculation for confirmed merchandise after discounts, VAT and non-merchandise adjustments, less merchandise refunds recorded in the period. Shipping is shown separately. |
| Collected | Positive sale payment rows by payment date, excluding delivery fee refunds. Refund amounts are separate. This is not the same as a bank payout or profit. |
| Outstanding | Current due amounts on completed orders placed in the window. Delivered outstanding is a subset. Separate courier statement reconciliation remains in finance. |
| Best sellers | Confirmed merchandise quantities for orders placed in the window, less recorded item returns through the cut-off. A refund-only period can show negative net sales without a current best seller. |
| Session conversion | Distinct tracked sessions with an eligible visit and at least one non-cancelled order in the same store and window, divided by distinct tracked visit sessions. Pending orders qualify as placed. Paid and delivered/picked-up rates use their respective current states. |
| Coverage | Orders matching an eligible tracked visit divided by placed orders, shown as counts. Paused tracking or zero eligible sessions produces an unavailable rate. Past sales still count. |

The tab reference uses sessionStorage per storefront with an in-memory fallback. Visit events can repeat on refresh, while session conversion counts each reference once. Events carry random IDs to deduplicate delivery retries. The client sends no customer contact fields or page URLs in beacon payloads. Joining a session to an order makes the identifier pseudonymous. It should be governed by the same retention and access policy as other order metadata. A browser with blocked storage or tracking can reduce measured coverage. This is not unique-person tracking.

## 4. Regression results

**135 selected cases passed** across the following final suite runs. Repeated runs are counted only once.

TypeScript checks passed in the backend, merchant website, storefront and POS with an increased Node heap. After updating fixture cleanup to preserve historical links, the storefront platform suite passed again with 21 of 21 tests and zero skips. The isolated PostgreSQL server was then stopped. Git's whitespace check passed with two line-ending warnings.

| Area | Passed | What was checked |
|---|---:|---|
| Hosted platform | 21 | Store setup, permissions, publish and preview, pickup, shopper, gateway, backfill, store analytics, filters and dates |
| Direct storefront API | 9 | Catalog, permissions, order retries, isolation, media |
| Commerce core | 8 | Allocation, reservations, concurrency, customer linkage and sweeps |
| Order fulfillment | 8 | Branch movement, COD, packaging, courier simulation, counter delivery, returns and tenant isolation |
| Online order ledger | 5 | Posting, fees, remittance and refund handling |
| Profitability | 4 | VAT, partial refunds, expenses, dates and scope |
| Data import/export | 6 | Import continuity and export permissions |
| Bundle scenarios | 8 | Component stock, returns, promotions and concurrent use |
| Account website | 39 | Existing website Vitest suite, including API and helper coverage |
| Customer storefront | 9 | Existing theme/rate-limit tests plus session continuity, storage fallback, event identity, request host and preview checks |
| POS components | 18 | Selected online-order and Steadfast components including attribution labels |

**Configuration** — Integration tests used a separate PostgreSQL cluster on loopback port 55971, synthetic owners, console mail and a mock gateway. After default seeding, the disposable trial fixture included three locations, multiLocation, advancedReports and exports so the applicable workflows could run. Hosted suites supplied explicitly entitled plans. These test entitlements were not applied to the local business database. The expected negative image and DNS scenarios generated diagnostic messages. No real provider outage is implied.

### Critical cases

| Test | Observed outcome |
|---|---|
| Same business, two stores, two COD orders plus a retry | A had two orders, ৳320 placed, ৳120 shipping, ৳200 net merchandise and ৳0 collected. B had zero orders, zero revenue and no best sellers. |
| One session with two orders | One converted session and 100% conversion. Repeated submission did not create another sale. Replayed event IDs counted once. |
| Independent session populations | 20 converting sessions out of 1,000 reported 2%. Five out of 100 reported 5%. |
| Two payment rows and two refund rows | ৳60 + ৳100 collected once. ৳25 + ৳15 refunded once. Net merchandise was ৳160. Multiple rows did not multiply either measure. |
| Local midnight | Records exactly at Dhaka midnight were included. The preceding microsecond was excluded. Analytics, POS counts and sales CSV agreed. |
| No tracking | Disabled store still recorded the correct order origin with a null session and unavailable conversion. |
| Unattributed | A direct sale with unknown store reconciled with the two known store totals. A WooCommerce sale was excluded from that channel total. |
| Offline counter delivery | Fixed the test fixture from Phase 0. It verifies the missing batch is rejected, then supplies the actual stocked batch for the valid sale. The continuation through delivery passed. No production offline rule was weakened. |
| Query plan | Added 20,000 temporary sales in a rolled-back transaction. A seven-day count/sum query used sales_origin_window_idx via a bitmap scan. 170 rows matched. One warm execution took 0.138 ms. This does not predict full dashboard latency. |

## 5. Limits and handoff

- Automated component, API, database and simulated gateway evidence does not establish a full browser journey. Authenticated merchant layout, actual device interaction, browser navigation across a live custom domain and real-provider settlement remain unverified.
- A tab session has no custom inactivity timer. A persistent single-page tab spanning the date boundary can place an order without a new in-window visit. Such orders remain financial records and lower coverage. Legacy sales do not acquire invented tracking history.
- There is no standalone merchant test-order mode in this phase. Preview checkout is blocked and integration traffic ran in a separate database. A test purchase placed as a normal order on a live store will count.
- Store-specific operating expenses remain excluded until business rules provide an allocation key. A staff role lacking storefront.view may be able to see orders without retrieving store names. Archived stores retain their IDs even when omitted from the active store picker.
- No changes were made to the commercial plan catalog, publishing readiness, disabled-method fallback, COD acceptance policy, serial eligibility or gateway expiry classification. The Phase 0 defects in those areas remain launch blockers. Phase 2 should begin with the shared readiness and payment-method checks. Hosted payment expiry belongs to Phase 3.
