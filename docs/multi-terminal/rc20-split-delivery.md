# RC.20 delivery holds and split quotation payments

Isolated software lab, 22 December 2026. Based on [RC.19](rc19-advanced-baskets.md) at `32ec5281`. Hardware acceptance, live providers and rollout remain on hold.

## Cashier rehearsal

1. On an enrolled Windows or Android counter, open a shift, choose a customer and add items. Set the recipient and delivery zone, then add any packing or service charges. On Windows, close the payment dialog without collecting money.
2. Choose **Holds and quotations**, name the basket and choose **Hold basket**. The hold reserves no stock. On another compatible register at the same branch, use an empty basket to retrieve it. Check the buyer, recipient, charges and stock selections before opening it. Review live pricing and the current delivery fee before payment.
3. Review and save a quotation. Use **Mark as accepted** or **Mark as sent** after customer review. Finish or clear the original basket before conversion. A draft leaves the original basket in place.
4. Open the approved quotation, check the customer and total, then choose exact cash or a cash split. Enter the cash collected. The other portion is the remaining balance. Confirm the method, amount and any points shown. A customer due creates a partially paid invoice. Store credit and points settle the balance.
5. After a connection interruption, check the saved result and linked receipt before collecting anything again. Count only the cash portion in the drawer.

## Scope and safeguards

- Use the connected RC.19 flags. Update the lab API before the clients. Customer and delivery holds require advanced baskets and customer view permission. Delivery and named charges also require native delivery and connected pricing. No migration or change to offline allowances is required.
- Extended holds use the existing JSON snapshot. The hold list exposes a delivery indicator without contact details. Older registers and ordinary web holds exclude these snapshots. Retrieval checks permissions, the active zone, customer and selected inventory before deleting the hold. A pending result belongs to its original cashier and installation. Acknowledgement removes the recipient and customer from the operation result.
- Split conversion requires a linked customer, an open shift, quotation conversion permission and `EZPOS_NATIVE_SPLIT`. Enable `EZPOS_NATIVE_DUE` for customer due or `EZPOS_NATIVE_CUSTOMER_PAYMENTS` for eligible owner redemptions. The normal trade permissions, ledger rules, credit limits and loyalty program apply. The server calculates the remainder and checks the reviewed point amount under lock.
- The sale, stock, payment entries, quotation link and recovery result commit together. A repeated request with the same key and payload returns the first invoice. Changing the cash amount under that key is rejected.
- The split requires positive cash below the total plus one supported method. Hosted card and QR remain in the verified checkout flow. Quotation conversion does not accept a manually asserted electronic payment. Packs, manual VAT, clearance and approvals outside the RC.19 basket model remain separate workflows.

## Software validation

| Area | Evidence |
| --- | --- |
| Backend | 176 distinct cases passed across 16 suites. The first run passed 170 of 173. A new loyalty fixture interfered with later register tests. After fixing its cleanup, all 25 installed-session tests and the three internal pilot cases passed together. See `final-integration.log` and `installed.log`. |
| Cross-register API | Both handoff directions restored the buyer, address, charges, override, batch and serial. A disabled zone blocked retrieval without consuming the hold. Disabling delivery blocked replay. A changed points amount, unavailable serial, changed fee, disabled split flag and reused key with different cash were rejected. Two concurrent due requests returned one invoice. Both drawers balanced. |
| Packaged Windows | Retrieved 0.375 units at BDT 80 with buyer, delivery and packing. One ordinary checkout and one separate quotation conversion each totalled BDT 65, with BDT 25 cash and BDT 40 due. Full cash entered as a split was blocked. Both receipts together reduced stock from 10 to 9.25. |
| Android emulator | First boot stalled in Android system UI under load. Restarted the same emulator with 4 GB of memory. Retrieved a delivery hold, saved and accepted the BDT 25 quotation and collected BDT 10 cash plus BDT 15 store credit. A cold app restart before acknowledgement recovered the original invoice. One sale reduced tea stock from 30 to 29 and credit from BDT 20.50 to BDT 5.50. All five basket operations were acknowledged, with no recipient left in the hold or retrieval result. Drawer difference was zero. |
| Existing web POS | All 11 checkout and queue browser cases passed. The first unit run passed 674 of 677. Two tests in the refund queue hit the five-second timeout while compiling both apps and a third could not find an option. All four tests in that file passed in isolation with unchanged timeouts. See `win-webunit.log` and `refund-retest.log`. |
| Other checks | 28 shared, four allowance, 66 Android workspace and 14 desktop tests passed. Backend, Android, desktop and POS TypeScript checks passed. The web production build was compiled only in the lab. |

## Preserved evidence

All 2,728 frozen RC.6 files and 34 RC.19 evidence hashes matched. Both retired profiles' original Windows Temp directories remain absent, as reported in RC.19. The independent sealed checks verified both copies (66 files and 27 directories each), recovered receipts, metadata and sidecars. The original-directory exception remains open. Keep both profiles retired.

## Lab candidates

Both files are in `D:/ezposzcode/c20lab/candidate`. The unsigned Windows installer matched all 73 extracted files and 376 offline assets. The Android x86_64 build trusts the isolated lab certificate and uses debug signing. APK v2 verification passed.

| File | SHA-256 |
| --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.20.exe` | `612e2f33cafc209ddebad829b479fb11150c19940f02e5b1bcdf868549d080ac` |
| `ezPos-0.10.0-rc.20-lab-x86_64.apk` | `730a2f1724ff86d196b3b25bb0f5a87740a27967e930e6283a4b2f4fd7bf47d5` |
