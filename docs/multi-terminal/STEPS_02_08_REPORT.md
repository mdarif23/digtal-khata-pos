# Offline transactions, steps 02–08

14 December 2026 · ezPosLocalServer, backend, POS and HardwareBridge compatibility

## Release decision

These changes implement a bounded workflow for a managed store that loses internet while the local server and its database remain available. Keep expanded corrections and reserved work off outside a supervised pilot. No production migration, enrollment, cash action, physical device command or deployment was performed.

The design partitions authority before an outage. Eligible cash sales can be corrected within a previously issued allowance. For other operations the owner selects the specific existing source document and exact amount or units while online. After the instruction reaches the store, the owner can complete it while the cloud is unavailable. Only a confirmed decision releases the corresponding cloud hold. A browser with no connection to the store cannot perform the new operations.

## What changed

| Step | Available in this build | Limits |
|---|---|---|
| 02 · Cancel and void | A manager can void a qualifying paid cash receipt for a duplicate or checkout error. The original sale becomes cancelled. The LAN records one payout and restores stock. The cloud reverses the original journal and restores its assignment on accepted replay. | Full sale, same operator, paired counter and original open shift. The goods must be present and resalable. If no money was actually received, stop and reconcile separately. Restored units stay unavailable for offline resale until confirmed. |
| 03 · Refund and exchange | The cashier can select a receipt line and quantity. The backend verifies the refund against the original receipt. A full return may link a separate paid replacement of equal value. | One offline decision per receipt. Further returns wait for the cloud. Inspect returned goods separately. The exchange consists of two payments, so reconcile both receipts if interrupted. No automatic netting, credit or price difference settlement. |
| 04 · Customer dues | Record the reserved cash amount against an existing named customer's unpaid invoice. The drawer increases locally. The cloud records one payment against that invoice. | No arbitrary customer allocation, overpayment or new customer credit. |
| 05 · Expenses and withdrawals | Pay the reserved amount on an existing unpaid expense. Use the existing register cash-out action for ordinary withdrawals with its original operation ID and controls. | No new expense authoring offline. A cash-out does not settle an invoice. Never add a second cash-out for a reserved payment. |
| 06 · Suppliers and purchases | Pay against an existing purchase or record physical receipt against one open purchase line. The cloud applies the existing supplier payment or purchase receiving service. | One reservation per purchase. Local currency, whole base units and untracked stock. No new purchase orders, foreign currency, serialized or batch receipt. Receiving creates no new offline sales allowance. |
| 07 · Inventory and transfers | Remove damaged assigned stock and record the loss at actual removed cost when accounting is active. Accept the exact outstanding units of an inbound shipped transfer. | No arbitrary stock increases, transfers initiated offline or partial inbound transfer acceptance. Hold incoming goods separately pending reconciliation and assignment. |
| 08 · Reconciliation | Persist one decision, retry delivery with backoff, match acknowledged events and flag unresolved items. Reconcile source payments, journals, assignment and shift evidence. | A policy change, closed period, disputed handover, missing server or conflicting document may require investigation. Retry resends the stored decision. It never instructs a second payout. |

## Controls and operator experience

- The cloud checks store generation and client capability before issuing expanded work. Existing allowances default to ordinary returns. The new options require an explicit opt-in. The grant and reserved work have separate limits. Each can expose up to 50,000 in business currency. If both are fully enabled their combined exposure can reach 100,000. The limits are independent of ordinary register movements. Choose a lower operational limit during the pilot.
- Reserved work is owner-only, capped at 50 outstanding instructions per branch and eight hours per instruction. Before issuing, the server checks the actual domain service inside a rolled-back database savepoint. An instruction does not itself post a payment. The original owner must verify the amount at a paired register. Existing approval policies can prevent offline use.
- Cloud database guards block competing changes to reserved source documents. The LAN saves a decision and delivery state in the transaction with the drawer or damage movement. The cloud verifies scope, generation, event and digest and posts through the existing domain service in the same transaction as its recorded decision. Checksum comparisons detect mismatched content. Authenticated server identity remains necessary.
- Expiry prevents a new completion. The store agent releases unused instructions during synchronization. The cloud retains its hold until it receives a definitive decision, even after expiry. A lost server requires controlled recovery. Never force-release an unknown payout.
- English and Bangla prompts, exact amount re-entry, expiry, pending history, review and upload-only retries are available in the POS. The owner currently enters numeric document IDs. A searchable document picker and a supervised physical handover log remain useful follow-ups.
- The bridge remains outside transaction posting. No automatic printer or drawer signal is issued by the new operations. A database receipt alone cannot establish physical cash handover.

## Main implementation locations

| Area | Files |
|---|---|
| Database | [0250 corrections](../../ezPosBackend/drizzle/0250_store_corrections.sql), [0251 work reservations](../../ezPosBackend/drizzle/0251_store_work.sql) and migration journal |
| Posting and synchronization | [Cash corrections](../../ezPosBackend/src/sync/cash.ts), [reserved work](../../ezPosBackend/src/sync/work.ts), [agent](../../ezPosBackend/src/sync/sync.agent.ts), [shift evidence](../../ezPosBackend/src/sync/operations.ts), [stock controls](../../ezPosBackend/src/store/fence.ts) |
| POS | [Cash returns](../../pos/src/features/hardware/components/CashReturns.tsx), [reserved work](../../pos/src/features/hardware/components/StoreWork.tsx) |
| Operations | [Runbook](../../infrastructure/local-server/OPERATIONS.md), [deployment](../../infrastructure/local-server/DEPLOYMENT.md), [recovery](../../infrastructure/local-server/recovery.mjs) |
| Integration tests | [Two-server scenarios](../../ezPosBackend/src/test/crossMode.integration.test.ts) |

## Verification

Tests used synthetic data in an isolated PostgreSQL 18 cluster, separate cloud and LAN API processes, and a temporary production POS build. The following counts exclude overlapping reruns.

| Suite | Passed | Skipped |
|---|---:|---:|
| Backend regression, 34 suites | 330 | 1 |
| Two-server integration, fresh cloud and store databases | 24 | 0 |
| POS, 22 test files | 144 | 0 |
| LocalServer operations, release and recovery | 17 | 0 |
| HardwareBridge | 30 | 0 |
| **Total** | **545** | **1** |

All reported final runs had zero failures. The skipped expense attachment download and soft-delete test requires a reachable live object store. The backend regression suite covers a selection of project tests. It is not an exhaustive test of every app, browser or peripheral.

- After final accounting changes, reran 128 backend tests across exchanges, expenses, finance, LAN sync, payments, products, purchase receiving, voids and transfers. After the last void warning change, reran the 15 cash correction and work UI tests. Both groups passed and are already represented above.
- Backend, POS and HardwareBridge TypeScript checks passed. The Vite production build passed with large chunk and dependency annotation warnings. Unit tests emitted test-environment storage and React update warnings. The Chromium smoke test verified offline checkout status and visibility of an incomplete legacy receipt. It did not exercise every new screen in a live browser.
- Earlier development runs exposed an invalid synthetic purchase fixture that attempted to write a generated column and mixed-version work requests that were refused. The fixture now lets PostgreSQL calculate the column. A complete restart on fresh databases verified the updated pair. A real mixed-version fleet upgrade still needs a pilot.

### Transaction evidence

1. **Cash corrections.** With the cloud stopped, the original drawer opened at 100. Eight units at 137.50 produced 1,100 in receipts and four payouts of 137.50 consumed the entire 550 allowance. The close was 650 expected and 650 counted. A concurrent void produced one cancellation. Wrong partial refunds, an invalid replacement link and further spending beyond the ceiling were refused. Seven outcomes were acknowledged, including three unused releases. One unit remained assigned on both servers. The cloud showed the reversed original sale and the tested refund journal balanced at 137.50, including 125 in sales returns. Replaying a lost acknowledgement created no second refund.
2. **Reserved work.** Before disconnection, the owner reserved six tasks. Creation did not post payments. Competing reservations and an attempted conflicting invoice update were blocked. The LAN accepted concurrent submissions with one new result and one replay per task. It rejected altered amounts and replacement event IDs. Opening 100 plus collection 30 minus expense 12 and supplier payment 20 gave 98 expected and 98 counted. The store recorded three movements, the cloud drawer zero. The six decisions were confirmed, including after simulating lost replies. Three matching shift records reached the cloud.
3. **Inventory and ledger.** One purchase unit and one transfer unit were received. Damage consumed the last assigned unit, leaving zero assigned, pending and available for that variant. Journal debits equalled credits for collection 30, expense 12, supplier payment 20, purchase receipt 40 and damaged inventory 40. The damage entry uses inventory shrinkage and inventory accounts 5070 and 1050. Verify account mapping and cost policy with the business before deployment.
4. **Failure handling.** A separate disposable store copy exercised an expired unused instruction, duplicate installation, a changed target, a mismatching acknowledgement digest, backoff and a simulated 409 conflict. After clearing the review state in that test copy, delivery reused the original release event and recorded no drawer entry. The integration test separately exercised the retry API and refused a second retry when review was already cleared. The first drill fixture referenced a nonexistent synthetic business and correctly failed the audit foreign key. Repeating with the seeded business passed.
5. **Recovery.** Encrypted backup, isolated restore and comparison matched 28 tracked tables. A fresh connection verified recovery mode, default read-only access, six work decisions and seven cash outcomes. The maintenance check rejected an incorrect fingerprint and passed with the correct identity. These results cover the snapshot only. The topology test deliberately revokes the server at the end, so this database is unsuitable for activation.
6. **Cleanup.** The isolated cluster was stopped. Ports 3100, 3200, 55783 and 55788 had no listeners at completion. Synthetic databases, temporary logs, build output and test backup files remain in local temporary storage. No live credentials, customer data or physical hardware were needed.

## Deployment and fallback

1. Use the [deployment guide](../../infrastructure/local-server/DEPLOYMENT.md). Keep the pilot isolated. Close the shift, resolve pending receipts and hardware commands, preserve an authenticated backup and verify restore first.
2. Apply **0250** and **0251** in order to the cloud using the migration runner, then deploy the matching API. Stop the store, migrate through **0251** and deploy the matching server and POS. Verify the active generation, currency, clock, ownership, pairing, permissions, stock publication and capability handshake. Never start an older binary against unverified schema or pending events.
3. Start with a single counter, synthetic cash and small limits. Follow [the operating procedure](../../infrastructure/local-server/OPERATIONS.md). Verify physical printer and drawer behavior separately. Rehearse power loss during handover, a closed period, role removal, an expired instruction, a lost response, disconnected shift close and a replacement-machine restore.
4. On any uncertainty, stop issuing work, preserve the original store database and cloud records, and freeze affected cash and stock. Compare document ID, receipt UUID, event, operator, shift, local movement, remote posting and physical evidence. Do not clear holds or repeat payment. Fence the original machine before recovery. Reconcile every post-backup action before any cutover.

**Outstanding qualification** includes physical hardware, long-running outage and power interruption drills, live object storage, representative store load, a supervised upgrade from installed versions and finance approval of receipts, day boundaries, reversals and shrinkage. No production readiness claim is made for unrestricted independent financial transactions.
