# RC.31 · Tracked packs and exchange price overrides

Isolated lab qualification on 22 December 2026, based on [RC.30](rc30-tracked-price-overrides.md) at `10ccf6f7`. Payment responses were simulated locally. Hardware acceptance, live payment processing and production signing remain deferred. Production rollout is on hold.

## Counter workflow

1. On Windows, choose the exact batch or select one serial number for every piece. Use **Change sell unit** to select the pack. On Android, open **Choose batch** or **Choose serials**, choose the selling unit and apply the selection. Verify the pack count and number of pieces before payment.
2. For an exchange, add the replacement goods first. Select the original customer where applicable. On Windows choose **Override price**. On Android use **Edit basket**. Enter the price for the whole selling unit and record the reason. Changing units clears the old price override.
3. Get a fresh quote. Open **Payments & returns** on Windows or **More payments and exchange** on Android, then choose **Exchange**. Find the original invoice, select the returned goods and check their condition.
4. Enter the exact cash difference, the exchange reason and the manager PIN. A positive difference is collected from the customer. A negative difference is paid out. Check both invoice references before handing over the replacement.

## Safeguards and limits

- Connected registers require tracking, inventory visibility and advanced checkout for tracked packs. One line per tracked variant, whole packs, one eligible batch or distinct serials for every piece, at most 100 serials per line. The reviewed pack size travels with the line. The server checks the current conversion, stock, permissions and reviewed total before completing a sale.
- Verified payments reserve the converted piece count. The selected serials or batch remain protected until completion, release or expiry. Holds do not reserve stock. Restored selections require revalidation.
- Exchange pricing requires exchange and price override permissions, enabled pricing, a positive price, a reason and the reviewed customer and total. Existing discount and minimum price checks still apply. The replacement records entered and base prices, quantity, conversion factor and adjustment reason. A pricing audit entry is written within the exchange transaction.
- Delivery and additional charges on exchanges, partial returns of tracked packs, offline tracked sales and replicated tracked sales remain outside this pilot. The checkout contract adds an optional field. No migration was added.

## Validation

| Check | Result |
| --- | --- |
| Backend | Build, type check and 206 integration tests passed. Focused Windows and Android tests covered missing serials, changed pack sizes, disabled pricing, changed totals, incorrect cash differences, duplicate requests, stock restoration, selected batch availability and verified payments. |
| Shared and native | 41 shared, 14 desktop and 77 mobile tests passed. Type checks passed. |
| Windows installer | 73 files and 376 offline assets verified. The first rehearsal found a batch button obscuring the unit selector. The rebuilt app puts tracked stock controls on their own row. Normal clicks completed the full rehearsal. The disposable Windows shift stayed open. |
| Android emulator | Upgraded RC.30 to RC.31. An incomplete two-piece serial pack could not be applied. The shift closed with BDT 64 counted, BDT 64 expected and zero difference. |
| Web POS | Production build, 677 tests across 133 files and 11 browser scenarios passed, including checkout, lost replies, cashier isolation and queue recovery. |

### Reconciliation

- Windows returned BDT 50 of weighed goods and sold one EX-SECOND pack for BDT 210 and one serial pack for BDT 200. EX-SN-2 and EX-SN-5 linked to the same replacement line. The BDT 410 invoice recorded BDT 105 per batch piece and the reason `Exchange pair`. The cash difference was BDT 360.
- Android sold MUG31-1 and MUG31-2 as one BDT 50 cash pack. The exchange returned both serials to stock, sold one TIN-SECOND pack at BDT 64 and collected BDT 14. The line and audit record retained `ExchangeRate`. TIN-FIRST remained at two pieces.
- Android then reserved both returned serials for a BDT 50 Bangla QR resale. A forced app stop and restart restored the original transaction reference. One capture completed the invoice, both serials linked to the resale and no holds remained.

## Lab evidence

`D:/ezposzcode/c31lab` contains the source and proof manifests, both Windows rehearsal logs, Android walkthrough, simulator records and database checks. The 40 RC.30 evidence records, 2,728 frozen RC.6 files, both sealed retired profiles, recovered receipts, metadata and sidecars matched. The original retired temporary directories remained absent. The emulator and lab services stopped, all four parent image hashes matched and all lab ports closed.

| File in `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.31.exe` | Unsigned Windows x64 | `d64617b5b0da1740f90cc3bb8acfde2bfef4010c2ec35d4fdcf7061d5fbc22b7` |
| `ezPos-0.10.0-rc.31-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `e0bd8aae256a8b04f494bd1849ccc293923d80c615a162352bfa2f9a1fbdeb65` |
