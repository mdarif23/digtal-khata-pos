# Phase 0 integration safeguards

## Release scope

Phase 0 adds safeguards in Account > Integrations, the public Storefront API and the WooCommerce connector. An isolated PostgreSQL database and a local HTTP store exercise the implementation. Production use requires an operator review for each affected merchant. Keep the broader Woo rollout and new automatic exports on hold.

## Before deploying

1. Assign an incident lead, a merchant support owner and a finance reviewer. Record the deployment revision, API and worker instances, scheduler owner, actual job interval, participating business IDs and the cutoff time. Check the deployed configuration separately from repository defaults.
2. Run [integration-safety-review.sql](../ezPosBackend/scripts/integration-safety-review.sql) with a restricted database connection. The report runs in a read-only transaction and can run before or after migration 0230. Keep its internal IDs in the operational record. Do not paste buyer data, keys, raw logs or provider payloads into tickets.
3. Review legacy test labels as live credentials. Identify key consumers before rotation. The report flags historical Woo payment entries for comparison against actual gateway references or courier collections. No automatic correction is safe. Record reviewer, evidence, discrepancy, resolution and any authorized adjustment against each affected invoice. Preserve the original journal.
4. Compare Woo order exports by store, remote ID, amount and currency with local orders and mappings. Compare actual sellable units and prices to remote listings. A timestamp alone cannot prove convergence. Check active, paused, error and disconnected links. Review remote REST keys, webhook configuration, missing simple variant mappings, prior profile transfers and old queued work. The local report cannot identify orders that only exist in Woo.
5. Back up the database and rehearse a compatible restore. Pause affected remote checkouts if order intake cannot be guaranteed. Stop old workers and drain writes before the switch. Apply migration 0230 using the backend migration runner. Deploy matching API, workers and website together. Check that no previous worker is running. An old worker can still use the legacy sharing flag.
6. Re-run the review, then check one controlled order, one cancellation, one confirmed collection and the actual branch stock. Validate receipt handling and all stop controls in staging. Obtain merchant, finance and operations approval before enabling more stores.

## Emergency controls

Set these environment variables on all API and worker instances. Each accepts a comma-separated list of business IDs or `*` for all businesses. An empty value leaves that control inactive. Restart affected instances after configuration changes. A request already sent to Woo may finish. Record the cutoff and compare the remote result before retrying.

| Setting | Effect |
|---|---|
| EZPOS_PAUSE_KEYS | Stops new API key issuance. Existing access and revocation are separate. |
| EZPOS_PAUSE_EXPORTS | Stops new Woo catalog, price, stock and customer requests. Existing order operations remain available. |
| EZPOS_PAUSE_CUSTOMERS | Stops customer profile requests, including a write following an email lookup. |
| EZPOS_PAUSE_ORDERS | Stops Storefront API order submissions and new Woo imports. Existing Woo order updates and order lookup remain available. Review retry jobs and reconcile missed orders before resuming. |

These controls do not stop a remote Woo checkout or an ezPos hosted storefront. Coordinate Woo checkout with the store operator. Use the [hosted store operations guide](ONLINE-STORE-OPERATIONS.md) for hosted sites. Preserve authorized callbacks, existing order access, refund processing and POS operations.

## Merchant impact

- Newly issued keys are live. Key creation requires online mode, a permitted plan, storefront management authority and an explicit live-data acknowledgment. Older key labels do not isolate data. Existing clients that issue keys must update their request as described in the [API guide](STOREFRONT_API_GUIDE.md). A publishable key receives only granted catalog and inventory scopes. Order lookup is restricted to custom API orders in the applicable integration context. Standalone keys still share a business context pending dedicated site identities.
- Connecting a store requires storefront management permission. It does not queue product export. Check existing products and mappings before manual publication. A manual run selects up to 100 complete parent products and can update linked prices. Avoid repeat publication when a remote creation is uncertain. A registration error leaves an inactive link. Check permissions and remote webhooks before disconnecting and reconnecting. Retire remote credentials separately.
- Legacy queued product jobs are cancelled for review, including old item retries. A manual retry must follow a remote comparison. New simple items get a stock link. Existing ambiguous or absent mappings need review. There is no automatic historical relinking.
- Customer profile exports are off by default. A historical true flag alone no longer sends profiles. No self-service approval flow ships in this phase. Keep profiles off until an authorized sharing policy covers the destination and eligible directory. A guest checkout contact is separate from profile sharing.
- Woo Processing and Completed leave unverified orders pending and unpaid. Check the synchronization log for payment_review and order_review. Staff must verify the actual gateway receipt or COD collection before recording money. Do not ask a prepaid buyer to pay again. If a hold expires, recheck stock before fulfillment. A late refund requires independent financial and stock review.
- New Woo links separate the callback identifier from the signing secret. Legacy callbacks remain compatible. Plan coordinated credential rotation for existing links. Review access to historical logs, which can contain sensitive error details. Never redistribute raw entries.

## Stop and recovery

If an unexplained payment, stock, identity or privacy difference appears, pause the affected workflow and contact its owner. Retain receipts and job history. Do not downgrade to a worker that infers payment from order status or exports unapproved profiles. Leave the additive migration in place. Keep affected functions paused while restoring a compatible version. Reconcile post-cutoff changes and reopen one site only after the original failure scenario passes and all unexplained differences are resolved.

## Local verification

Use a dedicated temporary PostgreSQL instance with database name **ezpos_test**. Never point the integration harness at a merchant database. Apply migrations, provision a synthetic plan with the required features and use local test credentials and mock providers. The test suites guard on INTEGRATION_TESTS=1 and the database name. Record the version, suite results and any exclusions.

Target the backend suites for woocommerce, customerSync, integrationEntitlements, storefront, unifiedOrders, webhooks, businessOperations, commerce, jobs, securityLoad and storefrontPlatform. Run the website tests and type checks for both applications. In a browser, verify an expired session, a successful retry, a rejected unacknowledged live key, switching businesses and cancelling the Woo form. Keep external payments, production reconciliation and live release approvals as separate evidence.

## Verification record · 13 December 2026

The local implementation started from revision 0cd78878. All test businesses, Woo responses and order records were synthetic. PostgreSQL 18 ran on a separate local port. No production release was performed.

| Check | Result |
|---|---|
| Eleven backend integration suites listed above | 100 passed, zero skipped. Includes hosted storefront, webhooks, order management and concurrency. |
| Final rerun of Woo, customer sync, API, entitlement, unified order and business operations suites | 36 passed, zero skipped. Includes legacy callback routing, failed stock writes, and 501 distinct stock updates. This is a rerun, not an additional 36 unique tests. |
| Website tests | 53 passed in nine files. |
| Website and backend TypeScript, targeted website lint and Git whitespace check | Passed. |
| Headless Chromium with bundled Integrations component and simulated responses | Failed-session lockout, retry, acknowledgment before live key creation, business-switch isolation and Woo form cancellation passed. |
| Operator report | Ran on the disposable database and on the configured local database in read-only mode. No active keys, connected integrations, suspect Woo payments or missing mappings were found in the local application database. |
| Migration | Applied and verified 0230 on the test database and separately on the local application database. Existing pending migrations 0226–0229 were left untouched locally. No business rows or historical payments were changed there. |

The local review cannot establish the state of production. Real Woo registration, provider settlement evidence, support assignments, historical merchant comparisons and incident recovery sign-off remain release checks. Full onboarding, an isolated API sandbox, per-site customer selection and automated recovery from missed Woo notifications remain in later phases.
