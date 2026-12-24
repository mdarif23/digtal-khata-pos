# Step 09 · Offline financial work in a managed store

14 December 2026 · Schema 0252 · Backend, POS and ezPosLocalServer

## Release decision

Use a supervised pilot with a single branch before enabling this for production. These workflows run when the internet goes down and the local store API and database remain available. The system still needs an online preparation period. A standalone disconnected browser cannot perform these operations.

The important change from steps 02–08 is that the store can enter the actual payment amount, describe a new expense, create an order, count assigned stock or request a transfer **during an outage**. It can do so within authority allocated to the owner before the outage. Existing fixed-amount work remains available.

## What the owner can do

| Step | Supported workflow | Boundaries |
|---|---|---|
| 09.1 Customer dues | Search by customer name or invoice, allocate a ceiling, collect a full or partial amount on the LAN and print a receipt. The store shows the recorded payment and remaining invoice balance. The cloud applies the customer payment and accounting entry on reconciliation. | One use per allocated invoice. The entire document stays reserved until decision delivery. Additional payments on the same invoice require another allocation after reconciliation. The offline search covers allocated records. |
| 09.2 Expenses | Allocate a category and ceiling. The owner can enter the title, payee and actual cash expense locally, attach a receipt image and approve the record. The cloud creates the expense, payment and corresponding journal in one transaction. | One expense per allocation. The optional JPEG is stored with the immutable decision, available through the owner history. It does not satisfy mandatory documentation policies. Existing formal approval and documentation requirements continue to need the online workflow. |
| 09.3 Supplier payments | Find supplier bills, select an invoice and pay a full or partial amount with a printable voucher. The original purchase balance and supplier payment reconcile on reconnect. | Local currency and assigned purchases only. No supplier advances or unallocated bulk payments. |
| 09.4 Purchasing | Create an order for an allocated supplier. Add up to ten distinct products, enter whole base units and cost, record all, some or no units received, and optionally pay against received value. Supports an individual batch with dates per line or up to 50 serials on each serial line. | One order per allocation. No foreign exchange, split batches per line, alternate packaging, freight, tax or discount editing. Stock remains physically separate pending cloud confirmation and assignment. Further receiving follows the connected workflow. |
| 09.5 Inventory | Count untracked assigned stock, record an exact match or remove units for waste, damage or shortage. Initiate an outbound transfer draft for an allocated destination. Existing inbound receipt work remains available. | This is a count of the assigned quantity. Store-wide stocktaking, positive adjustments, tracked write-offs and independent offline shipment remain outside this implementation. An outbound request does not authorize shipping. |
| 09.6 Controls | Branch, operator, generation, active owner, counter, shift, amount, date, period and approval checks. Content-bound decisions and retry acknowledgements prevent repeat postings. | The operator authorized in this release is the owner. Owner confirmation is recorded. Employee-specific allowances, separate offline approver credentials and two-person offline authorization are outstanding. Policies requiring a live manager token remain restricted. |

## Operator instructions

1. On the cloud open **Settings → Hardware → Reserved store work → Allocate offline limits**. Check the branch. Select the type, search for the target and set the lowest practical ceiling. Verify the resulting record on the paired store before going offline.
2. Use the same owner login with an open drawer on the LAN. Search the work list, choose **Verify work**, add the actual details, review the amount and approve once. The cash entered is the actual payment. The ceiling is the most the store can accept.
3. Complete a physical cash handover once after a new success. Use **View record and print** for copies. A printed voucher, database entry or acknowledgement cannot prove physical handover. If the result is unknown, stop, recount and check history. Never repeat a payment to resolve a network failure.
4. On reconnect check the original event, payment amount, invoice balance, cloud posting, stock and closing cash. Investigate refused records before retrying their original upload. Preserve the local database when recovering a store. Use [the full runbook](../../infrastructure/local-server/OPERATIONS.md).

## Integrity and deployment

- An allowance expires at the earlier of eight hours and the next business midnight. Expiry blocks new work. A disconnected store may have completed a transaction before expiry. The cloud holds the source until the original store reports completion or release.
- Up to 50 outstanding reserved tasks and 50,000 total monetary exposure per branch are shared with the earlier fixed work. Order ceilings consume the full allocation. Cash-return allowances have their own limit. An owner may have less cash than the authorized amount. Payouts still check the recorded drawer balance.
- Cloud invoice guards remain active. The local register movement and durable decision commit together. The cloud verifies the original instruction, operator, dates and digest and uses the native posting services. Redelivery verifies the prior result before acknowledgement. A conflict or changed policy can require review. Cloud balances are provisional during an outage.
- The owner can retrieve optional evidence separately from the normal history response. Images are recompressed locally before transfer. They remain in the branch and cloud databases and backups. Review retention and operator access before enabling real receipt photos.
- Only agents advertising the current allowance protocol and assignment receive these instructions. Apply migration **0252** to the cloud first, then install the cloud service. Drain pending work, back up and stop store services before migrating the LAN and deploying the matching backend and POS. Verify the generation and operating dates before use. Follow [deployment instructions](../../infrastructure/local-server/DEPLOYMENT.md). Do not downgrade an active database with pending decisions.
- The bridge did not need changes. Voucher copies use browser printing on request. The new flows send no automatic drawer or printer commands.

## Code and test map

| Area | Source |
|---|---|
| Database | [Migration 0252](../../ezPosBackend/drizzle/0252_store_allowances.sql) and migration journal |
| Policy, search and posting | [Allowances](../../ezPosBackend/src/sync/allowances.ts), [store decisions](../../ezPosBackend/src/sync/work.ts) and [shift evidence](../../ezPosBackend/src/sync/operations.ts) |
| Stock and account posting | [Purchase orders](../../ezPosBackend/src/modules/purchases/purchases.service.ts), [expenses](../../ezPosBackend/src/modules/expenses/expenses.service.ts), [transfers](../../ezPosBackend/src/modules/stockTransfers/stockTransfers.service.ts) |
| User interface | [Allowance forms](../../pos/src/features/hardware/components/StoreAllowances.tsx), [work history](../../pos/src/features/hardware/components/StoreWork.tsx) |
| Verification | [Cloud and LAN integration](../../ezPosBackend/src/test/crossMode.integration.test.ts), [POS component tests](../../pos/src/features/hardware/components/StoreWork.test.tsx) |

## Verification and defects found

Tests used PostgreSQL 18 on loopback, separate cloud and LAN processes, temporary build output and synthetic data. The incremental migration from 0251 was checked as well as fresh databases. Existing uncommitted changes in the workspace were retained. No production schema, store service, hardware or hosted deployment was changed.

### Issues found during implementation

- **Stock already allocated to a browser.** The first extended run reached the database safeguard when an owner tried to remove the last unit while a browser held it. The database prevented the write but the client saw a generic failure. The service now checks outstanding browser, card and transfer holds, returns a conflict, and the screen explains the stock reservation. The test first confirms no decision committed, then simulates the browser releasing its unused unit in the test fixture and repeats the count.
- **Purchase number collision.** An earlier order used the legacy PostgreSQL default number. The first number from the business counter was already occupied. Retry preserved the pending decision. The purchase allocator now checks the candidate under the existing tenant counter lock. If occupied it advances beyond the existing numeric range for that year, preserving all original orders. A rollback-only test replayed the blocked order before starting the fresh topology run.
- **Day boundary.** Flexible limits stop at local business midnight even if the eight-hour window extends into the next day. The posting service checks the original business date against the accounting period again on receipt. A later period close can put the event into review.
- **Policy drill.** A rolled-back test transaction checked permitted spending, an unrelated tenant, date rollover, documentation and amount thresholds, cash and category approval rules, strict input validation and closed accounting periods at both issuance and posting. No changes from this drill were retained.

### Regression coverage

| Run | Result |
|---|---|
| Backend, 34 suites | 330 passed, one skipped |
| POS, 22 files | 151 passed before the last two new cases |
| Focused POS rerun | 24 passed, including those two new cases. The other 22 overlap the prior suite. |
| Cloud and LAN integration with real processes | 25 passed on the final clean run, including disconnection and replay |
| Purchase and product rerun after the sequence correction | 76 passed across six suites, already counted in backend regression |
| LocalServer | 17 passed |
| HardwareBridge | 30 passed |
| Chromium smoke test | The production build showed offline checkout status and an incomplete legacy receipt. This is separate from the form-level tests. |
| Build and type checks | Vite production build, POS, backend and HardwareBridge type checks passed. |

The skipped test requires a reachable object store for expense attachment download and soft deletion. The decision image transfer test used a synthetic payload. The live file service, phone camera, physical printer and drawer have not been qualified. The build emitted bundle size and dependency annotation warnings. Test output included React update and test storage warnings.

**Total across the final runs: 555 distinct tests passed, one skipped, zero remaining failures.** The earlier 545-test baseline is included. Nine additional POS cases and one additional integrated outage scenario account for the increase. This total excludes the policy drill, restore drill, build, type and browser checks. These are selected project suites. Unrelated applications and all combinations of policies and hardware were outside this test run.

### Final outage and replay evidence

The test stopped the cloud API before the owner entered the actual payment, receipt and stock details. The local database and paired POS remained reachable. It rejected missing approval, absent instructions, altered amounts, excessive units, stale count data and duplicate serials. Repeating an event with the same content returned the original record. A changed payment under the original event ID was refused.

| Item | Observed |
|---|---|
| Opening cash | 100.00 |
| Customer collection | +12.25 against 30.00 outstanding, leaving 17.75 |
| Supplier bill settlement | −9.00 against 20.00 outstanding, leaving 11.00 |
| New expense | −11.00 with an evidence payload |
| Payment on new purchase | −15.00 |
| Expected and counted cash | **77.25 and 77.25** |
| New order | 160.00 ordered, 120.00 received, 15.00 paid. The order header showed 145.00 remaining against the full order. |
| Stock tracked | One batch unit received against two ordered and both serialized units received. Two serial records were verified. |
| Inventory count | One unit of waste recorded after the browser hold was reconciled. |
| Transfer | One draft, no shipment. |
| Replay | Six flexible decisions confirmed. Clearing test acknowledgement markers and replaying did not duplicate the business postings. No store delivery remained unconfirmed. |
| Cloud drawer | Zero duplicate store movements. Original drawer evidence was present in cloud shift history. |
| Journals | Zero out-of-balance entries. Combined debit and credit amounts matched for collections 42.25, supplier and purchase payments 44, purchase receipts 160, new expense 11 and inventory losses 80 across both fixed and flexible cases. |

### Recovery and sign-off

An encrypted archive from the final store database restored into an isolated database. The comparison reconciled all 28 tracked tables. A fresh connection confirmed recovery mode, default read-only transactions, the same six flexible decisions, no pending work delivery and 77.25 counted cash. The readiness check rejected a wrong fingerprint and accepted the correct one. The topology deliberately revoked the agent at the end. These databases are test artifacts.

The isolated PostgreSQL cluster was stopped and test ports 3100, 3200 and 55783 were clear. Local temporary test databases, logs, build and archive files remain outside the project. Git whitespace checks passed.

### What remains before broad rollout

1. Qualify independent staff operation with named employee limits and separate manager approval. Keep the current owner-only gate until tested.
2. Rehearse long outages, competing counters, clock changes, failed hardware and machine replacement with branch staff. Verify physical handover and receipt copies.
3. Exercise actual camera capture and attachment storage, retention and access controls under the business's policy. Verify account mappings, partial-receipt liability and journal dates with finance.
4. Test on an upgraded pilot branch with representative data, live policies and a known recovery point. Stop new allocations on discrepancies. Preserve receipts, decisions, stock assignments and both databases before investigation.
