# Phases 06–12 — independent cash returns

**14 December 2026 · Schema 0249 · Qualification only**

This report extends the [earlier critical gap review](PHASE_06_12_CRITICAL_REPORT.md). The first independent financial correction is a full cash return at a connected store counter while the internet is down. Operators can still use the existing request workflow. A saved request does not authorize payment. No live system was migrated or deployed.

## Decisions and limits

- The allowance starts disabled. A manager with sales viewing, returns and terminal management permissions can issue it on the cloud for their own shift. One allowance per branch lasts eight hours. The ceiling is 50,000 in the business currency with two decimal places, subject to configured approval controls. These are conservative implementation choices for testing. Business owners must set operating limits and evaluate separation of duties before rollout.
- The server binds the grant to one actor, branch, business, currency and store generation. A qualifying new receipt must come from the original store, with a single settled cash payment, an attributable register movement, no customer balance and no customer account, delivery, commission allocation, serialized items, coupons or extra charges. The original operator must use the same verified counter and open shift. A new browser-only checkout cannot use this return path.
- The manager enters the total and reason and confirms receipt of all items. The server uses the existing return engine. Goods go to inspection. The customer receives cash once from the operator. No automatic drawer command, payment-provider call, restocking or printing is added. Software cannot establish physical handover. A missed response requires a receipt and cash-count check.
- The cloud owns the general ledger. A managed store receives no ledger activation marker because it does not have the cloud chart, payment accounts and periods. It records the operational refund, allocation, immutable outcome, audit trail and drawer debit together. The cloud records the financial return with the original payout time and local business day. Closed periods and changed policies can require reconciliation.
- A receipt remains reserved until a verified return or release arrives. This can delay cloud corrections after grant expiry. Waiting prevents an unreported store payout from being duplicated. Release unused receipts individually or close the shift and reconnect. Never delete pending evidence.

## Implementation by phase

| Phase | Delivered | Still open |
|---|---|---|
| 06 · Workday | [Authority and delivery](../../ezPosBackend/src/sync/cash.ts), [receipt reservation](../../ezPosBackend/src/sync/acceptedSale.ts), [database safeguards](../../ezPosBackend/drizzle/0249_cash_authority.sql), existing refund and ledger integration. A database lock serializes allowance spending. A receipt has one permanent return or release. | Partial and split refunds, credit, provider reversals, exchanges, voids, independent debt collection, expenses, supplier transactions, transfers and inventory adjustments need their own ownership and reconciliation controls. |
| 07 · Drawer | Store payout must produce one matching cash movement. The original shift, operator, cash available, amount and counter must match. The cloud stores shift evidence linked by return event. | Staff must verify the drawer and customer handover. Real printers, cash drawers and supervised fallback tests remain outstanding. |
| 08 · Bridge | The existing dispatch path is untouched. Settlement never sends a hardware command. Regression checks cover the bridge and retry behavior. | Long-running device, service-account and network fault qualification remains outstanding. |
| 09 · Outage | Return decisions and releases are durable. Upload waits for the parent sale and receipt digest. The agent validates the reply, backs off transient errors and marks repeated failures for review. Retry resends the original event. | A lost server, disconnected browser, revoked credentials, an untrusted machine clock or a restored stale copy still require intervention. Never allow two active copies of a store. |
| 10 · Windows | Runtime, migration journal, packaging and setup checks require 0000 through 0249. Updated the [deployment checklist](../../infrastructure/local-server/DEPLOYMENT.md). | Rebuild and sign matching installers. Test under the actual Windows service identities, including trust, ACLs, upgrade, repair and rollback in disposable VMs. |
| 11 · Operator experience | [English and Bangla controls](../../pos/src/features/hardware/components/CashReturns.tsx) in Hardware and store Sales show the balance, expiry, eligible receipts, release, payout and retry. Cloud balances exclude pending payouts. Store and fleet exception counts include cash delivery. | Supervised staff trials, printed handover procedure and accessibility qualification remain. The panel shows up to 100 receipts and supports original UUID lookup. |
| 12 · Recovery | Cash holds and unconfirmed decisions block final sign-off, store reassignment and maintenance. [Backup evidence](../../infrastructure/local-server/recovery.mjs) covers reservations, decisions, delivery, sale and refund details and journal tables on 0249. | Verify remote retention, key escrow, alert delivery, recovery from complete machine loss, peak load and recovery time and data-loss objectives. |

## Verification record

All transactions used isolated PostgreSQL 18 databases, synthetic branches and test credentials. The automated tests did not operate a physical device, process a real payment, change a Windows service or call a live merchant system. The tests covered selected paths. They cannot establish zero regressions across the entire POS.

| Check | Result |
|---|---|
| Two-server suite | 23 passed, including real cloud process loss, LAN and cloud restarts, stock reservations, identity replacement, database restore and replay, receipt reconciliation, existing cloud returns and independent store returns. |
| Selected backend regressions | 374 passed initially, one fixture collision and one external storage skip. After fixing the fixture, the four affected or related suites passed 55/55. This rerun overlaps the original selection. The final selected result is 375 passed and one skipped. |
| Scripted cloud | 8/8 passed on a separate newly migrated database, including failed transfers, durable retries and the stock pull gate. |
| POS | 135/135 passed across 21 files, including six new return tests. They cover the correct counter, exact amount, reason, confirmation, response loss, release, limited balance, Bangla display, delivery retry and cloud issuance. |
| LocalServer | 17/17 passed, including migration completeness, backup safety and dry runs of 12 Windows administration combinations. |
| HardwareBridge | 30/30 passed, including lost acknowledgement handling, restart and pairing preservation. |
| Build and browser | Backend, bridge and POS TypeScript checks passed. Production Vite build passed with existing chunk-size and third-party annotation warnings. Offline Chromium opened the production POS and showed queue status and an incomplete receipt. This browser check used synthetic state. |
| Recovery | Created a backup, restored to a separate database and compared 25 keyed table digests. Verified one return, two releases and three confirmed deliveries on the read-only copy. Incorrect fingerprint failed preflight and the reconciled source passed. |
| Database safeguards | A rolled-back test transaction rejected edits to a grant, hold, reserved sale and reserved tender. A release restored normal sale and payment update access. Deleting the release failed. |

### Observed cash and stock reconciliation

- The final two-server run passed all 23 tests in 135.4 seconds on fresh databases. It also rejected malformed receipt references and checked exact UUID filtering. A deliberately failed delivery write rolled back the refund, outcome and drawer movement together. After removing the test fault, the original request succeeded.
- The opening drawer held 100.00. The first taxable receipt was 137.50. A competing normal cloud refund failed while the store held the receipt. The cloud process was stopped and its port checked. The store rejected an altered amount and absent confirmation. Two simultaneous identical submissions returned one new result and one replay. A different event and a later release failed.
- The inspected return left sellable stock unchanged. Two further sales of 137.50 each succeeded while disconnected. The manager had 12.50 left on the 150.00 grant. Both further refund attempts were denied. One hold was surrendered manually and the other on close. The expected drawer and submitted count were both **375.00**.
- On reconnect all three outcomes were confirmed. The synthetic test removed a delivery acknowledgement and waited for delivery to complete again. The original UUID matched one store refund and one cloud counterpart. The local and cloud refund IDs differed, as expected. The store recorded one cash debit. The cloud recorded the movement as evidence with zero cloud drawer debits. Both hardware command tables were empty.
- With Finance active, one posted cloud refund journal debited sales returns **125.00** and reversed VAT **12.50**, crediting cash **137.50**. The store had no general-ledger refund entry. The same scenario was also exercised before activating Finance.

### Failures investigated

The first outage test attempted to sell stock already reserved by a browser. The reservation correctly prevented checkout. The revised test uses available taxable stock. A separate tenant test used a fixed ID that was already present in the reused synthetic database. The revised fixture chooses a key unused in either table, then creates the intended cross-table collision. The tenant isolation assertions remain in place. The live object-storage download and soft-delete round trip was skipped because no reachable test object store was configured.

During a later verification run the execution environment reset. The LAN restart test recorded 900.9 seconds against a 45-second wait. The remaining tests shared that failed session and encountered authorization and missing-data failures. That run is excluded from the passing count. The repeat uses fresh databases and the same timeouts. A supervised test with a long Windows sleep, expired cashier credentials and reauthentication is still appropriate before a pilot.

### Acceptance checks for a pilot

| Condition | Expected behavior | Operator response |
|---|---|---|
| No allowance or no original shift | Ordinary sale continues under existing checkout rules. No independent return is available. | Use the connected return path once the sale is confirmed. |
| Approval required, wrong operator or missing pairing | No independent payout. | Reconcile at the original station or escalate for normal review. |
| Store returns a new success | One local refund, one cash movement and a durable outcome. | Pay once, document handover and isolate the goods. |
| Browser loses the response | The receipt may have committed. | Stop, check the original UUID and count the cash before any handover. |
| Unused reservation | Manual release or automatic surrender on the next successful sweep after closing or expiry. | Wait for the cloud to acknowledge the release before correcting the sale. |
| Cloud cannot post the decision | The reservation and original outcome remain available for reconciliation. | Resolve a changed assignment, policy or closed accounting period. Retry delivery only. |
| Grant holder loses access or server cannot be recovered | Automatic conflict resolution cannot prove physical payout. | Freeze corrections, preserve evidence, seek independent reconciliation and fence the old server. |

## Deployment and recovery

Both temporary database clusters were stopped. Ports 3100, 3200, 55783 and 55788 were clear at completion. Git whitespace checks passed. Local QA logs, databases and synthetic backup artifacts remain in the temporary test area. They are unsuitable for deployment.

Follow the [store operations guide](../../infrastructure/local-server/OPERATIONS.md). Stop checkout, resolve queues and preserve a verified backup. Apply 0249 to the cloud and deploy the matching cloud service first. Migrate the stopped store and deploy its matching backend and POS. Verify assignments, receipt reconciliation and stock publication before issuing any allowance. Do not install older staged artifacts with this schema.

Keep the previous build isolated. If a payout is disputed, stop new corrections on that receipt and retain both databases and the operator's cash count. Compare the origin UUID, grant, outcome event, immutable receipt digest, local refund ID, remote refund ID and register movement. Check the cloud journal separately. A certified restore still lacks any payouts that happened after its snapshot. Fence the old machine before a cutover. Never use SQL to clear holds or to turn an uncertain outcome into a new payment.
