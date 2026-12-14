# Online store Phase 3 | Inventory, payments and fulfillment

13 December 2026 · Local implementation and verification · Phase 4 on hold

## Decision

The local changes address AUD-04, core AUD-08 and the Phase 0 case where hosted payment orders outlived their reservations. The automated checks support a **supervised pilot after provider and staff acceptance checks**. Live funds, courier operations and physical devices remain unverified. No production deployment was performed.

## Merchant and staff workflow

| Area | Behavior and decision |
| --- | --- |
| Merchant settings | In Account → Online Store, enable pickup in store settings. Under payment settings, choose COD acceptance, save the deadline and pickup details, and enable cash at pickup explicitly. The merchant form supports English and Bangla. Existing stores retain automatic COD. |
| Automatic COD | Checkout confirms through the existing FIFO transaction. Physical inventory decreases immediately. The order stays unpaid until collection. |
| Manual COD | Submission holds inventory. Assign an employee in POS Online Orders. Confirm before the deadline or reject with a reason. The default is 30 minutes, configurable from 5 to 1,440. The job sends an in-app reminder within the last 10 minutes, once per assignment. No SMS or email delivery was added. |
| Conditional COD | Manual confirmation applies when the server-calculated order total including delivery meets or exceeds the configured threshold. Smaller orders use automatic acceptance. |
| Pickup | Use the existing eligible default branch. Configure hours, instructions, preparation time and hold periods. Defaults are 30 minutes preparation, 24 hours from submission and 48 hours from marking ready. The ready deadline replaces the initial deadline. Collection requires the existing pickup code and branch checks. |
| Inventory | POS order details show physical stock, held stock and eligible available units by variant and accessible branch. Expired or otherwise ineligible batches can make availability lower than physical minus held. Fractional component bundles are excluded from hosted checkout because reservations use whole units. |
| Fulfillment and returns | Pending COD cannot be dispatched or marked paid to bypass confirmation. Once confirmed, use the existing return and refund process with an explicit disposition. Hosted sales are protected from generic voiding. A damaged return does not increase sellable stock. |

## What changed underneath

- **Orders and inventory** — Reused sales, order events, inventory reservations, stock counters, FIFO, batch eligibility, component demand and POS hold services. Confirmation checks live reservations and groups component demand. Order locks precede reservation changes. Confirmation, release and payment retries use the existing transactional paths.
- **Offline reconciliation** — A regression test exposed a negative-stock override that could take a held unit. The sales service now rejects that collision with ONLINE_STOCK_HELD. Offline sync routes it to the existing allocation conflict workflow. Preserve the online hold. Check whether goods or money changed hands at the counter, reconcile actual stock and payment, then resolve the conflict through sync. Never create a second sale merely to clear a retry.
- **Payment expiry** — The existing commerce sweep cancels unpaid hosted orders when the 30-minute gateway deadline passes or holds disappear or expire. It releases remaining reservations and closes pending payment sessions. Paid inconsistencies are retained for review. Keep the commerce and pickup jobs running.
- **Gateway** — Redirect and IPN use the shared verification service. The browser return is scoped to the storefront. Provider transaction, currency and amount validation precede posting. A successful hosted capture links the existing payment row to a captured payment intent for original-tender refunds. Hosted SSLCommerz posting and settlement matching use the clearing path. No second receipt is created.
- **Late capture** — A verified payment after cancellation or a failed stock confirmation is preserved for review without fulfilling the order. Finance must reconcile the provider transaction, complete any external refund and record the verified reference. Recording the reference does not transfer funds or independently verify the bank receipt.
- **Access** — The operations list uses accessible branches across storefronts. Assignment, confirmation and cancellation check branch access. Exception actions require order viewing, payment and return permissions. Notes and outcomes are retained in the order timeline.

## POS exception procedure

Open Online Orders → Storefront actions. The panel polls every 30 seconds and returns up to 250 rows. Review the order and invoice before acting. Escalation records a note and leaves the discrepancy open.

| Signal | Staff action |
| --- | --- |
| Awaiting confirmation | Assign, contact the customer and confirm or reject before expiry. |
| Stale hold | Check order history and the expiry job. Escalate a persistent missing or expired hold. |
| Paid but unconfirmed | Compare the provider receipt and inventory. Escalate without collecting again. |
| Captured after release | Match the bank reference and arrange the external refund. Record its verified receipt once. |
| Expired pickup | Confirm release, contact the customer as needed and acknowledge the expiry. |
| Failed reversal | Check allocations needing review or pending for over a day. Reconcile the original tender before a retry. |
| Totals disagree | Compare item totals, delivery, payments and outstanding balance. This check covers completed orders without refunds. Escalate differences for correction. |

## Verification evidence

[Selected test output](ONLINE-STORE-PHASE-3-TESTS.txt) contains the runner summaries and individual backend cases. The database tests used isolated PostgreSQL, mock payments and console email. The temporary server was shut down after testing.

| Check | Result |
| --- | --- |
| Backend integration | 123 of 123 passed across 13 suites with zero skips. The final storefront, fulfillment and ledger rerun passed 41 of 41, including 40 repeated tests and one extra case. Total 124 distinct backend tests. |
| Merchant website | 43 of 43 passed across seven files. |
| Customer storefront | 16 of 16 passed across six files. |
| POS targeted | 20 existing online order and finance tests plus two new exception permission and receipt tests passed. |
| Static checks | TypeScript passed for the backend, merchant website, storefront and POS application project. Git diff whitespace check passed. |
| Combined | 205 distinct passing tests. The broader run preceded the final branch and clearing adjustments. The focused rerun covered the affected backend suites. |

### What the tests established

1. A one-unit connected POS and storefront race produced exactly one completed sale and zero stock. An offline service call with negative stock allowed could not consume a held unit. Existing bundle races, component returns and offline replay cases also passed.
2. Manual confirmation retries consumed stock once. Rejection and repeated expiry released holds. A threshold boundary, reminder deduplication, pre-acceptance processing and payment guards were exercised.
3. Concurrent late captures produced one review event, no sale payment and no inventory change. Repeating recorded resolution was rejected. Repeated successful capture and damaged refund produced one completed allocation with a mock provider reference.
4. A two-hour pickup hold changed to three hours at ready. Two expiry sweeps left all 12 units available with zero held. Acknowledgement closed the exception. A synthetic short balance remained visible after escalation. A synthetic review-required allocation surfaced in the queue.
5. Existing tests exercised pickup code collection, courier events, partial and full returns, COD settlement, ledger entries and refund reversals. These shared-service regressions supplement the hosted scenarios.

## Database and rollout

Applied 0216_storefront_deadlines and 0217_hosted_refund_source to local PostgreSQL only. The migration journal increased from 216 to 218. All 57 existing sales and the aggregate final total were unchanged. This database had zero attributed hosted sales and zero pending custom storefront orders, so it offered no live backfill sample. Migration 0216 derives pending gateway deadlines from reservation expiry or payment creation plus 30 minutes. Migration 0217 extends the existing intent constraint for linked hosted captures.

Before deploying elsewhere, back up the database, review pending hosted orders and deadlines, migrate before activating the new clients and workers, then check the first sweep. To pause rollout, disable new intake for affected methods, reconcile open holds and captures, and retain payment history. Avoid rolling back the intent constraint while hosted capture rows exist.

## Pilot gates and limitations

- Run a signed-in merchant and restricted staff walkthrough on desktop and mobile, including a second branch, assignment, pickup, rejection, delivery and returns. Automated component and API tests do not establish browser usability or all role combinations.
- Verify SSLCommerz in the merchant sandbox, including delayed IPN, bank transaction identifiers, clearing account, settlement import, processor fee and original-tender refund. No live charge, refund, payout or courier booking was made. A rejected provider amount must be investigated against the provider report.
- Repeat the last-unit race using actual connected and disconnected devices, then verify the sync conflict on reconnect. The new hold conflict was exercised at the sales service boundary. Existing offline replay tests ran separately.
- Keep pickup on the eligible default branch. Selectable pickup branches remain gated by the plan. The queue is capped at 250 rows and needs pagination before high-volume rollout.
- Name one daily reconciliation owner. Compare physical and held units, FIFO movements, payments, COD due, refunds, gateway clearing and open exceptions at close. Pause expansion on unexplained differences, duplicated movements or unresolved captures.

Phase 4 has not started.
