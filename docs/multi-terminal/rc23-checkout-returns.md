# RC.23 · Package prices and returns on Windows and Android

Isolated software rehearsal on 22 December 2026, based on [RC.22](rc22-packaged-quotations.md) at `611dc4cd`. Production rollout stays on hold. Physical equipment, production signing, live payments and field acceptance remain deferred.

## Cashier workflow

1. Select an untracked package in the connected register. Enter the agreed price **per package** and a reason using the existing price override permission. Check the unit label, quantity and total. The override travels with the line through a hold and quotation.
2. For a return, find the completed counter invoice at the original branch. Select the line and check its remaining stock quantity. Changing the line or unit resets the entry.
3. For a weighed item, enter a positive quantity with up to three decimal places. For a packaged sale, enter loose pieces or select whole packages. Check the restock preview before confirming with a reason and manager PIN. For example, one box sold as three pieces restores three pieces.
4. Confirm the refund and any reduction in the customer's outstanding balance. After an interruption use the existing transaction recovery control before starting another return.

## Scope and compatibility

- The existing native advanced checkout and return flags, permissions and receipt limits still apply. Whole packs use the factor on the sale. The server checks the factor and base quantity against the selected invoice under lock. Loose returns remain possible if fewer than one full pack remains. The refund ledger receives stock units once.
- The original invoice stores the conversion factor. Unit labels come from the current catalog. Older invoices lack a separate weight flag. For untracked, unpackaged lines the register uses the current weight setting or a fractional sold quantity. A whole-number weight sale may therefore lose fractional eligibility if the setting is later disabled.
- The new unit selection applies to returns. Exchange quantities, tracked packages, delivery reversals and offline refunds have no expanded support in this release. No schema migration or web checkout change is required.

## Verification

| Check | Observed result |
| --- | --- |
| Backend | All 206 integration tests across 20 suites passed. Both register types exercised partial returns of 0.125 and 0.250, receivable reduction, cash repayment, rejected over-returns, retry recovery and a two-piece pack after its catalog factor changed to three. |
| Shared and installed code | 32 shared, 14 desktop and 66 mobile tests passed. The four cross-platform allowance cases passed. Backend build, register type checks and web build passed. |
| Windows x64 | Verified the extracted installer against 73 payload files and 376 offline assets. The packaged app restored a BDT 159 override from a hold, converted its quotation and returned the box. The ledger recorded one BDT 159 refund for three pieces. Stock went from 12 to 9 and back to 12, then to 10 after two simulated payment sales. The first run exposed a SQL delimiter error in the test. The corrected rehearsal passed from a fresh fixture. |
| Android emulator | Upgraded RC.22 in an isolated overlay. Overrode a BDT 27 box to BDT 26, saved a quotation and a separate hold, accepted the quotation and took cash. One sale and one whole-box refund restored stock from 27 to 30. The shift closed with BDT 0 expected, counted and difference. All four basket operations were acknowledged. |
| Existing web POS | 677 tests in 133 files and 11 browser scenarios passed, including checkout, cashier isolation, payment recovery and queue recovery. |

Lab evidence is in `D:/ezposzcode/c23lab`. See `source-hashes.json`, `proof-hashes.json` and the two reconciliation logs. Both fixture databases were local. The provider used simulated responses. Lab listeners were stopped. All four Android parent image hashes, 40 RC.22 evidence records, 2,728 frozen RC.6 files, both sealed retired profiles and the recovered receipt checks matched. Both former TEMP directories remain absent.

Automatic review blocked bulk removal of generated build files. Cleanup used lossless NTFS compression of generated lab files and removed only installer duplicates after comparing SHA-256 with retained candidates. All 11 retained installers were verified again, including RC.23. The duplicate files accounted for 1,343,212,379 bytes. Free space across both drives increased by about 1.81 GB after building the candidates. Each drive still has only about 2 GB available.

## Lab artifacts

| File under `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.23.exe` | Unsigned Windows x64 | `105fdec234606c01f1ab84ee7aade9398d070433b6b9f0ae26411e3557ec9de7` |
| `ezPos-0.10.0-rc.23-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `4837e56931cd8966b9437ebf9d6a3376d7d00931e1eae45932744db489e3edba` |
