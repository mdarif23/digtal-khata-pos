# RC.14 · Discounted payments, holds, quotations and exchanges

22 December 2026 · Isolated lab only · Physical equipment deferred · Production rollout on hold

RC.14 builds on [RC.13](rc13-native-pricing.md) at `5b329272` on `development`. The existing pilot scripts and pricing engine are used. There is no new database migration.

## Cashier workflow

1. Open a connected shift. Add items, then use **Edit basket** to enter line discounts and either a basket discount or a coupon. Check the total on Windows or tap **Get server quote** on Android.
2. For a verified payment, use **Payments & returns** on Windows or **More payments and exchange** on Android. Select card or Bangla QR. For an eligible split, enter the cash portion. The provider receives the remaining amount after discounts. If the response is lost, check the original transaction before collecting more money. A pending request does not confirm payment.
3. For a hold, choose walk-in and open **Holds and quotations**. Name and hold the basket. Retrieve it into an empty register at the same branch. Check the discount, coupon and current price before collecting money. Stock and coupon uses are committed only at checkout.
4. For a quotation, review the displayed savings, VAT and total. Save the draft, mark it sent or accepted, then open it with an empty basket. Confirm the exact cash amount once. A changed price or invalid coupon can require a new quotation. Convert adjusted native quotations on a connected installed register. Web conversion and draft editing of those documents are blocked to prevent applying the allocated savings a second time.
5. For an exchange, select the original customer, add the replacement items and review their discounted total. Look up the original invoice and choose the entire remaining line. Enter the cash difference and obtain manager approval. A positive difference collects cash. A negative difference returns cash. Check the original transaction after an interruption.

## Scope and safeguards

- Native enrollment, the platform checkout flags, the applicable permissions and an open shift are required for payment. Use `EZPOS_NATIVE_PRICING` with the relevant pilot switches for baskets, conversion, cash, split, card, QR and exchanges. Keep the payment provider simulated in the lab.
- Holds and quotation drafts support untracked whole base units. Charges, price overrides, manual VAT and tracked items remain outside that workflow. The quotation model must represent the reviewed price exactly. Rule-based taxes are excluded from native quotation drafts.
- A hold stores line discounts and one set of basket adjustments in its existing item snapshot. The web POS can restore these adjustments. Recovery compares quantities and pricing before clearing a current basket.
- A quotation keeps the original pricing instructions in the existing native basket journal. Its document lines contain the allocated savings for display. Conversion revalidates current eligibility, permissions, branch, customer, document version, shift and total. Retain the journal with the quotation database. The original instructions stay on the server.
- The verified card and QR paths use the existing sale preflight, reservation and provider confirmation flow. Manual discounts require discount access. Coupons are recorded on the sale. Existing restrictions on gateway amounts and customer details still apply.
- Native exchanges retain the cash-only original tender rule. The server checks the current replacement price, discounts, eligible promotions, margin floor and cash difference inside the refund transaction. A mismatch rolls back inventory, refund and redemption changes. Offline pricing and allowances are unchanged.

## Validation

| Check | Evidence |
| --- | --- |
| Windows packaged application | Five scenarios passed. The pricing rehearsal held and retrieved a basket, saved a BDT 83 quotation and converted it once. Four receipts of BDT 140, 175, 93 and 83 closed at BDT 491 with zero difference. Two coupon uses and one bundle use matched the sales. |
| Android emulator | A BDT 10 item retained a 10% line discount and a BDT 2 coupon after retrieval. The accepted quotation converted to one BDT 7 receipt. The drawer difference was zero. One unit sold, one coupon redeemed and no holds remained. |
| Connected payment and exchange tests | Windows and Android device sessions used mocked provider responses. Tests covered adjusted card with cash, QR with a coupon, pending recovery, one capture, changed totals, failed exchanges, a discounted replacement with cash returned, an automatic replacement bundle and replay. No live provider or physical terminal was used. |
| Cross-platform documents | Tests ran in both directions. Disabled pricing left the hold available. A changed review failed. An inactive coupon left the quotation unconverted. A retry returned the original receipt. |
| Web and shared regression | All 677 web POS tests, 11 browser scenarios, 23 shared tests, 63 mobile tests and 13 desktop tests passed. TypeScript and module boundaries passed. A purchase-preview test failed in the first concurrent run. Its five-test file and the full suite passed on rerun without changing the test or its timeout. |

All 172 backend integration tests passed across 16 suites, including the dedicated exchange and payment-intent tests. After the final server changes, the packaged Windows pricing rehearsal passed again. The Android UI rehearsal preceded the final server changes. Both Android and Windows device sessions were included in the final backend run.

## Lab evidence

The local lab is `D:\ezposzcode\c14lab`. See `android-walkthrough.log`, `reconciliation.log`, `windows-reconciliation.log`, `win-suite.log`, `web.log`, `source-hashes.json` and `proof-hashes.json`. The APK was built with the lab JDK and Android SDK, a test key and an emulator-only HTTPS origin. The Windows installer is unsigned. The installed payload matched 73 files and 375 offline assets. Neither build is approved for distribution.

| Artifact | SHA-256 |
| --- | --- |
| `candidate/ezPos Pilot Setup 0.10.0-rc.14.exe` | `b9528ee9389a2344f6e4b932b30a71d3074c375a96210ef5586fa69a0cb8b99f` |
| `candidate/ezPos-0.10.0-rc.14-lab-x86_64.apk` | `d6ee2b51d5d5cbe051ff134ee2b2091c89a82f80868bdffa0a89938ff583b44b` |

All 2,728 RC.6 hashes matched. The strict retirement verifier still flags five missing empty cache directories per original profile. The read-only comparison matched RC.13 for both sealed trees, all 66 original files per profile, recovered receipts, metadata and sidecars. Neither retired profile was opened in the application.
