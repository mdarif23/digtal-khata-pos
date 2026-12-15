# Final cross-module audit

14 December 2026 · ezPos · local development

**Local result — passed with five defects corrected.** PostgreSQL 18.6 on localhost now has all 242 project migrations. No pending migration remains. No external deployment, live transaction or merchant store connection was made.

## Database and recovery

The audit began with four gaps in the local migration journal. The first backup was a full custom-format PostgreSQL dump made before any change. Its archive listing was checked and it was restored to a separate loopback cluster. The rehearsal and application database used the same migration files. The application changes ran under the Drizzle advisory lock, first as one transaction for the four gaps, then separately for the corrective migration after another backup.

| Migration | Change | Evidence |
| --- | --- | --- |
| 0226 | Catalog search and business pagination | Three trigram indexes and one business and ID index |
| 0227 | Receipt payment lookup | Business, sale and payment ID index |
| 0228 | Invoice and purchase history search | Two trigram indexes |
| 0229 | Default time for new payment rows | UTC default verified under Asia/Dhaka and America/New_York using temporary rows |
| 0241 | Store inventory event routing and reservation changes | Shared eligibility function and enabled counter card and transfer triggers |

All seven new indexes were valid. Rehearsal query plans with sequential scans disabled showed the indexes were usable. That check establishes no latency or throughput guarantee. Existing payment dates were unchanged. The five newly applied file hashes matched the journal. Fifteen older raw hash differences matched after line-ending normalization. Historical migrations and their journal records were left intact.

Row fingerprints agreed across the original data, restored copy and migration checks for businesses, users, products, variants, inventory stock, sales, sale items, sale payments, sale refunds, purchases, integrations, webhook endpoints and deliveries. Control totals stayed at 35 businesses, 37 users, 57 sales totaling 9,026.80 and 38 inventory stock rows. There were no configured integrations, endpoints or deliveries in the application database. Tests used isolated fixtures, including the browser run on the migrated restore.

Both archives are in the private local backup folder `ezPosMain-pre-0226-0229-20261214-0dc102f8` outside the repository. The second archive has a verified listing and checksum. The first archive was also restored.

| Restore point | File | SHA-256 |
| --- | --- | --- |
| Before the four outstanding migrations | `ezPosMain.dump` | `83D2D9BEE4CEE49060C9F2630341D64BE3ED1DDDAA735E0626D279014EC20215` |
| After 0229 and before the audit correction | `ezPosMain-before-0241.dump` | `39610D878581367D2CBC8E1D0B09E218E7A272A4C9C3786015886A16BA4C2A3E` |

For recovery, verify the matching checksum and restore into an empty isolated database first. Compare the migration journal and business totals before switching applications. Preserve any writes since the backup. A restore replaces later data. Both temporary PostgreSQL test databases and the rehearsal copy were dropped and the two private clusters stopped after testing.

## Reproduced defects and regression results

Each defect was reproduced with a failing integration test. All five cases passed after correction.

| Merchant impact | Correction and observed result |
| --- | --- |
| Split fulfillment missed inventory changes at a second assigned branch | Publication and delivery use the same store, branch and catalog checks. A POS sale from ten units with one buffered unit reported eight available. The second assigned branch reported six of seven. An unassigned branch sent no event. |
| A failed delivery could retry a product removed from the store | Dispatch rechecks the current catalog even when a retry already has a saved payload. The retry after HTTP 503 was cancelled without sending the removed product. |
| Changing the warehouse could leave an old stock job cycling through expired leases | The worker cancels obsolete jobs under their current lease and handles availability errors through the retry policy. The warehouse-change case reached a terminal state. |
| Counter card reservations and stock transfer holds did not notify online stores | New triggers publish reservation changes. Observed available units went from 9 to 7 to 9 to 6 to 9 through the two holds and releases. |
| Nightly store reconciliation reported failed samples and archived endpoints as live issues | The reconciliation query checks business and store ownership and excludes test deliveries, non-live endpoints and archived endpoints. Only the genuine live failure remained. |

The corrective migration is [0241](../ezPosBackend/drizzle/0241_webhook_stock_scope.sql). It must be present for the updated [delivery worker](../ezPosBackend/src/modules/webhooks/webhookDelivery.service.ts). The other change is in [nightly reconciliation](../ezPosBackend/src/modules/integrations/nightly.ts). Regression coverage lives in the [webhook](../ezPosBackend/src/test/webhooks.integration.test.ts) and [storefront](../ezPosBackend/src/test/storefront.integration.test.ts) suites.

## Cross-module acceptance

| Workflow | Checks performed |
| --- | --- |
| Business modes and permissions | Physical-only pause and return to online operation, activation checks, role restrictions, tenant isolation, location limits and account switching |
| POS, inventory and notifications | Last-unit competition between POS and hosted checkout, branch isolation, stock holds, transfers, counts, low-stock and out-of-stock alerts, receipt and sales reporting |
| Commercial website API | Catalog and quote behavior, idempotent ordering, split cash-on-delivery checkout, independent shipment cancellation and inventory release |
| Payments and exchanges | Simulated SSLCommerz validation, merchant binding, refunds and reconciliation. Paid and payment-success events appeared once each after validation. A damaged exchange was rejected, resubmitted and completed once without restocking. |
| WooCommerce | Disposable WordPress 7.2 and WooCommerce 11.3.2 with SQLite and real REST controllers. Covered product variations, lost response recovery, stock, repeat order notifications, cancellation and refund. Transport was local and controlled. |
| Webhooks and website | Chromium sign-in, guided setup, signed sample, five failed attempts, replay with the same event ID and one sale, filters, statistics, audit history, pause and resume, signing-key transition, archive, mobile layout, integrations dashboard and developer explorer |

## Test evidence

The runs overlap. Counts should be read separately. The focused rerun followed the final reconciliation fix.

| Run | Result |
| --- | --- |
| Core backend integrations, 22 suites | 255 passed |
| Supplemental backend integration run | 144 passed |
| Final commerce, fulfillment, storefront, unified orders, WooCommerce and webhook rerun | 88 passed |
| WooCommerce with local WordPress enabled | 18 passed |
| Backend unit tests | 388 passed, one optional cloud storage contract skipped |
| Website tests | 54 passed in nine files |
| Backend and website TypeScript, targeted website lint | Passed |
| Restored-copy browser workflow | Passed |
| Website browser fixtures and automated accessibility scans | English and Bangla, desktop and mobile, expired session and restricted access passed. Six scanned states returned no reported violations or review items. |

## Boundaries

Local acceptance covers the workflows above. It leaves live payment settlement, public HTTPS callbacks, real merchant plugin combinations, external email and cloud storage, production capacity, failover and manual assistive technology testing unverified. The delivery model permits retries. Receivers still need durable event deduplication. The [webhook acceptance report](WEBHOOKS_W1_W12_LOCAL_ACCEPTANCE.md) contains the earlier recovery exercises and remaining operating checks.
