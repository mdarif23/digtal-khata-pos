# RC.24 · Multiple invoice lines and weighed exchanges

Isolated software rehearsal on 22 December 2026, based on [RC.23](rc23-checkout-returns.md) at `ef7ee4f7`. Production rollout stays on hold. Physical equipment tests, live provider acceptance and production signing remain deferred.

## Using the connected registers

1. For a return, open **Payments & returns** on Windows or **Returns and voids** on Android. For an exchange, first add replacements to the basket. On Android request a server quote and choose **More payments**.
2. Find the original counter invoice. Select the first returnable line. For a return, choose base units, a whole package or an eligible weight. Check the stock quantity. Exchanges take whole original lines only. Previously returned or partly returned lines are excluded from exchanges.
3. Select **Add another line** to keep the current selection and pick another. The current selection is included when confirming. Remove a saved row to change it. Changing invoice text resets all selections. Check the final list, including the current line.
4. For an exchange, enter the cash difference for all selected lines. A positive number means collect cash. A negative number means pay cash out. For example, exchanging BDT 20 of goods for a BDT 25 replacement requires BDT 5. Enter the reason and manager PIN and confirm once.
5. If the result is interrupted, check the original transaction before collecting or refunding anything again.

## Behavior and limits

- With advanced checkout enabled, the updated API advertises multiple selection on invoice lookup. Each operation accepts up to 100 distinct lines from the same invoice. A single line retains the previous request format. An older API keeps the single-line workflow.
- The server checks invoice scope, permissions, original tenders, quantities, historical pack factors and remaining stock. A bad selection fails the whole transaction. Receivable reductions and payout allocation use the existing refund service.
- Weighed replacements require an active, untracked, weight-enabled base item, a current reviewed total and the original customer. The server checks the replacement total and exact settlement in the exchange transaction. The existing cash-only exchange rules remain. Partial exchanges, tracked replacements, overrides on replacements, delivery exchanges and offline reversals remain outside this change. No schema migration was added.

## Lab evidence

| Check | Result |
| --- | --- |
| Backend | Build and 206 integration tests across 20 suites passed. The installed-register drill exercised both platforms, a mixed box and weight refund, one exchange with a weighed replacement, retries, mismatched factors, duplicate or foreign lines, an incorrect reviewed total and a fractional ordinary replacement. Stock and cash reconciled. |
| Shared and client code | 34 shared tests, 14 Windows tests, 67 Android tests and all three client type checks passed. |
| Windows x64 | Verified 73 installer payload files and 376 offline assets. The packaged rehearsal converted a BDT 259 quotation and recorded a single BDT 171.50 refund for one three-piece box at BDT 159 and 0.125 of loose tea at BDT 12.50. The box stock returned to 12, then reached 10 after separate simulated QR and card sales. Loose tea ended at 8.375. |
| Android emulator | Upgraded from RC.23 in a separate overlay. Sold two lines for BDT 20 cash. Exchanged both for 2.5 units worth BDT 25. The database showed one refund with two lines, one linked replacement sale and BDT 5 additional cash. Stock ended at 30 and 27.5. Expected and counted cash were both BDT 25. |
| Web POS | Production build, 677 tests in 133 files and 11 browser scenarios passed. Coverage included cashier isolation, checkout, payment recovery and queue recovery. |

The upgraded Android register initially showed the previous RC.23 receipt from its local journal. The fresh lab database reused the same server address and identity values. The receipt was absent from the new ledger. An additional SQLite restart test verified recovery by the original reference and isolation across a different origin, destination, installation, business, branch, terminal or user. When reseeding a lab at the same address, use a distinct identity or a fresh emulator profile if separate local history is needed.

The first Android build exhausted space on C:. The successful retry used D: for generated app output. Generated lab files were losslessly compressed and RC.24 build caches relocated with hash checks. After stopping the emulator and lab services, about 2.26 GB remained on C: and 1.89 GB on D:. All four parent image hashes, 44 RC.23 evidence records, 2,728 frozen RC.6 files, both sealed retired profiles and recovered receipt checks matched. The two former TEMP directories remained absent. Lab ports were closed.

## Candidate files

The local evidence directory is `D:/ezposzcode/c24lab`. See `source-hashes.json`, `proof-hashes.json` and both reconciliation logs. The candidates use local test infrastructure and simulated payment providers.

| File under `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.24.exe` | Unsigned Windows x64 | `b27952cd037812b7e51e5bdc03a2c2f7b0b3425dfeb62fc323a92b11cf77b805` |
| `ezPos-0.10.0-rc.24-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `060eec49b1998d41329f5b93df1aac3b41156ffccd318c65980e4c78b966572d` |
