# H09 Android hardware integration

**Started in the isolated lab on 2026-12-26. Production rollout remains on hold.**
The Windows result is recorded in [H08 combined checkout](h08-combined-checkout.md).
The initial rehearsal below used simulated equipment. See the
[Android runtime and attended checkout](h09-android-runtime.md) for the
subsequent emulator run and individually approved physical operations.

## Android register

On the product, batch or serial screen, choose **USB or Bluetooth scanner**.
The scanner must already work as an Android keyboard and send Enter after
the code. A focused input accepts one submission and closes. The cashier
reviews the result and chooses the item or stock explicitly. The app keeps
leading zeros, rejects control characters and overlong codes, ignores duplicate
Enter events and discards canceled input. It uses the existing catalog and
tracking permissions. Camera and manual lookup remain available.

On a paid cash receipt, **Print cash copy · 80 mm** checks the selected
receipt against the last 20 confirmed connected cash transactions in the
current register's SQLite journal. It marks the output as a copy and opens
the Android system print dialog. Choose a compatible receipt printer and
80 mm media, then inspect the preview. Android's print service controls the
final paper size, margins and printer selection. A dialog returning does
not establish that a receipt printed. Check the physical output and queue
before requesting another copy. The app sends no drawer pulse or automatic
retry. A copy does not update payment or stock and reflects the saved
transaction, without a live refund check.

## Windows hardware bridge

The lab API enables `EZPOS_ANDROID_HARDWARE=true` alongside Android enrollment
and checkout. This switch defaults off. Android uses its installed register
session and the existing API. The Windows bridge makes outbound requests to
that API. The phone never receives a bridge secret or chooses a network
address, queue, printer control sequence or image.

The bridge must be paired to **the same terminal as the Android register**.
Use a dedicated lab terminal and an isolated bridge profile. An existing
Windows till is a different terminal. Re-pairing it would rotate its secret.
The API checks for authenticated bridge contact within 45 seconds.
Ordinary web traffic cannot satisfy this check. The bridge remains
responsible for queue selection, paper and USB checks, and execution history.

| Cashier action | Route and restrictions |
| --- | --- |
| Print one label | Choose the 50 × 38 mm action on a product with a base barcode. The server verifies the current catalog match, name and price, then sends one 392 × 296 Code 128 label to the separate label queue. Requires product viewing and label printing permissions. Pack and scale scans have no label button. |
| Open drawer automatically | On the cash review screen, opt in for the current shift. The switch starts off and resets on shift change or reopening the app. A positive connected cash sale must first be confirmed in SQLite. The server requires drawer permission and checks the active shift, cashier, terminal and recent accepted cash payment. A payment retry, offline upload or reprint never calls the automatic drawer path. |
| Print the original | From the new paid receipt choose the Windows original. The queue accepts one original per sale. Duplicate requests resolve to the existing job or a conflict. |
| Print a copy | Choose the Windows copy on a saved cash receipt. A new explicit request produces a marked copy. Android's system dialog remains a separate manual option for long receipts. |

The Windows receipt is 576 dots wide and at most 1,000 rows. Oversized
receipts and labels fail without cropping. A Windows acknowledgement means
the queue accepted the job. It cannot confirm physical printing or a drawer
movement. If the result is uncertain, inspect the counter and queue before
another operation. The phone polls only the submitted command. It never
automatically repeats a write or reverses a payment after an output failure.

## Isolated verification

| Check | Result |
| --- | --- |
| Android tests | 121 passed. Coverage includes one-shot submission, mismatched replies, lost responses, cancellation, interrupted polling, payment recovery and blocked output. |
| API and Windows bridge | All 43 installed-session and terminal tests passed with the optional pilot schemas in the disposable database. Both raster tests and all 52 bridge tests passed. The 50 × 38 mm test checked the web POS Code 128 reference pattern and both quiet zones. |
| Failure cases | Canceled, duplicate and invalid submissions, changes to the selected receipt, a different cashier scope, incomplete records and loss of the print response were covered. |
| Layout | English and Bangla previews with long text fit a 302 CSS pixel wide Chromium viewport under print styles. This approximates 80 mm at 96 CSS pixels per inch. |
| Build | API and mobile TypeScript, Android Expo export, repository boundaries and an offline lockfile dry run passed. |
| Web POS | 894 tests and 15 Chromium checkout and queue recovery tests passed. Browser tests used a disposable loopback database and mock payments. |

### Combined software rehearsal

The lab used the Android register adapters, a real SQLite journal, a
loopback API, disposable PostgreSQL and the Windows bridge command executor.
Queue enumeration, health and spool submission were simulated. A simulated
scan of `50381241` added one item. The register recorded one BDT 100 sale
with BDT 110 tendered and BDT 10 change. Stock went from 10 to 9. There
was one accepted receipt, one payment, one drawer request and zero shift
difference. The label used SIM-50. The drawer pulse and receipt used SIM-80.
Replay of the same drawer and original receipt requests produced no further
output. A simulated empty roll blocked a subsequent copy before spooling.

In a second recovery drill the lab dropped the drawer completion response
on the way to Android. The client reported an uncertain result. SQLite
retained one paid receipt, refused a payment retry and had no pending sale.
The lab explicitly replayed the original request to verify server-side
deduplication. Sale 979 on synthetic terminal 228 still had one payment
and one drawer request. A separate stale-contact test blocked submission
despite recent web traffic. Another register could not read the job status.

## Runtime follow-up

The [attended lab report](h09-android-runtime.md) records the emulator
checkout, physical label, wireless scanner relay, automatic drawer, original
receipt, balanced shift and paper-out recovery. Direct Android handset
pairing, the system print dialog's return path, backgrounding during
checkout and a continuously running bridge remain outside that result.
Get fresh operator approval before each further device operation.

The [software recovery follow-up](h09-android-background.md) covers SQLite
recovery, session changes and the continuous Windows bridge loop with
simulated queues. Native lifecycle and installed-service checks remain open.
