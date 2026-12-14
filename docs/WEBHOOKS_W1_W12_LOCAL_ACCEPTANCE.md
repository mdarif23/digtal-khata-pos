# Webhooks W1–W12 · local acceptance report

14 December 2026 · ezPos · local development

## Decision

The local PostgreSQL application database now has webhook migrations 0236 through 0240. The initial W1–W12 implementation was tested on disposable databases. A subsequent local migration run backed up the application database first, restored the archive into a private loopback cluster and rehearsed all five changes there. The migration runner applied those same changes to the application database in one transaction with the Drizzle advisory lock. The journal matches all five file hashes. At that checkpoint, four unrelated migrations, 0226 through 0229, remained pending. The [subsequent cross-module audit](FINAL_CROSS_MODULE_AUDIT.md) applied all four and corrective migration 0241. The local journal now has 242 entries and zero pending migrations. Business, user, stock and sale counts and the sales total matched before and after the change.

Keep external rollout on hold pending the checks below. All testing stayed local.

## Dashboard end-to-end verification after migration

The actual Next.js sign-in and account pages ran in Chromium. The browser routed API calls to an isolated instance of the application backend connected to the migrated backup copy. All test writes used a new QA account on that copy. A private loopback HTTPS receiver checked both signatures and supplied signed confirmation. Controlled worker sweeps exercised retry scheduling without waiting for production intervals. The normal local app served both portal pages, rejected unauthenticated webhook access and reported a recent delivery heartbeat.

- Completed guided setup, pending test cancellation, physical-only pause, explicit resume, signed test and activation.
- Created a storefront order, returned HTTP 503 on five attempts, inspected the delivery, filtered by status and event ID and replayed successfully. The event ID remained stable and the order count remained one.
- Checked metrics, saved weekly summary preferences, read the replay and preference audit entries, edited settings, paused and resumed delivery, promoted a new key, verified overlap and retired the old key.
- Checked the mobile layout, integrations summary, archive history and developer simulator. Fixed the transient empty filter result and same-second refresh issue. The one-time key panel now receives focus for keyboard users.
- The regression harness lives in ezPosBackend/scripts/webhook-browser-e2e.mjs. Use a disposable migrated database named wh_rehearsal on 127.0.0.1 with an empty pending queue, jobs off, mock payments, email disabled, private test secrets and a test-only certificate trusted by the Node process. Start the website at localhost port 3001 and run the harness via node --import tsx from ezPosBackend. Never run it on an application database.

## Merchant guide

- Use **Account → Webhooks** to notify another system about changes. For ordinary WooCommerce imports and stock exports, connect the store once under **Account → Integrations**. No second webhook is needed. A website calls the Storefront API to place orders and receives outbound notifications at its own server.
- An online-capable business mode and the advanced webhooks entitlement are required to configure or send. Review impact before going physical-only. Active and verifying endpoints pause. Queued work is cancelled. Work already received by a remote system cannot be recalled. Resume each endpoint explicitly after returning online.
- Ask your developer for a public HTTPS URL without embedded credentials, query string, redirects or a fragment. Pick the smallest appropriate scope. Test environments are sample-only. For real notifications create a live endpoint, which still starts in verification.
- Pick a purpose, review the recommended events and save the signing key in a server-side secret store. The dashboard shows it once. Give the developer the [receiver guide](http://localhost:3001/developers/webhooks). Send a test, check the confirmation, then activate. A response code alone does not prove possession of the key.
- Use **Delivery history** to check event ID, attempts and the next retry. On repeated 401 errors check the receiver clock, key and raw bytes. Check the URL for a 404. For 429 or 503 let the receiver recover. Review failed IDs before replaying. The receiver must deduplicate. A replay calls the receiver again and never re-runs an ezPos sale or refund.
- To change a URL, scope or environment, add a replacement, verify it and move traffic before archiving the old endpoint. Allow for an extra slot or arrange a maintenance window at quota. Old deliveries cannot be redirected. Removing a subscription cancels its queued events. Paused periods have no automatic backfill.
- Generate a replacement signing key, install it, confirm a sample using the next signature and promote it. The previous signature is available for the configured overlap of up to 72 hours. Retire it early if needed. Unused staged keys expire after seven days. Emergency replacement cancels queued events and requires fresh verification. Never email signing keys.
- Open performance and alerts to configure the owner failure threshold and daily or weekly summaries. Email is optional and requires a verified owner address and an operational mail provider. If the worker heartbeat is stale, check the jobs process even if the receiver is healthy.

## What changed

| Phase | Implementation and local evidence |
| --- | --- |
| W1 | Reproduced failures in bad-key isolation and sample selection. Archive preserves history, cancels queued requests and clears key material. Stable event IDs and signed send times distinguish occurrence from retry. |
| W2 | PostgreSQL journal, per-destination uniqueness, per-attempt history, leases, stale-worker checks, parallel lanes and heartbeat. Two concurrent sweeps, interrupted attempts and rollback are covered. |
| W3 | Dedicated view, create, edit, history, test, replay, rotate, archive and audit permissions. Existing roles require explicit grants. Assigned sites include routed and historical branches. Direct-ID and list checks cover restricted staff and foreign businesses. |
| W4 | 47 catalog topics with English and Bangla labels. Transactional order publishers and PostgreSQL triggers cover inventory, payments, fulfillment, refunds, products, customers and integrations. Samples reached the loopback receiver for every topic. Live producers were exercised for a subset. |
| W5 | Searchable endpoint list, last-day live metrics, plan usage, health, archive and event catalog. Refresh on pending activity, error recovery and tenant changes. |
| W6 | Guided purpose, destination, scope, recommendations, one-time key, test confirmation and explicit activation. Revision checks protect settings. URL changes use distinct endpoints. |
| W7 | Cursor history, filters, sanitized detail, attempt timings, guidance, cancellation and replay. Bulk recovery checks up to 50 IDs and replay generations in one transaction. |
| W8 | Pinned destination lookup, HTTPS, bounded headers and ignored response body, timeouts, per-endpoint throttle, key overlap, revocation, audit events and retention. V1 signing remains available. |
| W9 | Shared catalog generator, JSON examples and schema, OpenAPI and AsyncAPI downloads, interactive simulations and receiver starters. Guide sections share one page. |
| W10 | Period metrics, per-event volume, p95, queue age, worker warning, owner notifications, incident grouping, optional email and nightly journal integrity review. |
| W11 | Integrations summary and review link. Source channel and site IDs, WooCommerce COD and refund assertions, stock and fulfillment checks. |
| W12 | Isolated migration, integration, browser, recovery and load testing. Results below. |

## Local evidence

- 274 passed, no failures or skips across 23 selected integration files on a freshly migrated database. Included tenant and role isolation, cross-mode LAN recovery, plans, payments, backups, stock, WooCommerce, storefronts, fulfillment, exchanges, orders and webhook delivery. The standalone 34-test fault and permissions run and the final 40-test storefront and webhook rerun overlap with this total.
- 388 backend unit tests passed. The opt-in cloud media contract was skipped. All 54 website tests passed. Both applications passed TypeScript checks and the changed website components passed targeted lint.
- Chromium and axe-core passed the English empty, destination, active endpoint, desktop catalog, Bangla endpoint and explorer views. Fixed a non-focusable scrollable panel found by the first explorer scan. Also exercised 360-pixel width, long destinations, expired sessions, restricted staff, tenant switching, one-time secret dismissal, sample testing and activation. The integrations browser suite passed in both languages.
- All 47 sample topics reached a local HTTP listener. A lost acknowledgment, a 10-second timeout, retry, expired lease, key failure, duplicate replay request and rollback were exercised. Sample delivery checks do not prove every live business transition.
- Signature, test confirmation, duplicate insertion, invalid signature and repeat worker runs passed with the Node, Express, Next.js handler, PHP and Python examples. The Laravel adapter passed PHP syntax validation. Its shared PHP verifier was exercised separately. A full Laravel runtime was not run.
- Migration replay, catalog consistency and PostgreSQL restore passed. Browser tests used controlled responses. Provider communications stayed local.

## Load and recovery

Measured on this Windows development machine with PostgreSQL 18. Other tests were running. Use these figures only as a local baseline.

| Scenario | Observed |
| --- | --- |
| Database fixture | 100 businesses, 1,000 endpoints, 100,000 distinct synthetic event and delivery records in 18.493 s |
| Payload mix | 50,000 order-shaped and 50,000 inventory-shaped records. This did not execute 100,000 retail operations. |
| Failed state | 10,000 simulated failures seeded in SQL, 1,000 selected for replay, 9,000 intentionally left failed |
| Recovery | 1,000 replay-controller requests in 3.269 s. Middleware authorization tested separately. |
| Worker delivery | 10 concurrent sweep callers, 10 rounds. 1,000 signed loopback requests in 14.140 s, zero pending at measurement, zero duplicate event IDs or invalid signatures |
| Attempt elapsed time | p50 185 ms, p95 313 ms, p99 351 ms, including database work |
| Receiver | Separate delayed loopback probe peaked at 125 concurrent requests. Fast signed receiver peaked at 1 observed simultaneous handler. |
| Memory | Load process peak RSS 277,692 KiB. PostgreSQL, other tests and browser memory excluded. |
| PostgreSQL restore | 241 migration records, 100,477 event records, 100,048 deliveries, 1,047 attempts, 24 archived endpoints and one deliberately pending event matched source. Repeat migration was clean. An isolated receiver verified the recovered encrypted key and accepted the pending event. |

## Operating and recovery notes

1. Keep the application and outbound scheduler stopped during a future maintenance migration. Preserve a database snapshot and the matching integration encryption key separately. Restore to a network-isolated database first. A business export omits signing credentials and cannot replace a full system backup.
2. Apply the existing backend migration runner in order through 0236–0240. The first migration backfills event IDs, adds a unique index and installs triggers. Measure lock time on a representative copy. Keep the existing key, role assignments and active subscribers. New grants should be limited to appropriate users.
3. Check the migrations, owner and assigned-staff views, pending counts, worker heartbeat and a known receiver with samples. Enable jobs only with the correct target environment and expected destinations. Monitor retries, aged leases, failures, provider state and database latency.
4. If rollback is required, stop writers and workers, preserve post-migration event and business records and reconcile them before restoring a matching database and application version. Old workers may mishandle verifying endpoints, archived records or rotated secrets. Never point an old binary at partially migrated data. Do not replay a restored database against real receivers until event IDs have been reconciled.
5. Payloads are redacted after 30 days for non-pending rows. Completed attempts expire after 90 days. Detailed history defaults to 365 days. WEBHOOK_PAYLOAD_DAYS, WEBHOOK_ATTEMPT_DAYS and WEBHOOK_HISTORY_DAYS control these jobs. Pending events are retained. Redacted events cannot be replayed. General audit records follow the existing audit policy. The application does not delete financial audit records as part of webhook cleanup.

## Repeat locally

Use an isolated ezpos_test database with generated test credentials, local providers and no real destinations. Run the integration harness with INTEGRATION_TESTS=1, NODE_ENV=test, a test-only DATABASE_URL and a disposable INTEGRATION_ENCRYPTION_KEY. Use the same key for a dump and restore drill. Do not set these flags on a normal application instance.

- From ezPosBackend run node scripts/migrate.mjs and node --import tsx scripts/seed-plans.ts. Run node --import tsx --test --test-concurrency=1 --test-force-exit src/test/webhooks.integration.test.ts. This suite clears existing test delivery rows.
- Run node --import tsx scripts/webhook-docs.ts --check and node scripts/test-webhook-examples.mjs with Node, PHP including PDO SQLite and Python available. PYTHON may specify the interpreter path. The generator without --check refreshes the site catalog and JSON files from the backend.
- From ezPosWebsite run node webhooks.browser.cjs and node integrations.browser.cjs with the workspace Puppeteer browser and axe-core installed. Run the website tests, TypeScript and targeted lint separately.
- For a fresh disposable load lab only, run scripts/webhook-load.mjs via node --import tsx after the webhook suite. Set WEBHOOK_LOAD_LAB to disposable and WEBHOOK_LAB_ID to a new private 32-character lowercase hex identifier, with no unrelated pending queue. Snapshot after loading. Restore only to a separate ezpos_restore database. Run the same command with --restore using the lab's original key and identifier. That command redirects the synthetic pending event to a newly started loopback receiver.

## Remaining validation and limits

- Verify real HTTPS, proxy behavior, DNS and certificate changes, sender reputation, real owner email delivery, live WooCommerce and gateway callbacks in an authorized environment. Validate egress policy and key recovery with the deployment operator. No external environments were changed.
- Test the final merchant flow with actual users and assistive technology. The local Chromium harness uses fixture accounts and controlled responses. It does not prove end-to-end behavior on every browser or screen reader. Technical event names and some provider and server messages remain English.
- A journal scan can find a delivery missing its journal row, failed replays, duplicates, expired leases and stale work. It cannot reconstruct an event that was never emitted or guarantee financial completeness. Reconcile against source data before backfill. The scheduler cannot report its own complete outage while stopped. Use independent process monitoring.
- Retries are at least once. Receivers must verify raw bytes before parsing and store event IDs durably. The test confirmation proves key possession. It cannot establish legal domain ownership. PHP and Python starters implement single-key verification. Use the Node example for the dual-key sequence.
- Load fixtures measure event storage and recovery. Real checkout contention, sustained provider outages, a full live-source matrix, infrastructure failover and production capacity are separate acceptance work.
