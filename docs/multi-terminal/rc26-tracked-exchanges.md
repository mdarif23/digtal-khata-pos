# RC.26 · Batch and serial selection for exchanges

Isolated lab qualification on 22 December 2026, based on [RC.25](rc25-partial-exchanges.md) at `0c9d610b`. Production rollout remains on hold. Physical equipment, live payment processing and production signing remain deferred.

## Counter workflow

1. On a connected register, add the replacement goods for the original customer. Choose the batch or each serial number from stock in the current branch. Check the labels against the goods.
2. On Windows open **Payments & returns**. On Android review the basket, get a server quote and choose **Exchange selected stock**. Choose **Exchange** and check the selection against the replacement basket.
3. Find the original fully paid cash invoice. Select the lines to restock. Use **Add another line** to combine lines. Eligible untracked lines still support partial quantities.
4. Enter the signed cash difference, reason and manager PIN. A positive amount collects cash. A negative amount pays cash out. Confirm once. If interrupted, recover the saved operation before moving cash again. Keep the replacement invoice for subsequent returns.

## Controls and limits

- The register needs advanced checkout, tracking for its platform, exchange access and inventory visibility. The server checks the selection inside the transaction before returning the original stock. It verifies the reviewed total, customer and settlement. A failed exchange rolls back the stock and refund together.
- Use one line per tracked variant, with whole base units from one batch or a distinct serial per unit. The selected batch is consumed explicitly. Sold serials link to the replacement invoice line and feed warranty creation. Untracked packages retain the selling unit, factor, quantity and price for later returns.
- Tracked replacements require an online cash exchange. Offline and replicated shop operation, delivery, additional charges, manual price overrides and tracked packages remain excluded. This change does not enable partial returns of tracked lines or expand tender refund limits. The web exchange workflow retains its existing rules. No migration was added.

## Qualification results

| Check | Result |
| --- | --- |
| Backend | Build and 206 integration tests in 20 suites passed. Both installed platforms exchanged goods for a batch, a serial and an untracked pack. Retrying and recovering returned the same receipt. A subsequent BDT 45 return restored the tracked stock. Disabled tracking, missing or duplicate selections, missing review totals, tracked packs and an incorrect settlement were rejected. |
| Shared and platform code | 36 shared, 14 Windows and 68 Android tests passed. Type checks passed. |
| Windows | Verified all 73 extracted files and 376 offline assets. The packaged register returned BDT 171.50 from a BDT 259 invoice, then exchanged another 0.5 unit worth BDT 50 for BDT 200 of stock. It collected BDT 150. Batch EX-FIRST stayed at two units and EX-SECOND fell to one. EX-SN-2 linked to invoice INV-2026-000004. EX-SN-1 remained available. Card and QR quotation payments used the mock provider. The disposable Windows shift was left open. |
| Android | Upgraded the emulator from RC.25. Converted a BDT 20 quotation to a cash sale and exchanged both lines for mug MUG26-2 at BDT 25. Both original stock counts returned to 30. MUG26-1 remained available. The replacement had zero due. Exactly one exchange and BDT 5 additional cash were recorded. The shift closed at BDT 25 with zero difference. |
| Existing web POS | Production build, 677 unit tests in 133 files and 11 browser scenarios passed, including cashier isolation, lost checkout responses, payment recovery and queue recovery. |

## Local evidence

`D:/ezposzcode/c26lab` contains the two reconciliation logs, installer checks, emulator walkthrough, test logs and source and evidence hash manifests. All 42 RC.25 evidence records and 2,728 frozen RC.6 files matched. Both retired profiles matched their sealed inventories, recovered receipts, metadata and sidecars. The retired temporary directories remain absent. Lab services and the emulator stopped, all lab ports closed and the four parent image hashes matched.

| File in `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.26.exe` | Unsigned Windows x64 | `f88c5627e2f04fca6266e89da181cee33bb71f1ba0135d4de79d40900cd7ce4a` |
| `ezPos-0.10.0-rc.26-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `a4ffd6aa5cd34f6955b5f231ae840a80f3413b6d2491c9122b5fc9c9deb465b4` |
