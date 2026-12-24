# Phase 9 · Local merchant simulation

13 December 2026 · Dhaka

**Decision — keep deployment and real-money use on hold.** The two final runs used separate synthetic merchants on an isolated PostgreSQL 18 cluster. It used the existing merchant website, storefront, Express API, POS and reporting services. The merchant website used its Phase 8 qualification build. The storefront and POS were rebuilt locally. No production data, external publishing, real payments, courier bookings, messages or DNS changes were part of the exercise.

## What changed

| Finding | Change | Evidence |
| --- | --- | --- |
| A cash checkout on the development tenant sent an HTTP redirect origin. The backend rejected the order before price review. | [Checkout](../apps/storefront/src/components/checkout-form.tsx) sends the return origin only for delivery with SSLCommerz. The gateway still requires a valid origin. | The first submission prompts the buyer to review the discount. No sale exists until confirmation. Cash requests omit the redirect field. |
| POS sent an empty date when the operator supplied only the required manual courier details. The server responded with HTTP 400 even with a valid tracking number. | [Shipment form](../apps/web-pos/src/features/online-orders/components/ShippingSection.tsx) sends an explicit null for a blank optional date. This matches the existing API for creation and editing. | Chromium dispatched a package with the optional date blank. The test checks the outgoing null and successful response. |
| Order tracking used a storefront ID from the customer request without the tenant check used by checkout. | The [proxy](../apps/storefront/src/proxy.ts) resolves the tracking route and the [handler](../apps/storefront/src/app/api/track/route.ts) requires a matching tenant. | Mismatched store rejected. Wrong phone returns no result. Matching details show delivered status. Preview requests are blocked in the separate shopper smoke test. |
| A partial return changed a previously delivered session from 100% delivered conversion to 0%. | [Store analytics](../apps/api/src/modules/storefronts/analytics.controller.ts) consults the existing order timeline for returned orders. A return alone is insufficient evidence of delivery. | The session remains delivered after the refund. The backend suite checks both delivery and pickup history, including orders without a handoff event. |

No schema change or new business service was required. Historical returned orders without a recorded handoff remain uncounted.

## What the two journeys prove

- Each run created a separate business and a separate Chromium shopper context at 375 × 812. The owner created and published a local store through the merchant portal. Registration of the owner, product creation, store configuration and entitlements were automated through existing API helpers and disposable fixtures. The shopper and POS requests used real local services.
- The shopper followed a WhatsApp campaign link, added two notebooks, opened the cart, entered an address in Dhaka, applied TEN and confirmed the revised total. A replay with the same checkout key returned the same sale. Each run retained one sale and one tracked session.
- The operator opened the invoice in POS, started processing, added a package, marked it ready, supplied manual tracking and collected cash on delivery. Stock fell from 10 to 8. The shopper checked the order with the invoice and phone number.
- The guest used order tracking. The registered shopper also created an account, saw the purchase in order history and requested a return for one unit. The owner approved the request in Online offers. The test confirmed no refund was posted by approval. After the POS refund, the owner closed the request and the shopper saw the closed status after a reload.
- The existing POS refund API processed a one-unit restock twice with the same request key. One refund was posted. Stock rose to 9, no units remained reserved, the order showed a partial return and the remaining item appeared in best sellers.

### Money and inventory per business

| Check | Result |
| --- | ---: |
| Two items at ৳100 | ৳200 |
| TEN coupon | −৳20 |
| Delivery fee | ৳60 |
| COD collected once | ৳240 |
| Amount due | ৳0 |
| One-unit refund under the existing proportional rule | ৳120 |
| Cash retained | ৳120 |
| Final inventory | 9 of 10 |

**Policy to confirm before launch.** The refund service allocates the full paid amount proportionally. The returned unit therefore includes ৳90 of merchandise and ৳30 of delivery. The [shared profitability report](../apps/api/src/modules/reports/onlineProfitability.service.ts) retains gross shipping of ৳60 and deducts the full ৳120 refund from merchandise, leaving ৳60 of net product sales. Combined income still equals the ৳120 retained. These are two distinct classifications. Confirm how merchants want delivery refunds described and displayed before changing either rule. This run preserved the existing accounting behavior.

## Verification

See [selected test output](ONLINE-STORE-PHASE-9-TESTS.txt) and the [browser scenario](../apps/web-pos/e2e/hosted-merchant.qualification.ts).

| Check | Result |
| --- | --- |
| Guest and registered shopper on Chromium | Both passed with retries disabled. Each had one sale, one payment, one refund and one remaining unit sold. |
| Hosted platform integration suite on PostgreSQL 18.6 | 39 passed. Includes pickup and delivery conversion, a 20,000-product catalog and concurrent checkout. |
| Storefront Vitest | 19 passed across 7 files |
| POS online orders Vitest | 23 passed across 7 files |
| Shopper smoke with controlled fixtures | Passed, including preview restrictions, Bangla, 320 px reflow, cart recovery, simulated payment return and a lost checkout response |
| Type checks | Backend, POS application and merchant test harness passed. Backend TypeScript exhausted its default heap and passed on retry with `node --max-old-space-size=6144 node_modules/typescript/bin/tsc --noEmit`. |
| Builds | Storefront Next.js and POS Vite passed. The POS main asset is still about 2.31 MB minified. |

All four app ports and the test database port were released after testing. The portal, storefront and POS used local production builds. The API ran in test mode with no scheduler. The existing browser smoke uses simulated responses independently of the two integrated journeys. A PostgreSQL client warning about concurrent queries on one client warrants cleanup before a driver upgrade. Machine timings in the attached output are local observations only.

## Repeat locally

Use a clean disposable loopback PostgreSQL cluster, separate from development. The suite changes test subscriptions and persists test data. Use a database called **ezpos_test**, an explicit port and a URL with host **127.0.0.1**. Put psql on PATH. Install repository dependencies and Playwright Chromium. Keep ports 3000, 3001, 3002 and 5173 free. Start with a clean test environment and no live credentials.

1. In the backend set DATABASE_URL and E2E_DATABASE_URL to that same disposable database and run `node scripts/migrate.mjs`. The platform suite additionally requires NODE_ENV=test, INTEGRATION_TESTS=1, PAYMENT_PROVIDER=mock, local media, console email and test secrets. Run `node --import tsx --test --test-force-exit --test-concurrency=1 src/test/storefrontPlatform.integration.test.ts` separately from the browser runs.
2. In each Next app build using `EZPOS_QUALIFICATION_BUILD=1` and `npm run build`. Use local portal public origins for the API on port 3000 and the POS on 5173. In pos set VITE_API_URL to `http://localhost:3000/api` and VITE_WEBSITE_URL to `http://localhost:3001`, then run `npm run build -- --outDir node_modules/.cache/merchant-pos`.
3. From pos with E2E_DATABASE_URL still set, run `npm run test:merchant` first with MERCHANT_GUEST=1 and then with MERCHANT_GUEST=0. Use separate commands. The [Playwright configuration](../apps/web-pos/playwright.merchant.config.ts) starts the four apps using a new test subdomain and refuses existing servers. The [test server](../apps/api/scripts/merchant-test-server.mjs) uses the existing application and permission seed. Stop the scratch database after checking the results.

## Remaining decisions and limits

- **Next local exercise** — repeat with restricted staff, two branches, an out-of-stock checkout race, failed delivery, a full return and a reconciled end-of-day cash drawer. The owner handled fulfillment here. Refund execution used the POS API. Neither browser run exercised the cashier refund dialog.
- Decide whether customers should receive a delivery share on a partial return and whether the merchant report should show gross or net shipping. Keep the explicit review and refund steps separate so approval alone never causes an unintended payout.
- Keep the [Phase 8 release gates](ONLINE-STORE-PHASE-8-REPORT.md) open. Real provider callbacks, carrier settlement, external notifications, target PostgreSQL 16, physical devices, production load and rollback evidence remain outside this local run. No staging or production deployment was performed.
