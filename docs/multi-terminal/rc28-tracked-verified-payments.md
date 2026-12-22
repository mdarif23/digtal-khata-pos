# RC.28 · Verified payments for tracked stock

Isolated lab qualification on 22 December 2026, based on [RC.27](rc27-tracked-customer-payments.md) at `5d7be8bc`. Production rollout remains on hold. All provider responses were simulated locally. Physical equipment, live gateway checks and production signing remain deferred.

## Counter workflow

1. On a connected register select the exact batch or individual serial numbers. Confirm the physical labels and the total. Both walk-in and named customers are supported.
2. On Windows choose **Payments & returns**. On Android review the basket, get a server quote and choose **More payments and exchange**.
3. Choose **Verified card** or **Bangla QR**. If the shift allows a split, enter the cash portion. Check the amount going to the provider and confirm once.
4. For a card, the customer scans the displayed code to open hosted checkout. For Bangla QR, the customer scans with a supported payment app. Keep the goods at the counter while payment is pending.
5. Use **Check original transaction** after payment, a lost reply or an app restart. Release the goods once the original checkout is completed and shows an invoice. If the payment is in review, retain its reference and have finance reconcile it before collecting more money.

## Stock and payment safeguards

- The register requires tracking and advanced checkout, inventory visibility, sale permission, the relevant payment feature and a configured provider. Older servers do not advertise tracked verified payments. The client keeps unsupported tenders out of the menu.
- Every tracked product uses one line in whole base units. Direct tracked payments exclude delivery, extra charges, price overrides, tracked packages and offline or replicated checkout.
- Pricing checks the selected stock. The server checks it again after locking the stock rows for the existing 15-minute payment hold. Batch availability deducts the held units and held serial numbers are excluded from competing checkouts. The selection is read from the persisted checkout lines. No migration was added.
- Provider confirmation consumes the hold and the exact stock in the sale transaction. Failure releases the hold. If a confirmed payment cannot become a sale, it goes to review without silently switching stock. A repeated submission or recovery uses the original payment key.

## Qualification results

| Check | Observations |
| --- | --- |
| Backend | Build and all 206 integration tests across 20 suites passed. Both platforms rejected missing and stale selections, blocked competing web sales of a held serial or excessive lot quantity, released failed holds and routed a paid but expired batch to finance review. Replaying an existing checkout produced no extra initiation or capture. |
| Shared and installed clients | 38 shared and boundary checks, 14 Windows tests and 72 Android tests passed. Type checks passed. SQLite restart cases recovered both verified payment methods by the original key without persisting the payment link or serial selection in the pending journal. |
| Windows installer | All 73 extracted files and 376 offline assets verified. The register held two lines per payment. EX-SN-4 and one EX-FIRST unit sold on invoice INV-2026-000008 for BDT 185 card plus BDT 15 cash. EX-SN-3 and the remaining EX-FIRST unit sold on INV-2026-000009 for BDT 200 via Bangla QR. Each had one capture and zero due. No holds remained. The disposable Windows shift was left open. Prior quotation, exchange and customer payment scenarios also passed. |
| Android emulator | Upgraded RC.27 to RC.28. A BDT 25 sale of MUG28-2 was interrupted after card initiation with one hold and no sale. Restart restored the pending key. Checking it produced one invoice for BDT 20 card and BDT 5 cash. A BDT 30 QR payment held and consumed one TIN-SECOND unit. TIN-FIRST remained at two, MUG28-1 stayed available, both invoices had one capture and no holds remained. The shift closed at BDT 5 with zero difference. |
| Web POS | Production build, 677 tests in 133 files and 11 browser scenarios passed, including checkout, cashier isolation, lost replies and queue recovery. |

The first Windows rehearsal exposed a fixed five-character amount field in the simulator. The POS rejected the malformed BDT 200.00 QR payload without a sale or leftover hold. The simulator now derives the field length from the formatted amount. The full packaged rehearsal passed on a fresh shop with the same installer. After the full integration run, the equivalent test fixture was corrected and the QR case increased to BDT 110. All three focused integration tests passed again. Production QR validation was unchanged.

## Local evidence

`D:/ezposzcode/c28lab` contains source and evidence hash manifests, both Windows rehearsal logs, simulator records, Android pending and restart evidence, build logs and database reconciliation reports. The 35 RC.27 proof records, 2,728 frozen RC.6 files, both sealed retired profiles, recovered receipts, metadata and sidecars matched. The retired temporary directories remain absent. The emulator and lab services stopped, the four parent image hashes matched and all lab ports closed.

| File in `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.28.exe` | Unsigned Windows x64 | `bd8825da2b827719e3bd134644b5c962e2fab9f23a6993dc2e0a4e66d0bf061c` |
| `ezPos-0.10.0-rc.28-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `eb3b22be57f949bb4b3e10452437b9ca27ccf90e021268e6ebc19fcc3bbce8ab` |
