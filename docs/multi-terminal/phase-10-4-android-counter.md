# Phase 10.4 · Phone baskets and scanner pairing

15 December 2026 · Connected internal pilot · Off by default

An Android operator can send a walk-in basket to the Windows register or use the phone to scan for that register. **Only the receiving Windows cashier takes payment.** No phone transfer deducts stock, creates an invoice or spends an offline allowance. Ordinary web held carts remain separate. The [connected Android checkout](phase-10-2-android-checkout.md) and [offline cash pilot](phase-10-3-android-offline.md) retain their own workflows.

## Setup

Use an isolated test database and matching builds of the [Windows pilot](phase-09-windows-pilot.md) and Android app. The phone and counter need different bound terminals, the same API destination, business and branch, and authorized operators with full access. Use distinct cashiers if both registers need open shifts.

1. Apply [android-counter-pilot.sql](../../apps/api/drafts/android-counter-pilot.sql) to the test API database after regular migrations. This is an optional draft outside the migration sequence. The offline allowance draft is independent.
2. Enable `EZPOS_NATIVE_ENROLLMENT`, `EZPOS_WINDOWS_PILOT`, `EZPOS_ANDROID_READS` and `EZPOS_ANDROID_CHECKOUT` with the value `true`. Use `EZPOS_ANDROID_HANDOFF=true` for held baskets and `EZPOS_ANDROID_SCANNER=true` for scanner pairing. Enable either or both. Restart the API and sign in again to refresh capabilities.
3. Open the cashier’s shift on Windows. Keep the ordinary checkout cart empty. **Phone baskets** is available on the Windows pilot while connected. Scanner pairing can start from the Android register before opening a phone shift.

## Send a basket

- In an open Android shift, build a walk-in basket of active, untracked whole units. Eligible packs keep their conversion ID and entered quantity. Tap **Send to Windows counter**. Tell the cashier the short reference. This is a request to take over an unpaid basket.
- On Windows open **Phone baskets**, match the reference, then choose **Claim basket**. Only the first eligible till to claim that revision succeeds. A second till must refresh its list. The first claim binds the operator, station and shift.
- Select **Get fresh quote**. Review items, pack sizes and the new total. Prices are calculated on the server. A changed conversion, unsupported product, stale revision or expired basket requires review. The server checks stock again at payment. No reservation protects an unpaid basket.
- Enter the cash received or use **Exact cash**, verify change and press **Confirm counter payment** once. The Windows SQLite checkout records the request before submission and uses its normal receipt and recovery flow. A retry uses the original key. A second sale cannot consume the same basket.

## Use the phone as a scanner

1. On Windows select **Phone baskets** and **Pair phone scanner**. Scan the displayed QR in the Android **Phone baskets** screen with **Scan counter QR**. Check the receiving counter number. The one-counter invitation expires after two minutes. Cancel an unused invitation via **Discard basket** before requesting another.
2. Tap **Scan next product** for each physical item or enter its barcode. The first frame ends that scan. Wait for **Added** and the new quantity. A deliberate next scan of the same product adds another unit. A retransmission with the same event ID returns the recorded acknowledgement.
3. Windows refreshes the server basket every three seconds while the dialog is open. Use **Refresh** to check it immediately. Review pauses further scans. To add another item, return to the list and select **Resume scans**, then obtain a fresh quote.
4. Finish payment on Windows. Tap **Disconnect scanner** on Android before pairing elsewhere. The phone retains its local connection reference until it disconnects. A completed, discarded or expired basket refuses further additions.

## Recovery and rollback

- Both pilots require a reachable common API. The [phone journal](../../apps/mobile/src/platform/counter.ts) stores at most one outstanding handoff or scan for each original account, installation, destination and register. After interruption, use **Retry same request**. Never rebuild a second basket while the first is uncertain. QR credentials are kept out of SQLite.
- [The API](../../apps/api/src/modules/auth/counter.ts) commits each scan and its acknowledgement together. The [counter dialog](../../apps/web-pos/src/features/pos/components/pos/CounterBaskets.tsx) reads the resulting basket. Scan acknowledgement means the receiving basket was updated. It does not mean the sale was paid.
- Baskets expire 30 minutes after creation. A new quote lasts at most five minutes and ends earlier if the basket expires. A changed price or revision blocks a fresh charge. If the payment result is unknown, use the original Windows register’s recovery screen before taking any further cash. Never charge on the phone to resolve an uncertain receipt.
- To stop either integration, turn off its flag and restart the API. Retain the schema and the original account, station and shift for recovery. Existing acknowledgements, disconnect and Windows payment replay remain available. Check existing quotes and outstanding receipts before retiring the pilot. Do not delete local journals or outstanding server records.

## Internal verification

The disposable PostgreSQL database included the optional pilot draft. The packaged Electron test used the real installed Android API for the phone side. It read the pairing code from the invitation response and verified that Windows displayed the QR image. It did not scan a physical QR code.

| Check | Evidence |
|---|---|
| [Backend](../../apps/api/src/test/deviceSessions.integration.test.ts) | 83 checks passed across six suites. Two authenticated Windows tills raced for one basket. The losing till could neither quote nor pay. Price changes blocked the old review, concurrent payment retries returned one sale and duplicate scans returned one acknowledgement. |
| [Android](../../apps/mobile/test/counter.test.mjs) | 28 mobile tests passed. Checks include SQLite reopen after a lost reply, branch isolation, wrong acknowledgements, repeated frames and write failure. Android Hermes export passed. |
| [Packaged Windows](../../apps/web-pos/e2e/counter-pilot.spec.ts) | A two-unit held basket settled for BDT 200. Sending the same barcode event twice added one unit and settled for BDT 100. Both sales belonged to the Windows terminal. A delayed shift response allowed a read-only quote while blocking a concurrent write. |
| [Ordinary Windows checkout](../../apps/web-pos/e2e/windows-pilot.spec.ts) | The original connected sale and interrupted-payment recovery passed. Six desktop journal tests passed. |
| Browser | 669 unit tests, 43 browser tests and the separate two-process checkout race passed. |
| Build | Backend, web POS, Windows and Android TypeScript checks and workspace boundary checks passed. |

Run the mobile and Windows journal tests with `npm test --prefix apps/mobile` and `npm test --prefix apps/desktop`. Use the isolated `ezpos_test` database for the backend device session suite. With the pilot flags enabled and `EZPOS_PILOT_EXE` pointing to the current test executable, run `npm run test:e2e --prefix pos -- counter-pilot windows-pilot --workers 1` using the isolated Playwright server settings.

The Phase 10.3 emulator drill remains the evidence for outage recovery. This phase did not qualify a physical Android camera, a signed Android installation, Bluetooth hardware or a live shop deployment. No Bluetooth printer model was specified. The Windows hardware and production release holds remain in effect.
