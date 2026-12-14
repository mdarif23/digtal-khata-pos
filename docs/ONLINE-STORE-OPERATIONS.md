# Hosted store operations and release guide

13 December 2026 · Applies to migration 0221 and the Phase 8 application versions

## Release authority

The Release Manager records the business, stores, branches, allowed methods, deployment revision, start time and rollback build. Assign a person and backup for each role below, a staffed contact channel and coverage hours before opening a pilot. The application routes alerts to active business owners. The owner pages the responsible role. It does not establish an on-call roster.

| Role | Responsibility |
| --- | --- |
| Incident Commander | Stop or resume new orders, set incident severity and maintain the timeline |
| Merchant Support Lead | Receive customer reports, verify order ownership, track impacted orders and communicate updates |
| Order Desk Lead | Check availability, holds, pickup, packing, courier handoff and returns |
| Finance Lead | Resolve capture, payment, reversal, tax, coupon, ledger and remittance differences |
| Platform On-call | Check workers, API, database, origin resolution, DNS, certificates and providers |
| Release Manager | Validate evidence, migration and rollback readiness, approve each cohort with Finance and Operations |

**Immediate stop conditions** include an unexplained stock or money difference, duplicate charge or stock movement, exposure of another store's data or inability to fulfill accepted orders. Pause the affected store immediately. For store isolation incidents stop all affected storefront traffic. Do not wait for the next scheduled alert. Preserve provider callbacks, POS access and reconciliation.

## Operator view

Open Account → Online Store → store → Operations. A fully authorized owner can refresh the view, inspect checkout by method and open the POS order queue. Restricted staff continue to use their permitted queue. A missing panel can reflect permissions. An unavailable panel requires investigation. Neither establishes zero incidents.

| Signal | Trigger or meaning | First action and owner |
| --- | --- | --- |
| Payment or total mismatch | Any unresolved capture against a cancelled sale, paid pending sale, overdue or disputed reversal, or inconsistent completed total without a refund | Finance Lead compares tender and bank evidence, invoice lines, coupon redemption, delivery and payments. Stop intake on an unexplained difference. |
| Overdue holds | Pending sale past deadline or missing a valid hold | Order Desk checks the live sale, inventory reservations and last sweep. Check the provider before releasing stock. |
| Dispatch | Confirmed delivery orders waiting more than 24 hours from creation | Fulfillment lead confirms branch stock, packing, pickup and courier backlog. Escalate accepted orders the store cannot supply. |
| Notices | Failed communication, unhandled notice older than 30 minutes, or handled without a sent message in the last seven days | Support checks the recipient, consent, provider, delivery record and allowed retry. Missing contact details may need no outbound action. |
| Statement exceptions | Sale-linked manual statements with a dispute, duplicate or nonzero balance | Finance compares the original reference, charge, return and payout. Check unmatched invoices separately at business level and the native courier remittance report. |
| Checkout | Three server errors or at least ten attempts with no accepted request on a method in the current and previous 23 hourly buckets | Platform checks repricing, availability, provider status and the last deployment. Disable an impaired method and verify an alternate path. |
| Analytics | Session-linked orders shown out of all hosted orders over 24 hours when enabled | Compare to a comparable period. Check tracking settings and browser consent before treating changes as a sales issue. |

Checkout attempts cover validated submissions for a published store. The cart review endpoint, malformed submissions, blocked previews and traffic that never reaches the backend are outside these counts. An accepted gateway order can be unpaid. Accepted attempts can include retries, while placed orders are distinct sales. Requotes are price changes. Check orders and payments for transaction truth. Hourly aggregates expire after 31 days. They are best-effort after the HTTP response. Avoid dashboards as the sole release control.

The existing scheduler must be enabled. With JOBS_ENABLED on, hosted and pickup deadlines and service notices run on startup and every minute. Alerts, conversions and retention run on startup and every five minutes. Each timer skips a tick while its own work is still running. The ordinary commerce sweep still checks deadlines as a fallback. Use one scheduler owner and check worker duration before scaling out. These intervals are polling targets, with no delivery guarantee. Verify a recent successful sweep, a test notification in a controlled tenant and centralized logs before opening each cohort. Review the scheduler interval and alerts daily. Owner notifications are deduplicated per store, category, recipient and service day. Keep the dashboard open during pilots and refresh during incidents. Arrange independent service monitoring for API errors, scheduler stalls, backups, database and provider availability. Watch for `storefront.metrics.write_failed`, `storefront.monitor_unavailable`, `storefront.alert_failed` and `Scheduled sweeps failed`. An offline worker cannot page its own failure.

## First response and customer support

1. Capture time with timezone, business, store, branch, order number, order state, amount, payment method and nonsecret provider reference. Verify the shopper through the existing authenticated account or the store's tracking verification. Keep personal data in the authorized case system. Never request a password, OTP, payment card number or full gateway URL.
2. Check POS Online Orders, the store filter, timeline, exception and refund queues, stock movements, sale payments and courier events. Check unattributed history separately. Do not infer a store from location or a matching phone number.
3. **Unknown checkout result** — Look up the order before recommending a retry. With an unchanged submission, a same-tab retry can reuse its key. A different device, cleared storage or changed details can create a new attempt. Never ask a customer to pay twice.
4. **Pending payment or late capture** — Verify against the gateway and order timeline. A browser redirect is insufficient. For cancelled or expired sales with a capture, Finance verifies the bank outcome and records the approved reversal or refund evidence. Do not force fulfillment or reinstall inventory holds.
5. **Changed price or promotion** — Explain the current price, dates, selected items, eligibility and shipping rule. Require the updated total to be reviewed. For a partial refund use the original POS refund allocation. Do not manually add another coupon adjustment.
6. **Return request** — Check delivered items, serials, condition and applicable policy. A request decision does not issue money or restock inventory. Complete inspection and refund through POS and verify the resulting ledger and stock movement.
7. Provide a reference, next update time and responsible team. Close only after reconciling the customer-visible status with the sale, inventory, payment and any settlement.

## Outage procedures

| Failure | Containment and recovery |
| --- | --- |
| Gateway or bank | Disable affected online payment in store settings. Keep callbacks available. Offer only a verified COD or pickup combination. Match pending and late captures to provider evidence once service returns. |
| Courier timeout | Check the provider against the existing invoice and consignment before retrying. Retry failed rows only. Do not dispatch another parcel for an ambiguous booking. Reconcile COD receivables, returns, fees and bank settlement separately. |
| Email, SMS or WhatsApp | Check provider credentials and quota through authorized administration. Review notices against communication records. Use approved support channels. Exclude opted-out or completed shoppers from reminders. Do not replay marketing messages in bulk. |
| DNS, certificate or media | Use the verified hosted address where available. Confirm TXT proof, certificate issuance and primary-domain routing. Keep a broken custom domain out of promotion. Check real object storage and image reachability before resuming. |
| Scheduler interruption | Verify the last completed run, database, logs, held orders and unavailable providers. Restore the worker. Observe the next scheduled pass and compare pending reservations, messages, refunds and claims before repeating work. Investigate ambiguous conversion claims separately. |
| Offline conflict | Preserve terminal operation IDs. Reconnect once, inspect sync conflicts and check exact branch, physical batch or serial and prior sale ID. Never bypass a reservation by entering another sale. |
| Tracking or ads outage | Disable the affected destination or switch to test mode. Check permissions, store credentials and tenant attribution. Preserve records. Never replay ambiguous events without provider evidence. |

## Deployment, recovery and cohort gates

- Record release revision and configuration. Back up the database and media, verify restoration and retain the previous compatible artifacts. Confirm the deployed scheduler's ownership, provider feature switches, consent settings and support contacts.
- Apply migrations via `node scripts/migrate.mjs` in ezPosBackend before deploying backend, worker and web applications. Confirm the journal through 0221. Check owner and restricted accounts, merchant publishing and restore, stock, tracking, guest checkout and one real supported fulfillment and payment combination per participating store.
- Start with one shop on a verified path. Follow with one two-store, two-location business, then a small category cohort. Hold serial electronics until physical serial, warranty and return evidence is complete. Observe one full settlement and return cycle for each relevant path before expanding. Keep every unverified optional provider disabled.
- During rollback, unpublish affected stores through the dashboard or disable the impaired method. Preserve accepted orders, callbacks and operational access. Allow existing in-flight requests to settle and record the cutoff. Prefer the previous application version compatible with current records. Leave additive columns, metrics, journal and historical attribution intact. Do not run destructive down migrations.
- If data recovery is unavoidable, the database lead restores into an isolated target first. Compare journal, store IDs, item quantities, batches, serial movements, active holds, stock, payment references, refunds, courier statements and ledger debits and credits. Reconcile post-backup writes before any cutover. The small local rehearsal measures neither production recovery time nor acceptable data loss.
- Resume only after the original failing scenario and isolation tests pass, unexplained differences are zero, affected shoppers have been handled and the Incident Commander, Finance Lead and Release Manager sign off.

## Sign-off record for each pilot

Record the deployment revision, business and store IDs, locations, enabled methods, named owners and backup, expected peak load, baseline and measured p95 by route, accepted and fulfilled order IDs, payment and settlement references, inspected return and refund evidence, reconciliation differences, open incidents, restore rehearsal time, next gate and signed decisions. Store sensitive evidence in the authorized operational record.
