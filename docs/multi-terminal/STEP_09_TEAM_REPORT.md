# ezPos store work • Steps 09.7–09.12

Implementation and qualification, 14 December 2026

**Scope.** This adds opt-in staff allocations to the [existing financial workflows](STEP_09_OFFLINE_FINANCIAL_REPORT.md). The cloud reserves work in advance. A paired POS communicates with the store server when the internet is down. A browser isolated from both servers cannot use these controls. No production database, user permissions, service installation or hardware configuration was changed.

## Operational changes

| Step | What staff can do | Control and boundary |
| --- | --- | --- |
| 09.7 | The owner assigns a named employee, limit per transaction, daily total and review threshold. | Active membership, branch access, store enrollment, role permissions and a paired counter are checked. The original owner workflows remain available. The server checks staff rights again at upload. |
| 09.8 | An authorized second person approves or declines from a separate signed-in account. The employee finalizes on the original counter and shift. | The request binds the work, employee, event, shift, counter and entered details. It lasts at most five minutes. Approval creates no cash movement. Existing live approval policies still apply. |
| 09.9 | The owner can set the branch ceiling, enable renewals for 1, 3 or 7 days, inspect status and stop a rule. | Outstanding fixed and flexible work share 50 tasks and at most 50,000 in branch currency. The separate returns budget is unchanged. Renewal is off by default. It waits for expiry, reconciliation and a connected sync cycle. |
| 09.10 | The assigned operator can make successive partial payments on a customer invoice or supplier bill and open invoice payment history. | Each payment records its own event. The remaining allocation carries the original expiry and employee. The cloud applies the parent before its successor. The statement covers this operator and document at the branch. Use the cloud ledger for the complete account. |
| 09.11 | Staff can record a match, loss or gain, recount a variance, and identify the affected batch or changed serials. Owners can confirm allocated multi-line transfers. | A gain needs a cost and a different approver. A draft request does not permit shipment. Newly received and found stock stays out of local checkout until cloud confirmation and stock assignment. |
| 09.12 | Store users reach filtered work from dues, customers, suppliers, expenses, purchase entry and list, stock adjustments and counts, transfers and the register. | The POS uses the store work panel on the LAN. Customers and register retain their existing store pages. Connected cloud routes retain their existing screens. New controls include English and Bangla text. |

## Who can act

The cloud owner assigns work. A non-owner needs the following transaction permissions. A non-owner reviewer needs the same permissions and the additional approval permission. An owner can review another person's work. Nobody can approve their own request.

| Work | Employee permissions | Additional reviewer permission |
| --- | --- | --- |
| Customer collection | `customers.edit`, `customers.view_ledger`, `cash_movement.create` | `pos_terminal.manage` |
| Supplier payment | `suppliers.edit`, `suppliers.view_ledger`, `cash_movement.create` | `suppliers.approve_payment` |
| Expense | `expenses.create`, `expenses.pay`, `cash_movement.create` | `expenses.approve` |
| Purchase | `purchases.create`, `purchases.receive`, `suppliers.edit`, `cash_movement.create` | `suppliers.approve_payment` |
| Count | `inventory.adjust` | `inventory.approve_adjustment` |
| Transfer request | `inventory.transfer` | `inventory.transfer_approve` |

The collection reviewer check uses the existing terminal management permission. Confirm that choice fits the branch’s separation of duties before enrolling reviewers. A review uses the manager’s authenticated LAN session. It does not force a new password challenge per approval. Reviewers should use their own paired device or profile.

## Limits and reconciliation

- The daily calculation separates money and stock units at a branch. Outstanding work consumes headroom at its full allocation. Released work consumes zero. Completed orders use the full ordered value, even with a smaller immediate payment. A count uses the absolute difference. The lowest issued daily cap for that employee and category on the business date remains in effect for that date.
- Approval starts **at** the configured threshold. A threshold above the per-transaction maximum permits routine work without a second review, subject to other policies. A positive count always needs a second person. A recount repeats the observed quantity and can be performed by the original counter operator.
- Flexible work ends at the earlier of eight hours or business midnight. Renewal concerns the same assignment and target. It checks the issuer, subscription, employee, current document, remaining limits and active store generation. An unresolved predecessor prevents renewal. Stopping a rule cannot instantly reach a disconnected branch. An intervening decision may require review when connectivity returns.
- The local decision, drawer entry where applicable, remaining allocation and upload queue entry commit together. Lost responses require checking history and physical custody. A replay does not authorize another handover. A cloud rejection needs reconciliation with the original event. Retrying upload does not repeat a cash movement.
- Counts cover a single variant. Batch variances use one batch at a time. Gains use available landed cost and are blocked when required batch dates cannot be supplied. Serialized counts require a consistent branch snapshot of up to 50 units without competing holds. The cloud protects that stock during the count. Reconcile discrepancies before making it available again.
- Transfer manifests cover the exact outstanding whole units across up to 50 lines. Outbound goods need eligible reservations and an active multi-location plan. Use connected picking for tracked outbound goods and the connected workflow for split shipments requiring shipment selection, partial exceptions or discrepancies. Keep physical evidence of custody.

## Code and deployment

- [Team authorization and review](../../apps/api/src/sync/team.ts) defines the permissions, daily reservation calculation, branch budget and manager actions. [Work execution](../../apps/api/src/sync/work.ts) issues and validates grants, records local decisions, handles replay, chains partial payments and processes renewals. [Allowances](../../apps/api/src/sync/allowances.ts) validates the document and inventory details.
- [Team controls](../../apps/web-pos/src/features/hardware/components/TeamDesk.tsx), [work panel](../../apps/web-pos/src/features/hardware/components/StoreWork.tsx), [entry form](../../apps/web-pos/src/features/hardware/components/StoreAllowances.tsx) and [route integration](../../apps/web-pos/src/features/hardware/components/StoreWorkflow.tsx) provide the operator workflow.
- [Migration 0253](../../apps/api/drizzle/0253_store_team.sql) adds the rules, stop records, local reviews and decision evidence. [Migration 0254](../../apps/api/drizzle/0254_store_count_scope.sql) adds branch ceilings and serial inventory guards. The local release inventory, schema checks and [recovery comparison](../../infrastructure/local-server/recovery.mjs) include the new schema.
- Use the [deployment checklist](../../infrastructure/local-server/DEPLOYMENT.md) and [operator procedure](../../infrastructure/local-server/OPERATIONS.md). Back up both databases and preserve device queues. Reconcile outstanding work, stop the previous agent, upgrade the cloud through 0254 first, then upgrade the stopped store database, matching services and POS. Verify the active generation, team capability and a fresh stock publication. Start with small non-renewing allocations.
- If reconciliation fails, stop issuing and renewing work, contact disconnected counters directly, preserve both databases and receipts, and compare event references before resuming. Do not run an old agent against unresolved new work or restore an earlier database as a way to undo cash already exchanged.

## Verification scope

The [cross-mode suite](../../apps/api/src/test/crossMode.integration.test.ts) starts real local cloud and store API processes with separate synthetic PostgreSQL databases. It interrupts connectivity during the employee exercise. An owner acts as the independent reviewer in this scenario. Two concurrent submissions run against the same paired counter. This does not simulate two physical cashier devices.

- The cashier exceeds the transaction limit, lets a request expire, attempts self-approval, then receives a separate approval. A second approval and edits to the reviewed amount are refused. Two identical finalizations return one original and one replay. Two different requests for the remainder produce one successful payment and one conflict.
- The fixture collects 7 and 5 on one customer invoice and pays 2 and 4 on a supplier bill. The remaining balances after synchronization are 5.75 and 5. The test checks that all five employee decisions, including a stock gain, are confirmed. It also checks that renewal cannot exceed daily headroom.
- A second scenario exercises renewal after release, a stop reaching the store, a serialized count with an unknown unit refused, an exact serial loss, an outbound transfer and an inbound transfer. The fixture enables multi-location support for the eligible test business.
- [Work panel tests](../../apps/web-pos/src/features/hardware/components/StoreWork.test.tsx) cover pending approval, separate finalization, caps, statements, recounts, purchase details and shipments. [Route tests](../../apps/web-pos/src/features/hardware/components/StoreWorkflow.test.tsx) verify store filtering and connected behavior.

### Results

| Suite | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Backend regression, schema 0254 | 330 | 0 | 1 |
| Cloud and LAN integration | 27 | 0 | 0 |
| POS regression, 23 test files | 170 | 0 | 0 |
| Local server | 17 | 0 | 0 |
| Hardware bridge | 30 | 0 | 0 |
| **Total** | **574** | **0** | **1** |

Counts cover distinct final suite results. Earlier passes, type checks and drills are excluded. The broad backend run used schema 0254. The final integration run and backend type check include the last subscription and review-reference changes. The integration suite verifies successful renewal and refusal at the daily cap. Expired subscription renewal was not separately simulated.

- Backend, POS and bridge TypeScript checks passed. The POS production build succeeded in a temporary directory with Rollup annotation, mixed import and chunk size warnings. An offline Chromium smoke test verified the cash checkout status and visibility of an incomplete legacy receipt. The new approval screens were exercised by component and API tests, not by an end-to-end browser session with two people.
- The live attachment download and soft-delete round trip was skipped because object storage was unreachable. An initial POS run missed a button in the existing SyncStatus fee review test. It passed unchanged on subsequent runs. Earlier integration runs exposed a date requirement applied to untracked stock and a missing multi-location entitlement in the test business. The code now applies the date restriction to batch gains. The fixture was given the required entitlement and the product still enforces it.
- A separate transaction used the synthetic purchase lot B-09. It rejected a missing batch, mismatched recount and wrong lot. The correct adjustment consumed the one remaining unit and a rollback restored it. This checked the validator and stock service directly. It was not a second complete offline batch workflow.
- Cloud and store each held 22 unique decisions, 20 completions and two releases. All event IDs, proofs, actions and approval evidence matched across the cloud, LAN and restored copy. The LAN had zero unconfirmed work deliveries and zero deliveries awaiting review. Three local review requests included two decisions and one expired request.
- The store had 11 cash movements with 11 distinct operation IDs, 54.25 cash in and 73.00 cash out across the synthetic exercises. The employee opened with 20.00, collected 12.00 and paid 6.00. Counted and expected cash both closed at **26.00**. The cloud had 29 journal entries and 85 lines. Every entry balanced. Aggregate debits and credits each totaled **2,557.25**. These are synthetic accounting checks, not a sign-off on a business’s account mappings.
- The encrypted backup restored to a separate database. The comparison reconciled all 32 tracked tables. A new connection showed recovery mode and default read-only transactions. Readiness rejected an incorrect fingerprint and accepted the correct one. The test PostgreSQL cluster was stopped. No listener remained on test ports 3100, 3200 or 55783. The temporary local QA databases, archive, build and logs remain outside the repository.

## Pilot recommendation

Use a supervised single-branch pilot before broad rollout. Verify representative staff roles including non-owner managers, clock rollover, subscription expiry, real competing counters, an extended outage, replacement hardware and business-specific posting rules. Check physical receipts, drawer counts and printer behavior with staff. Validate receipt image handling, retention and the live storage round trip. No live customer transactions, real drawer commands, deployment or production migration were performed.
