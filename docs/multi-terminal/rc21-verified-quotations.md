# RC.21 verified quotation payments and packaged holds

Isolated lab based on [RC.20](rc20-split-delivery.md) at `0f72d006`. Only simulated processor responses are in scope. Physical devices, live payment acceptance and production rollout remain on hold.

## Cashier rehearsal

1. Open a connected shift. Select a product with a selling package, then choose a whole number of boxes. Save a named hold. A hold takes no payment and reserves no inventory.
2. From an empty compatible till at the same branch, open **Holds and quotations** and retrieve the hold. Check both the unit and the quantity. If the package has changed, ask the manager to check its definition. The register must never silently open a box as a single piece.
3. With an empty basket, open a sent or accepted quotation. Choose **Pay by Card** or **Pay by Bangla QR**. Leave the cash portion empty for full electronic payment. When split payments are enabled, confirm the amount collected in cash and the remaining provider amount. Bangla QR accepts a provider portion from BDT 10 through BDT 500,000.
4. Start payment once. The card code contains the hosted checkout URL. The Bangla QR code contains the provider invoice payload. In this lab the codes are simulated. Do not scan them with a live wallet.
5. Use **Check payment** and wait for a completed receipt. If interrupted, return to the same cashier, terminal and installation, then reopen **Holds and quotations**. Match the transaction reference before continuing. A missing or expired code does not establish failure.

| Payment state | Register action |
| --- | --- |
| Pending | Keep the existing checkout and check again. Collect no additional money. |
| Review | Escalate to finance using the original transaction reference. Do not start another checkout. |
| Failed or cancelled | Confirm the provider outcome, account for any cash already collected and reopen the original quotation. |
| Refunded | Check finance's refund record and the cash portion before reconsidering the quote. |
| Completed | Check the linked invoice and acknowledge it. Count only the cash portion in the drawer. |

## Controls

- Update the isolated API first. Keep the existing basket, quotation, register and trade pilot requirements. Electronic methods also require an eligible configured provider and `EZPOS_NATIVE_CARD` or `EZPOS_NATIVE_QR`. Cash plus an electronic tender requires `EZPOS_NATIVE_SPLIT`. The gateway validates the amount, currency, transaction identity, bank reference and risk result through the existing checkout service.
- The checkout, stock hold, quotation claim and recoverable operation are recorded together before provider initiation. A provider claim has no web crash-reclamation timestamp. The document remains locked during review. A confirmed unpaid outcome or recorded external refund releases only its own revision. A late callback cannot convert a different revision. Verified sale creation and quotation linking are atomic.
- Packaged holds require compatible advanced registers. Pack identity and whole-number factor are checked against the current business, product and variant at hold, retrieval and acknowledgement. A base line and a package of the same variant may coexist. Older registers and ordinary web hold lists exclude packaged holds.
- Quotations still require base units. Tracked packs, fractional packs, pack price overrides, clearance and manual VAT remain outside this workflow. Offline allowances are unchanged. No database migration is required.

## Lab verification

- The backend passed 176 tests in 16 suites. These include both installed clients, competing web conversion, retries, provider review, failure and refund, package changes and mixed base and packaged lines. After the Windows rehearsal exposed the blocked unit picker, three focused integration checks passed again with the final register access policy. Only the read-only selling-unit lookup for a numeric variant was added to the advanced Windows allowlist.
- Shared checkout passed 30 tests, Windows 14, Android 66 and offline allowances 4. Type checks and builds passed. The installed clients used the existing schema and pilot migrations in two separate local databases.
- The extracted Windows package matched all 73 Windows files and 376 offline assets. The rehearsal passed fractional delivery, override, hold, quotation and cash plus due checks. It also retrieved and re-held a box of three. The simulated processor verified two BDT 60 quotations, one using BDT 5 cash plus BDT 55 card and one using BDT 60 Bangla QR. The cashier closed and reopened each pending payment before verification. Both resulted in linked invoices and stock fell from 12 to 10 base units. The test fixture uses prices above its BDT 40 cost so the normal minimum-margin check remains active.

The Android emulator restored one three-piece box as **1 bx** and confirmed BDT 27 with the server. Clearing the basket left all 30 pieces on hand. After a force-stop and cold start during Bangla QR payment, the register recovered the same reference. The processor log showed one initiation. Reconciliation found one BDT 20 invoice, one completed payment, 28 pieces remaining and a closed shift with zero cash difference. The hold, retrieval and payment operations were acknowledged.

All 11 browser scenarios passed, including cash and card recovery, cashier isolation, queue recovery and customer views. Three refund queue tests failed on the first web unit run. All four tests in that file passed in isolation, then all 677 tests in 133 files passed on a full rerun with the original timeouts.

## Lab artifacts

The local evidence directory is `D:/ezposzcode/c21lab`. Compare the candidate files with these SHA-256 hashes before rehearsing. The installer is unsigned. The APK is a debug-signed x86_64 emulator build. Neither is approved for field use.

| File in `candidate/` | SHA-256 |
| --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.21.exe` | `a84f0a26773bbd26f5be912000d56c317ec4b97de6fb69a657ac12b9bf8d290d` |
| `ezPos-0.10.0-rc.21-lab-x86_64.apk` | `0bbdb97d489b6a18f48561b45f047c647ee643bd24429dc8069aa8f054dcccdb` |

`source-hashes.json` records the RC.21 changes relative to RC.20. `proof-hashes.json` covers the source manifest, candidates and validation logs. All 32 RC.20 evidence records and 2,728 frozen RC.6 files matched. Both sealed retired profiles matched with 66 files and 27 directories each. Recovery database hashes, metadata and sidecar checks passed. The two original Windows TEMP directories remain absent as previously recorded.
