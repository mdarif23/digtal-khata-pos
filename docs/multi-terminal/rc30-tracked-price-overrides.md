# RC.30 · Price overrides for tracked payments

Isolated lab run on 22 December 2026, based on [RC.29](rc29-tracked-delivery.md) at `0f4214b8`. All provider responses were simulated locally. Production rollout is on hold. Hardware acceptance, live payments and production signing are deferred.

## Counter workflow

1. On a connected register, select a batch or individual serial numbers in whole base units. Use one line per tracked variant.
2. On Windows select **Override price**. On Android use **Edit basket**. Enter a positive unit price with at most two decimal places and give a reason. Review the stock selection, price and reason together.
3. Select a customer for a due, credit or points payment. Add any delivery details and named charges. Get a current quote, then choose the payment type. Check the total and any cash split before confirming.
4. For card and Bangla QR wait for the invoice before releasing stock. After an interruption use **Check original transaction** to recover the original payment. Reconcile any payment in review before starting another.

## Authorization and recovery

- A tracked basket with a manual price requires the server's `trackedPriceOverride` capability alongside tracking, sale, pricing, advanced checkout and the cashier's `pricing.price_override` permission. The server rechecks these at payment initiation. Tender and delivery permissions apply separately. Older servers omit the new capability.
- The existing sale engine checks the selected stock, minimum price rules and reviewed total. The verified payment preflight now receives the cashier's override permission for tracked stock. Completion uses the authorized payload. The sale line records the price and manual adjustment reason.
- Tracked packages, offline or replicated tracked checkout, and exchanges with price overrides remain excluded. There is no database migration or change to browser checkout permissions.

## Software validation

- Backend build, type checks and 206 integration tests passed. Three focused cases covered both platforms, including disabled pricing, malformed or missing reasons, stale totals, customer due and verified payment recovery. A separate rerun after adding a permission revocation check confirmed that a cashier could still use tracked verified payments but could no longer submit a price override.
- Shared tests (40), Windows tests (14), Android tests (76), web POS tests (677 across 133 files), the production web build and 11 browser scenarios passed. Browser checks included lost replies, cashier isolation and queue recovery.
- The Windows installer matched 73 extracted files and 376 offline assets. Both tracked sales included a BDT 110 batch price with reason `Lab rate`, a BDT 100 serial and BDT 5 packing. The delivery added BDT 30. Each payment held both stock lines before capture. The disposable Windows shift stayed open.
- The Android emulator upgraded from RC.29. With one hold and zero sales, the app was force-stopped during the BDT 43.50 QR payment. Restart restored the original reference. The invoice retained the serial's BDT 28.50 price, reason `SerialRate`, BDT 10 delivery and BDT 5 packing. The second sale recorded BDT 32 with reason `BatchRate` and BDT 5 packing. MUG30-1 and both TIN-FIRST units remained available. The shift closed with BDT 5 expected and counted.

| Register and selection | Invoice total in BDT | Settlement in BDT |
| --- | ---: | --- |
| Windows delivery · EX-FIRST and EX-SN-4 | 245.00 | 230 card + 15 cash |
| Windows pickup · EX-FIRST and EX-SN-3 | 215.00 | 215 Bangla QR |
| Android delivery · MUG30-2 | 43.50 | 43.50 Bangla QR |
| Android pickup · TIN-SECOND | 37.00 | 32 card + 5 cash |

All four invoices had one provider capture, zero due and no remaining holds.

## Lab records

`D:/ezposzcode/c30lab` contains source and evidence manifests, simulator and build logs, both reconciliation reports and the Android recovery walkthrough. All 45 RC.29 proof records, 2,728 frozen RC.6 files, both retired profile archives, recovered receipts, metadata and sidecars matched. The retired temporary directories remained absent. The emulator and lab services stopped, the four parent image hashes matched and all lab ports closed.

| File in `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.30.exe` | Unsigned Windows x64 | `3f9a7612f1f76aba02f646d3ecb293430040e1a254ba30cac7666ec8b703e1f8` |
| `ezPos-0.10.0-rc.30-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `539438a1c80ccf4d0c90fe4f2d4e437d25c35ea8b23d50f56c0f6c3cb6526d5c` |
