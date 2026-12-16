# RC.9 · Native checkout and receipt history

16 December 2026 · Isolated lab · Hardware deferred · Production rollout on hold

RC.9 extends [RC.8](rc8-holds-and-quotations.md). The connected Windows and Android registers can convert eligible quotations and look up counter sales. Android can sell selected batches and serialized units for cash. The [RC.6 baseline](rc6-baseline.json) stays frozen. The existing PC demo retains its applications and data.

## Cashier guide

1. **Convert a quotation** on a connected register with an open assigned shift and an empty basket. Open **Holds and quotations**, find the sent or accepted quotation by number and check its lines and total. Choose **Convert to cash sale**. Confirm once, only after receiving exact cash. Check the linked invoice, then press **Done**. Use the web workflow for edits, discounted or fractional lines, tracked quotations and other tenders where supported.
2. **Recover after an interruption** by reopening **Holds and quotations** on the same installation with the same account. Check the pending result or open the converted quotation and choose **View linked receipt**. Verify the original payment before attempting any new transaction. Never collect cash twice.
3. **Select Android stock** with **Choose batch** or **Choose serials**. Search by number or load more stock. Select one eligible batch per variant and enter a whole base-unit quantity, or choose up to 100 distinct serials per variant across eligible lots. Press **Apply selection**. Verify the identifiers on the payment review. This requires online cash checkout and inventory viewing permission. Offline checkout, replicated shop mode, tracked holds and policies requiring a physical label scan remain outside this flow.
4. **Find a receipt** in **Holds and quotations → Receipt history**. Search by part of the invoice number or load more records in groups of 20. Open the invoice to check status, items, serials, totals, payments, change and due. Owners and managers can see their branch. Other authorized cashiers see their own sales on that terminal. History covers connected POS records and excludes counter delivery. The local recent cash list remains available separately.

## Controls

The lab used the [RC.8 basket schema](../../ezPosBackend/drafts/native-baskets-pilot.sql) and native prerequisites. The new switches `EZPOS_NATIVE_CONVERSION`, `EZPOS_NATIVE_RECEIPTS` and `EZPOS_ANDROID_TRACKING` default off. No new migration, change to offline allowances or production configuration was required.

Conversion requires quotation view and conversion rights alongside register, product and sale permissions. Customer quotations require customer viewing permission. The sale transaction checks shift, quotation version, status, expiration, total and inventory. It commits the sale, stock, drawer entry, quotation link, audit and recoverable result together. Receipt reads require sales viewing rights and omit contact details and payment references. Android binds selected stock to the reviewed payment and checks it again on sale.

## Validation

| Area | Result |
| --- | --- |
| Web POS | 672 unit and 10 browser tests passed, including checkout, hold and retrieval, and queue recovery. |
| Backend and shared code | 28 integration and 20 shared and boundary tests passed. Coverage includes concurrent conversion, receipt visibility and invalid stock selections. |
| Windows | 13 unit and two packaged application tests passed. Verified conversion, linked receipt, pagination beyond 20 invoices, search, replacement and RC.8 upgrade and rollback. The replacement run reconciled 23 sales for BDT 2,300. |
| Android | 57 automated tests passed. The x86_64 emulator walkthrough below ran separately. |

All 802 automated tests passed. Backend, web, desktop and mobile TypeScript checks passed. A cursor type correction after the Windows build produced identical transpiled JavaScript. The installer payload matched all 73 Windows files and 375 offline assets. The APK passed v2 signature verification.

### Android reconciliation

The emulator sold one unit from the later batch LOT-TEA-2 and serials SN-MUG-1-1 and SN-MUG-2-2 for BDT 30. History displayed both serials. The earlier batch remained at two and one unit remained in each selected lot. Both unselected serials stayed in stock.

A seeded sent quotation, QT-RC9-LAB, converted to INV-2026-000002 for BDT 10. Forcing the app closed before **Done** and reopening the menu recovered that same receipt. The converted record reopened the linked invoice. The database contained one acknowledged conversion, two distinct invoices, two payment keys, two payments, two drawer sales and three inventory movements. Expected and counted cash were BDT 40 with zero difference, due, reservations and hardware commands.

### Evidence exception

All 2,728 RC.6 files verified. The original retirement verifier **failed** its exact directory comparison. Both retired temporary profiles lack five empty directories each under `Cache` and `blob_storage`. A separate read-only comparison confirmed all 66 original files per profile match their sealed copies, both complete sealed trees match their pins, and both recovered receipts and metadata verify. The cause of the directory loss is unknown. The original profiles, evidence and verifier were left untouched. Both terminals remain retired. Do not launch or re-pair them.

## Lab artifacts

The RC.9 API, PostgreSQL instance and emulator were stopped. The existing PC demo remained separate. Under `D:\ezposzcode\c9lab`, see `proof-hashes.json`, `source-hashes.json`, `retired-evidence-diff.log`, `android-reconciliation.log`, `pilot-final.log`, `win-final.log` and `web-final.log`.

| Lab build | SHA-256 |
| --- | --- |
| Unsigned Windows 0.9.1-rc.9 installer | `e462dc7f55b91e0263b800537923de853d66d3697edfd1860dd786f64cc22f5f` |
| Android 0.10.0-rc.9 x86_64 APK with test signing and local TLS trust | `77aeec2d1c01790c99177a51a910338daa9218eb8203e9f9880106fd508cd934` |
