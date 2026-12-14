# Integrations implementation and release record

See the [final local audit covering phases 1–35](INTEGRATIONS-FINAL-AUDIT.md) for the latest fixes, regression results and open release checks.

**Local engineering evidence only.** No production site, live payment account, public callback or merchant pilot has been approved here. The existing [Phase 1 guide](INTEGRATIONS-PHASE-1.md) explains business modes. See the [developer guide](STOREFRONT_API_GUIDE.md), [OpenAPI reference](../ezPosWebsite/public/storefront.openapi.json) and [merchant pilot](INTEGRATIONS-PILOT.md).

Read the [Phase 10 audit and verification record](INTEGRATIONS-PHASE-10.md) before testing a merchant account or rolling out a site.

See the [Phases 11–18 release report](INTEGRATIONS-RELEASE-18.md) for current behavior and external release checks.

The [Phase 19 audit](INTEGRATIONS-PHASE-19.md) covers stock protection across channels, payment retries, branch visibility, WooCommerce setup, test results and the pending development migrations.

See the [Phases 20–25 local acceptance report](INTEGRATIONS-PHASES-20-25.md) for migration recovery, provider simulations, current-cycle reconciliation and the automated pilot. See [Store checks](INTEGRATIONS-STORE-CHECKS.md) for merchant guidance in English and Bangla.

See the [Phases 26–30 readiness scorecard](INTEGRATIONS-PHASES-26-30.md) for guided setup, the API explorer, store operations, checkout concurrency, load measurements and restore evidence.

See the [Phases 31–35 acceptance report](INTEGRATIONS-PHASES-31-35.md) for downloadable examples, the WordPress lab, store monitoring, payment checks and local recovery tests.

## Channel setup

1. In Account → Integrations, select the business. Physical shop only keeps counter sales. Online only supports web orders. Physical + online allows both. Before shutting a channel down, stop taking new sales there, reconcile open shifts, carts, devices and orders, and follow the mode review. Existing orders still need an owner.
2. Choose the hosted store, WooCommerce or developer path. A subscription feature, staff permission, location and available store slot are separate checks. Only enable channels that have been tested for this business.
3. For a custom website, first use a sandbox key. Sample orders use fictional customers and ten units of variant 1. The reset action clears only that key’s sample orders. A legacy key labeled test may still use live data. Sandbox checkout does not exercise real fulfillment or payments.
4. When issuing a live key, choose New website and the correct stock branch to isolate the site. Shared business access uses the default branch and shares unbound API orders. A replacement key must reuse the existing website. Check access before revoking the original pair. Revocation takes effect on the next request. Disconnection suspends attached keys. Treat the publishable key as public and keep the secret in the website backend.
5. Under Connected stores, review the active catalog, allowed products, stock buffer and price rule. A blank selection of specific products publishes none. All products includes future eligible items. The selection editor supports up to 5,000 active products. A save that conflicts with another session requires a fresh review. Excluding an existing Woo listing changes sellable stock on sync. Remove or unpublish the remote listing separately.
6. For WooCommerce, use a dedicated REST key with read/write access, the canonical HTTPS store URL and the assigned stock location. Configure BACKEND_URL on the server with an externally reachable HTTPS origin. Registration checks reads and creates separate order.created and order.updated subscriptions. A probe without a signature cannot unlock exports. Check the callback log and send a controlled signed order before opening checkout. An unmapped test order needs review. Links from before 0233 are not silently enrolled in the new verification workflow.
7. Run the initial export manually. New products require active physical products, positive prices and unique SKUs. Resolve ambiguous existing Woo listings before retrying. The connector reuses its own source markers and stored links. It does not claim another seller's matching SKU. Each manual pass considers up to 100 whole products. Revisit activity and continue until every intended parent and variation has a link. Review Woo descriptions, images and variation attributes separately.
8. Stock is scheduled every five minutes. An owner may opt into recurring price updates on linked listings. Customer export is separate and off by default. Enabling it sends names, phone numbers and email addresses for customers with email, including updates to matching remote profiles. Confirm permission before enabling. Withdrawal stops future requests and cannot erase remote copies.
9. Check a single order end to end. Compare item quantities, BDT totals, stock holds, payment state, delivery and the ledger. A Woo status is insufficient proof of collection. Verify payment against the provider or COD settlement. A partial refund note or a full refund status on WooCommerce is not a transfer of funds. Check the remote order and payment account before repeating a timed-out refund.
10. For disconnection, stop remote checkout first, finish or assign outstanding orders, disconnect and verify the old Woo subscriptions have been removed. Revoke the remote REST key in WooCommerce. Reconnect with the same URL and branch to retain mappings and issue a new callback token. Reapprove customer and price exports only after verification.

## Developer contract

Use /developers for a runnable sandbox example. The backend origin is independent of the account website. The v1 contract remains available without a sunset date. Review legacy clients that rely on ignored fields, unaudited old checkout references, shared keys, stock sources or product types before migration. An older order without a request fingerprint may require manual lookup on replay. Never retry an uncertain order with a fresh reference until the earlier outcome has been checked.

V2 requires a reviewed total and a ten-minute quoteToken. See [commercial checkout and operations](INTEGRATIONS-COMMERCE.md) for online payment, split COD, per-shipment online payments and exchanges after migration 0235. Submit the same normalized cart and customer, including optional fields, with the same site key. Requote after an expiry, policy change or stock conflict and obtain buyer confirmation. The token reserves nothing. A completed checkout can be recovered using its original idempotency reference. The merchant server authenticates guest sessions and signed-in shoppers and must check ownership for every lookup and action. A key authorizes a site, not an individual buyer.

Order management is a separate opt-in permission. A cancellation releases holds only on unpaid, pending, unfulfilled orders. A return request after completed delivery or pickup creates a staff timeline entry. Staff handle physical receipt, partial acceptance, refund eligibility and payment reversal. A separate exchange request links the reviewed invoice to its POS replacement.

Outbound notifications are independent of inbound Woo order webhooks. Choose business-wide delivery for product media or restrict order events to a connected site. Verify the HMAC over the exact raw bytes, ignore test events, durably record the signed event ID and reply 2xx. Deduplicate by event ID across endpoints and retries. Version 1 includes event, data, id, timestamp, environment, test, siteId and resourceVersion. A version can be null. For older queued events the fallback identity is the delivery ID. The attempt ID, send time and replay count are diagnostic headers. Failed deliveries can be replayed from Account → Webhooks after correcting the receiver. To rotate signing secrets, verify a replacement endpoint and retire the old endpoint after pending attempts have drained.

## Operator rehearsal

* Use a restricted read connection. Run [integration-safety-review.sql](../ezPosBackend/scripts/integration-safety-review.sql) and, after migration 0233, [channel-rollout-review.sql](../ezPosBackend/scripts/channel-rollout-review.sql). Both finish with rollback. Keep the reports internal. Assign a reviewer to each site, historical order discrepancy, stale lease, unlinked sale and excess hold. Investigate offline allocations before considering any correction.
* Confirm the migration journal on each environment. Apply the normal reviewed migrations in order on a fresh database. Do not infer migration coverage from the highest number. Preserve the additive schema, operation receipts, webhook IDs and order checkpoints on application rollback.
* Enable JOBS_ENABLED only in the designated worker deployment. Order recovery, exports and outbound events run on separate 15-second ticks. Holds run every minute. A tick is a scheduling interval, not a delivery guarantee. Check oldest due work and lease expiry across worker restarts. Stock, optional price and optional customer exports share an export worker. New catalog publication requires a manual action.
* Each Woo scan overlaps the previous checkpoint by a minute and covers up to one hour at a time. A legacy store starts with an hour of lookback. A scan that fills 50 pages of 100 orders stops for review without advancing its checkpoint. Always compare historical Woo IDs against mapped sales before launch, including deleted orders, partial refunds and outages beyond the lookback.
* For an incident set the relevant EZPOS_PAUSE_KEYS, EZPOS_PAUSE_EXPORTS, EZPOS_PAUSE_CUSTOMERS or EZPOS_PAUSE_ORDERS variable on every API and worker instance. Use comma-separated business IDs or * for all. Restart those processes and verify the intended denials. Pause the external checkout too. Preserve callbacks, existing orders and the ledger. Inspect uncertain writes before retry. Restore a compatible build, reconcile by reference, confirm the backlog drains and clear the stop only for the reviewed businesses.
* Use the isolated database named ezpos_test for integration tests. The backend script channel-browser-check.mjs checks a real local Express API and the OpenAPI sandbox requests. The website script integrations.browser.cjs covers English, Bangla, narrow screens and interruptions with fixtures. Run npm run docs:storefront in ezPosBackend to regenerate the reference. Its prebuild check compares routes and scopes and checks the reference when the website is present.

## Local validation on 13 December 2026

For migration 0234, see the [commercial regression results and operational limits](INTEGRATIONS-COMMERCE.md). The following table covers the earlier rollout.

| Check | Result |
| --- | --- |
| PostgreSQL integration run | 184 passed across 19 suites, zero skipped. Includes Woo and customer mocks, business modes, subscriptions, permissions, security and load, commerce, hosted store, order ledger, fulfillment, offline work and location changes. |
| Additional runs | 34 checkout, commerce, ledger and fulfillment checks passed. After the browser origin change, all 27 storefront, security and load, webhook and entitlement checks passed. These overlap with the larger run. |
| Website | 54 tests passed. Type checking and lint of the changed integrations pages and clients passed. Local integrations, developer guide, OpenAPI download and webhooks pages returned HTTP 200. |
| Browser | The fixture run covered English and Bangla, a narrow viewport, stale state, session expiry and key handling. Chromium with real local Express and PostgreSQL verified operation receipts, key suspension, resumption and revocation, a cross-origin publishable-key catalog read and sandbox requests from the OpenAPI examples. |
| Stock and recovery | Mock Woo tests covered 501 variant links, withdrawal of customer sharing, a failed child write, stale order recovery and disconnect cleanup. The hosted catalog test traversed 20,000 products. These are functional checks, not a production throughput target. |
| Migrations and reports | A second migration pass reported up to date in the isolated database. Repeating both read-only reports surfaced intentionally negative inventory in the offline overage fixtures and a pending retry in the deliberately failing webhook fixture. No stock or payment corrections were applied. |
| Development schema | Integration migrations through 0233 are applied locally. Unrelated migrations 0226–0229 remain pending on the configured development database. No production schema was changed. |

## Release gates still open

| Area | Evidence needed before widening access |
| --- | --- |
| Inventory and jobs | Compare the local load results with production-like peak and endurance runs. Verify transaction-to-remote stock latency, process termination during remote writes, nightly findings at merchant scale, provider rate limits and dead-letter ownership. Current stock updates are periodic. |
| WooCommerce | A staging WordPress shop with public callbacks, both subscriptions, actual variation and media read-back, deliberate permission failure, credential rotation and remote cleanup. Review legacy sites and large or conflicting catalogs individually. |
| Commercial website | A merchant storefront must implement buyer authentication, cart and return UI. Check the owner’s tax, delivery and promotion settings, shipment routing, SSLCommerz callback and staff exchange workflow in staging. Split checkout supports COD and per-invoice prepayment. Live gateway settlement needs separate verification. |
| Finance | Verify provider confirmation, late callbacks, COD collection and partial or full reversal against real test-provider statements. Never post money from a status label alone. |
| Operations | Validate production migration order, shadow comparison, rollback, responsible on-call contacts and alert delivery. Record actual latency targets, incident thresholds, pilot site IDs and an observation window. |
| Merchant experience | Complete keyboard, screen-reader and device checks, English and Bangla participant sessions and channel-specific release sign-off. No merchant or provider results are implied by the local fixtures. |
