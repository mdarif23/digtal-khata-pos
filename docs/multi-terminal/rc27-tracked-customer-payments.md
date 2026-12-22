# RC.27 · Customer payments for tracked stock

Isolated lab qualification on 22 December 2026, based on [RC.26](rc26-tracked-exchanges.md) at `aad9209f`. Production rollout remains on hold. Physical equipment, live payment providers and production signing remain deferred.

## Cashier workflow

1. Select a customer on the connected register. Add the goods and choose the exact batch or serial numbers. Check the labels before payment.
2. On Windows open **Payments & returns**. On Android review the basket, get a server quote and open **More payments and exchange**.
3. Choose **Customer due**, **Pay with store credit** or **Redeem loyalty points**. Options depend on the operator, server capabilities and customer. Enter any cash portion and verify the balance or points deduction before confirming.
4. If the response is lost, check the original transaction before attempting another sale. The register uses its saved operation key to retrieve the receipt. If the selected stock has changed, refresh the selection and obtain a new quote.

## Scope and safeguards

- The installed register needs advanced checkout and tracking for its platform, inventory visibility, customer access and permission for the specific payment. Split payments require the split feature. Older servers do not advertise the new capability.
- The server verifies the selected stock in the sale transaction using the same checks as connected checkout. Each tracked variant must use one line, with whole base units from a single batch or one distinct serial per unit. A serial must still be available at the active branch. A failed transaction cannot consume the stock or debit a customer balance.
- This change excludes direct verified card and QR payments for tracked baskets, delivery, extra charges, manual price overrides, tracked packs and offline sales of tracked items. Existing cash checkout, exchanges and the separate quotation workflow remain available under their prior rules. No new migration or production configuration change was required.

## Qualification results

| Check | Result |
| --- | --- |
| Backend | Build and 206 integration tests in 20 suites passed. The installed-register tests covered all three tenders on each platform. Two concurrent submissions for one key produced the same receipt and one debit. Recovery after disabling tracking returned that receipt. Invalid selections, stale stock, insufficient credit, a changed total and unsupported tender combinations were rejected. |
| Shared and installed clients | 37 shared and boundary checks, 14 Windows tests and 70 Android tests passed. Type checks passed. Android SQLite restart tests recovered lost store credit and points responses by key, rejected incorrect amounts and kept customer and stock identifiers out of the pending record. |
| Windows installer | All 73 extracted files and 376 offline assets verified. The packaged register sold a batch unit and EX-SN-1 to the selected customer for BDT 200. Invoice INV-2026-000007 recorded BDT 65 cash and BDT 135 due. EX-SECOND fell from one to zero after the preceding exchange. EX-FIRST remained at two. The rehearsal also covered weighted and packaged items, overrides, delivery, returns, exchange and mock card and QR quotation payments. The disposable Windows shift was left open. |
| Android emulator | Upgraded RC.26 to RC.27. Invoice INV-2026-000001 used MUG27-2, BDT 20.50 store credit and BDT 4.50 cash. INV-2026-000002 used MUG27-1, 10 points worth BDT 20 and BDT 5 cash. Both invoices settled in full. Credit ended at zero, 25 points remained, both serials were sold and the batch was empty. Expected and counted cash were both BDT 9.50. |
| Web POS | Production build and all 11 browser scenarios passed, including lost payment responses and queue recovery. The first unit run during concurrent builds had four timeouts and one missing refund menu option across three files. All 677 tests in 133 files passed on a complete rerun with unchanged code, worker count and timeouts. Both logs are retained. |

## Local evidence

`D:/ezposzcode/c27lab` contains the build and test logs, Android walkthrough, both database reconciliation reports and source and evidence hash manifests. The 34 RC.26 evidence records and 2,728 frozen RC.6 files matched their hashes. Both sealed retired profiles, recovered receipts, metadata and sidecars passed verification. The original temporary directories remain absent. The emulator and lab services were stopped. All four parent image hashes matched and all lab ports closed.

| File in `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.27.exe` | Unsigned Windows x64 | `cfec2ba1760bdaea8ff946903af9d0eda98472cb790aee41ab5773d35629ba6c` |
| `ezPos-0.10.0-rc.27-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `01c854f87b427c45d5fcd8075667e5bec47e3bb7339063a3a7c11074e61d0891` |
