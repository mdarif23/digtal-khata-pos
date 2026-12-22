# RC.22 packaged quotations

This isolated candidate builds on [RC.21](rc21-verified-quotations.md) at `93e4b8a9`. Only connected pilot registers are in scope. Production rollout, physical terminals and live payment processing remain on hold.

## Cashier rehearsal

1. Open a connected Windows or Android shift. Choose a selling unit such as a three-piece box. Add a loose piece of the same product to exercise both units on one document.
2. In **Holds and quotations**, select **Review quotation**. Check the name, number of boxes, pieces per box, selling price per box, discounts, taxes, fees and total before saving the draft. A quotation takes no payment and makes no stock movement.
3. Finish or clear the current basket before converting. Reopen the quotation on a compatible register at the same branch. Confirm that the label shows the selling unit and factor. Mark the quotation sent or accepted.
4. Use the available cash, customer split or verified payment controls. For a verified payment, follow the [recovery procedure](rc21-verified-quotations.md) and keep the original reference. Never collect twice. Use simulated responses only in the lab.
5. Open the linked receipt and check the entered quantity and unit. One box of three plus one loose piece must deduct exactly four pieces. Only the cash portion enters the drawer.

## Compatibility and failure handling

- The API advertises packaged quotations when the advanced register and pricing settings allow them. Older APIs can still hold eligible packages. Conversion of a packaged quote requires a capable installed register. The web POS can still view the labeled document. Editing or converting a document that depends on saved native pricing instructions requires an installed register or a new draft. This protection also covers zero-discount tracked, delivery and override quotations.
- The existing sale service resolves prices. The quotation uses entered units and retains the original pricing instructions separately from allocated document discounts. A carton at BDT 26.99 for three pieces remains BDT 26.99. Base quantities are calculated by checkout. Matching preserves the order of separate selling units within the same variant.
- If the selling unit, factor or price changes, check the catalog and review a fresh quotation. If the processor has already confirmed payment, reconcile the original reference in finance before considering a replacement. The lab exercises a resize during payment followed by a recorded external refund.
- Whole, untracked packages are supported. Fractional packages, manual package price overrides, tracked packages, clearance and manual VAT remain excluded. The document must reproduce the checkout total to the cent. Offline allowances and database schema are unchanged.

## Lab verification

- All 206 backend tests passed in 20 suites. Windows created a carton at BDT 26.99 plus a loose piece at BDT 10, and Android settled the BDT 36.99 document once. The tests exercised duplicate submissions, unsupported clients, changed package sizes and prices, package barcodes, verified card and QR payments, and a resize after payment initiation that required finance review.
- Shared tests passed 31 of 31, Windows 14 of 14, Android 66 of 66 and cross-platform allowance checks 4 of 4. Type checks and builds passed. The web browser suite passed 11 of 11. The initial web unit run had five failures in four files while builds were running. The full rerun passed all 677 tests in 133 files with unchanged timeouts.
- The Windows installer matched the 73 extracted files and 376 offline assets. A retrieved box was quoted, accepted and paid in cash at BDT 165. The receipt recorded one box and inventory fell by three. After two more single-item sales stock was 7 of 12. Playwright returned success. The child npm servers logged nonzero exits during teardown after the assertion checks.
- The Android emulator upgraded from RC.21 on a private writable overlay. The original emulator images retained their hashes. A BDT 27 three-piece box quotation was paid with BDT 7 cash and BDT 20 simulated Bangla QR. The app recovered the same pending reference on cold restart. The linked receipt showed one box. There was one processor initiation, one sale, 27 of 30 pieces remaining and a BDT 7 drawer with zero difference.
- All 38 RC.21 evidence records, 2,728 frozen RC.6 files, both sealed retired profiles and recovered receipt checks matched. Both original TEMP directories remain absent as previously documented. Lab services were stopped and the test ports checked.

## Candidate files

Local evidence lives under `D:/ezposzcode/c22lab`. The source and evidence manifests are `source-hashes.json` and `proof-hashes.json`. Both builds are for isolated lab use only.

| File in `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.22.exe` | Unsigned Windows x64 | `54c64b132c3cea6404436fea508733098290855a966da8e7f06ef8eda8eff38a` |
| `ezPos-0.10.0-rc.22-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `24f718509ed6a8473f7a170e8bba9d1b5f18bd19632e0c4941d83827728f5e62` |
