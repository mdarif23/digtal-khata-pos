# Phase 11.3 · Inventory and procurement

15 December 2026 · Connected internal pilot · Disabled by default

The [Windows register](phase-09-windows-pilot.md) and [Android phone register](phase-10-2-android-checkout.md) use the same cloud stock services as the web POS. The [ownership and offline limits](checkout-ownership.md) remain unchanged. Shop servers and disconnected devices cannot post these actions. The Android owner inventory reader retains its separate count drafts.

## Test configuration

Use a migrated, disposable cloud test database with installed sign-in and a paired terminal. Apply the optional [stock receipt table](../../apps/api/drafts/native-stock-pilot.sql) to that database. This script is outside automatic migrations. Enable installed enrollment and the appropriate Windows pilot or Android reads and checkout flags. Set only the required switches below to `true`, restart the test API and sign in again.

A full-access subscription, active membership, assigned terminal, `pos.view` and `cash_register.view` are required. Stock and order lines also require `products.view` and `inventory.view`. Both purchase operations require `purchases.view` and `products.view_cost`. The API checks current permissions for each request. These operations have no cash payment and do not require a drawer shift.

| Switch | Additional permission | Workflow and reconciliation |
|---|---|---|
| `EZPOS_NATIVE_RECEIVING` | `purchases.receive` | Receive one order line in whole purchase units. The first receipt assigns an unallocated order to the current branch. The service applies the conversion factor, inventory batches, serials, landed-cost allocation and purchase balance. |
| `EZPOS_NATIVE_PURCHASE_RETURNS` | `purchases.return` | Return up to the net received quantity. Check the credit, revised amount due, stock reduction and applicable freight reversal. |
| `EZPOS_NATIVE_SUPPLIER_BALANCES` | `purchases.view` and `suppliers.view_ledger` | Read outstanding supplier invoices for this branch. Search by supplier, phone or order reference. The due-management service includes payments, returns and cancelled quantities. |
| `EZPOS_NATIVE_COUNTS` | `inventory.adjust` and, to approve, `inventory.approve_adjustment` | Submit a single counted item. A separate approval applies the variance. The service enforces recount and approval policies. |
| `EZPOS_NATIVE_ADJUSTMENTS` | `inventory.adjust` | Enter the new absolute quantity, category and reason for an untracked variant. Check the resulting on-hand balance. |
| `EZPOS_NATIVE_TRANSFERS` | `inventory.transfer` and, to reserve, `inventory.transfer_approve` | Draft an untracked single-line transfer. Reserve and ship at source, then receive all or part at destination. Only shipment and receipt change physical quantities. |

## Operator checks

1. Clear the basket and reconcile outstanding transactions. On Android, resolve any unused offline allocations before opening stock tools. Choose **Stock** on Windows or **Stock and purchases** on Android.
2. Select a section, scan or type a reference and choose **Find**. A scan only fills the search field. Check the product, document, branch, current quantity and unit. A changed document or stock revision requires another lookup.
3. Enter a reason where requested. For batch receipts enter the lot and a future expiry date. For a batch count enter the existing batch number. Enter one distinct serial per base unit on serial receipts, counts and supplier returns. The API verifies return serials against the original purchase line and current branch.
4. Choose **Review draft**, verify the values, then confirm once. Check the last result and look up the document again before another action. For transfers use **Transfers** at each endpoint. Use **Count approvals** to review submitted pilot counts.
5. Use the web workflow for multi-line or tracked transfers, fractional input, over-receipts, independent recounts, manager approval tokens, supplier payments and editing landed-cost documents.

## Recovery and shutdown

Before sending, the client records the operation UUID, action, record ID and applicable quantity in scoped SQLite. Serial lists and notes stay out of the pending record. The API serializes each UUID and checks the installation, user, terminal, business, branch and request digest. The owning service alone posts inventory. A mismatched stock delta rolls back the write. The receipt and audit entry commit in the same database transaction.

After a timeout, reopen the same register as the original user and select **Check previous stock action**. A committed action returns the original receipt. A missing operation is marked **Not recorded** so a late request cannot post. Verify the stock and document before starting another draft. Never clear local data to bypass a pending action.

Disable only the affected switch and restart the API. Keep the receipt table, installed access, original signing configuration and recovery endpoint available until reconciliation finishes. Review pending transfers, reserved stock and open counts on the web POS. Disabling a switch does not reverse a completed movement.

## Verification

The [device integration tests](../../apps/api/src/test/deviceSessions.integration.test.ts) require `ezpos_test` with the optional pilot tables. They cover retries, late delivery, branch isolation, switch shutdown, shop-mode rejection, movement counts, audit correlation, unit conversions, posted freight, expired batches, serial ownership and a two-part destination receipt. The [packaged Windows test](../../apps/web-pos/e2e/stock-pilot.spec.ts) interrupts a committed adjustment and checks count approval against PostgreSQL. [Android SQLite tests](../../apps/mobile/test/stock.test.mjs) exercise draft review, restart, invalid acknowledgements and storage failure.

On an Android emulator, receiving four units against an eight-unit test order raised on-hand quantity from 30 to 34. Returning one reduced it to 33 and reduced the supplier amount due from 40 to 35. PostgreSQL recorded two movements and two receipts. Physical barcode hardware and production rollout remain outside this verification.
