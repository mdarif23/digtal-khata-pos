# Phase 7 implementation and verification

13 December 2026 · Online store · Local development

**Decision** — Keep live marketing off pending provider qualification. Phase 8 has not started. The [implementation plan](ONLINE-STORE-IMPLEMENTATION-PLAN.md) and [Phase 0 findings](ONLINE-STORE-PHASE-0-REPORT.md) define the scope. All figures below are local test evidence. There was no published merchant store in the development database.

## What merchants can use

Open **Account → Online store → a store → Online offers** with store management permission. The existing Marketing link still opens POS campaigns. Analytics remains under the separate reports permission.

1. Choose existing POS coupons. Their original percentage or fixed value, validity dates, minimum spend and usage limits remain authoritative. The storefront accepts one selected coupon. Guest checkout is supported for unrestricted offers. Customer-specific limits need an account. Choose everyone, a returning paid shopper, a linked CRM group or a minimum loyalty balance. These settings determine eligibility for offers. They do not spend points.
2. Turn on free shipping if desired. This waives the whole matched fee including the remote surcharge. Combining that benefit with a coupon requires the separate stacking switch. Free shipping follows the store switch and audience. Time limits come from individual POS coupons.
3. Configure the support link, approved campaign tags and optional WhatsApp or Messenger links. A link opens the hosted store, where the shopper completes normal checkout. It does not import chat conversations. A referral uses a paid shopper's link and a different signed-in shopper's first qualifying order. Counted paid referrals exclude incomplete sales. There is no automatic commission or reward payout.
4. Enable reviews, reminders, alerts or the catalog feed independently. Review and return requests are in the lower section. Approval publishes review text. Return decisions update status in the shopper account. Staff still record financial refunds and restocking through POS. The screen lists up to 100 recent requests with pending items first and up to 200 recent POS coupons.
5. Use the measurement preview with test mode checked. The preview illustrates event fields. Counts show locally recorded outcomes by destination. Store tracking, production runtime, live settings, consent and server configuration are all required for actual advertising delivery.

## Implementation against the audit

| Area | Behavior and evidence |
| --- | --- |
| Mobile storefront | Existing search, filters, gallery and variant controls remain in place. Pagination now moves beyond page ten. Product links can select an available variant. Cart, checkout, payment and tracking have Bangla controls. Mobile checkout shows matched charges, available arrival dates, published policy links matching standard slugs, configured support and the revised price before confirmation. Merchant content, several account, status and error strings remain in English. |
| Accounts | The existing shopper session is scoped to its store. History requires both the shopper and origin store. Guest sales are never claimed by matching a phone number. The existing CRM link or a separate customer created for that authenticated shopper supplies the loyalty balance and segment. No new email ownership verification was introduced. Legacy orders without confirmed store origin stay out of account history. |
| Self-service | Up to five saved addresses, wishlist, browser-local recently viewed products, existing related products, reorder at current availability and prices, returns and verified reviews. A delivered or picked-up order is required for review or return. Duplicate requests for the same shopper, kind and subject are blocked. Reorder rejects missing items and duplicate lines already in the cart. |
| Payment recovery | The hosted redirect keeps the cart lines and sale ID in the current tab. A matching failed or cancelled return offers restoration into an empty cart. Verified success removes the backup. Restoration never pays, cancels or recreates the previous order. Customers should check the existing payment before placing another order. Blocked browser storage or a different device can prevent restoration. |
| Pricing and finance | [Checkout](../ezPosBackend/src/modules/commerce/orders.service.ts) uses the existing transaction, inventory holds, coupon lock and redemption ledger. [Offer selection](../ezPosBackend/src/modules/storefronts/growth.ts) runs before saving. A price mismatch requires confirmation. Cancellation releases the redemption. Coupon amounts stay in the POS redemption ledger so existing finance reports count them once. Existing proportional refund allocation handles returned units. |
| Retention | [Scheduled work](../ezPosBackend/src/modules/storefronts/retention.ts) reuses communications and current sellability. Reminders require enabled accounts, active store and account, individual opt-in, a matching CRM email and marketing permission. Activity updates on checkout entry and continued input. Eligible after 60 minutes, through 48 hours, with a seven-day minimum gap. New orders clear eligibility. The link opens the same device's saved cart. Stock alerts consume a subscription when availability returns. Atomic database claims prevent duplicate workers. Generic retries exclude these messages to avoid stale sends. A failed delivery may need follow-up. An email already handed to a provider cannot be withdrawn. |
| AUD-07 and measurement | Existing visit, product, add-to-cart and checkout events reuse the store-scoped session. The server accepts configured campaign tags, separates social source from campaign, and groups untagged orders as Unattributed. The Analytics table groups orders placed in the selected period, showing current status, distinct repeat shoppers per row, paid referrals, cancellations, confirmed totals, gross payments and refund amounts through the cutoff. Refunds are separate from gross receipts. These are observed associations, with no modeled uplift. |
| Privacy and conversion handling | Optional advertising requires explicit permission. Page views use Pixel on eligible public browse paths. Purchases are server-only. A unique sale and destination claim prevents duplicate submissions. Google uses a session identifier and Meta a hash of it, alongside a transaction UUID, value and currency. No shopper name, address, phone or email is added to these events. Preview and test mode block external advertising. Test events are never replayed as live sales. An ambiguous network result is recorded without blind retry. A recorded submission cannot establish provider acceptance. |
| Feed | The opt-in [RSS feed](../ezPosStorefront/src/app/feed.xml/route.ts) at `/feed.xml` uses the published catalog and BDT prices, skips unavailable variants or missing absolute image URLs and escapes XML. It fails closed on a failed catalog page or more than 500 pages. No advertising catalog was connected. |

## Verification

| Test group | Result |
| --- | --- |
| PostgreSQL integration | 135 passed across 11 suites, zero skipped or failed. Included commerce, exchanges, bundles, online fulfillment, ledger, pricing, RBAC, storefronts, communications and notifications. The two extended Phase 7 cases were then rerun separately. |
| Frontends | 18 storefront, 47 merchant website and 23 targeted POS order and permission tests passed. |
| Merchant browser | Chromium at 1360 × 900 against the local website with fixture responses. Bulk retry, autosave, undo, redo, preview size, stale-save recovery, policy controls, coupon selection, campaign tags, test preview and review moderation passed. |
| Shopper browser | Chromium at 375 × 810. Collection navigation, XML escaping and stock filtering, preview isolation, mobile English and Bangla guest checkout, pickup switching, remote fees, keyboard confirmation, delayed responses, back navigation, social source, zero optional sends with tracking disabled, cancelled payment restoration and a successful verification response passed. |
| Static checks | Backend, merchant website and storefront TypeScript checks passed. Git whitespace check passed. |

**223 distinct automated tests passed**, plus 14 browser checkpoints. [Selected runner output](ONLINE-STORE-PHASE-7-TESTS.txt) records the suites. Vitest now excludes generated Next build copies after the first runs picked up duplicate test files. The browser runs used local fixtures with simulated checkout and payment responses. The database tests exercised the API and real transactions separately. The storefront browser snapshot preceded final adjustments to account refresh, preview session isolation and reminder activity updates. Those adjustments passed frontend tests and TypeScript. There was no production build, physical-device survey or live payment, mail, analytics or feed-provider acceptance test.

### Financial and concurrency checks

- Two units at ৳100 each, a 10% coupon and a ৳60 delivery fee produced ৳240 without stacking. With free delivery and stacking the total was ৳180. A stale quote returned HTTP 409 and exposed the ৳20 discount for review. The browser confirmation reused the same idempotency key.
- Cancelling the held order released the coupon. Two simultaneous checkouts competed for the final use. Exactly one succeeded. After COD collection the one-unit refund was ৳90. Finance showed the coupon once at ৳20. Campaign reporting recorded ৳90 refunded.
- A second shopper could neither read the first shopper's wishlist nor reorder their sale. A review before delivery failed. The delivered buyer's review remained hidden until approval. A referred shopper's first order qualified and a repeat order did not.
- Concurrent scheduler calls recorded one stock notification after replenishment and one reminder after inactivity. Opt-out, subsequent purchase and the weekly cooldown each blocked another reminder. Disabling tracking yielded zero conversion claims. Concurrent test workers recorded one Google and one Meta event for one verified paid sale. These checks demonstrate local deduplication. External delivery is at most one attempt per destination.

## Migration and operating notes

[Migration 0220](../ezPosBackend/drizzle/0220_storefront_growth.sql) adds settings, membership preferences, requests, attribution and conversion records. The local migration runner found only this migration pending. There are now 221 journal entries. Before and after, the development database had 57 sales, 34 products and zero storefronts. Sales totals and counts of sales, stores, products, payments and communication records matched. Membership and attribution tables were empty. All transaction fixtures ran on a separate PostgreSQL instance, which was stopped after testing. No merchant offers were activated.

For deployment, migrate before starting the updated backend and scheduler, then deploy both web apps. Use the existing storefront base domain and a configured email provider. Keep secrets in the backend environment. Replace `<id>` with the numeric storefront ID.

| Integration | Configuration |
| --- | --- |
| Google | `STOREFRONT_GA_<id>`, `STOREFRONT_GA_SECRET_<id>` |
| Meta | `STOREFRONT_PIXEL_<id>` for browser views and server purchases. Server purchases also use `STOREFRONT_META_TOKEN_<id>` and `STOREFRONT_GRAPH_VERSION`. |

Before enabling external sends, verify test-mode records, domain and consent behavior, then qualify real provider acceptance in a controlled environment. Review failed, unconfigured, claimed or uncertain records before any manual reconciliation. To pause, disable the relevant offers, email settings or tracking and return measurement to test mode. Keep the attribution and redemption records for historical reconciliation.

## Remaining qualification

- Evaluate physical mobile browsers, blocked storage and poor connectivity with an actual storefront. Validate merchant-written Bangla policy content, branch coverage and gateway callbacks. The browser test seeded a saved cart for payment recovery.
- Confirm live Google and Meta payload acceptance, image accessibility, advertising feed requirements and email delivery. Validate scheduler throughput with larger audiences. The jobs process bounded batches and depend on the existing scheduler.
- The UI supports the existing POS loyalty balance and coupon rewards. Direct chat imports, cash referral payouts and a new points redemption engine were outside this implementation. Verify customer-group and loyalty thresholds with representative merchant data before enabling segment-specific offers.
- Non-blocking local warnings included the PostgreSQL client concurrency deprecation, Vite config loading, experimental Node storage and development hot reload. No production release or Phase 8 work was performed.
