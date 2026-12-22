# RC.25 · Partial exchanges on Windows and Android

Isolated lab qualification on 22 December 2026, based on [RC.24](rc24-multiple-lines.md) at `16941dee`. Production rollout remains on hold. Physical equipment, live payment processors and production signing remain deferred.

## Cashier workflow

1. Add the replacement items and select the original customer, if any. On Android request the server quote and open **More payments**. On Windows open **Payments & returns**.
2. Choose **Exchange**, find the original counter invoice and select the line. An untouched line defaults to the full sale quantity. Choose **Exchange part of this line** for a smaller amount. After a partial return or exchange, the remaining quantity is shown and the cashier must enter a new amount.
3. Enter loose units, a whole package count or up to three decimals for a weighed item. Check the restock preview. Use **Add another line** to combine full and partial quantities. Changing the selection, unit or quantity clears the previous settlement and PIN.
4. Enter the cash difference for all selected goods. Use a positive amount to collect cash and a negative amount for a payout. Bengali numerals and the Unicode minus sign are accepted. Check the reason, manager PIN and exact difference before confirming.
5. If the reply is interrupted, recover the original operation before moving any more cash or starting another exchange. Record the replacement invoice. A later exchange against the same original line gets its own receipt.

## Limits and accounting

- The original must be a completed, fully settled cash counter sale in the active branch. Advanced checkout and exchange permissions are required for partial quantities. The original selling factor controls whole packages. The server verifies each selected line under lock and checks available quantities against previous refunds.
- Partial exchange applies to untracked goods. Tracked replacements, delivery exchanges, offline reversals, non-cash exchanges and price overrides on replacement items remain outside this release. A cashier still enters the difference manually. The server recalculates the original refund allocation, replacement total and settlement before committing.
- Existing whole-line requests keep their previous format. Older servers do not advertise partial exchange. The shared refund ledger allocates cumulative value and rounding. A duplicate or excessive quantity, changed price or incorrect difference cancels the transaction. Native retries use the exact stored operation receipt. The web workflow retains its existing full-line exchange behavior. No migration was introduced.

## Results

| Check | Observed result |
| --- | --- |
| Backend | Build and 206 integration tests across 20 suites passed. Both installed register types exchanged one two-piece package and 0.125 of a weighed item, then the remainder. The first operation paid BDT 5 out. The second collected BDT 5. Both original references recovered distinct receipts. Over-returns, stale package factors, duplicate or unrelated lines, unsettled invoices, disabled access and a wrong payout were rejected. |
| Shared and platform code | 35 shared, 14 Windows and 68 Android tests passed. Type checks passed. The Android SQLite restart drill rejected a reversed payout sign, then recovered the correct receipt without a second write. |
| Windows installer | Verified the installer, all 73 extracted files and 376 offline assets. After a BDT 171.50 return including 0.125 of tea, the packaged register exchanged 0.5 more from the same invoice for a BDT 60 replacement. The recorded exchange credit was BDT 50 and cash collected was BDT 10. Final stock was 8.875 for tea and 9 for the second item after two simulated processor sales. |
| Android emulator | Upgraded RC.24 to RC.25 in a separate overlay and used a distinct lab shop. A BDT 20 sale was split across two exchanges. The first exchanged a whole line plus 0.75 of the other for BDT 12.50 of replacements and paid out BDT 5. Only 0.25 remained available. Its BDT 2.50 credit and BDT 7.50 cash funded the next BDT 10 sale. Both replacements linked to the original. Stock ended at 29 and 28.75. Expected and counted cash were BDT 22.50 with zero difference. |
| Existing web POS | Production build, 677 tests in 133 files and 11 browser scenarios passed, including checkout, cashier isolation, queue and payment recovery. |

## Local evidence

The lab is at `D:/ezposzcode/c25lab`. It contains source and proof hash manifests and both reconciliation logs. All 41 RC.24 evidence records, 2,728 frozen RC.6 files, both sealed retired profiles, recovered receipts, metadata and sidecar checks matched. The retired TEMP directories remain absent. The lab services and emulator were stopped. Parent image hashes and lab ports were checked.

Before building, 657 duplicate Windows staging files in nine older labs were removed after matching the independent installer extractions and verifying the retained installers. This increased available disk space by about 2.61 GB. All retained files were checked again. New build outputs use some of that space. The RC.25 staging installer was also removed after checking the candidate. Generated Android build intermediates were losslessly compressed with before-and-after hash checks. Ten older Gradle output APKs matched the retained candidates and their evidence manifests. Their duplicate copies were removed, then the candidates were verified again. Available space after building and final cleanup was approximately 2.2 GB on C: and 2.1 GB on D:.

| Lab file in `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.25.exe` | Unsigned Windows x64 | `4c14434e7deb09df4bc3f28f1eedbee7c9844bb47abf1274e15062dcd087a0df` |
| `ezPos-0.10.0-rc.25-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `f3099e6b721079258749392be9ba3d5753394f3a0811039d91515062fc56f91f` |
