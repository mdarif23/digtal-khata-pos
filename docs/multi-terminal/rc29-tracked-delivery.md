# RC.29 · Delivery and extra charges for tracked stock

Isolated lab run on 22 December 2026, based on [RC.28](rc28-tracked-verified-payments.md) at `da19edab`. Production rollout remains on hold. Physical equipment, live payment processing and production signing are deferred.

## Connected checkout

1. Select the batch or each serial number. Use whole base units, one line per tracked variant.
2. For delivery, select a zone and enter the recipient, mobile number and address. For pickup, leave delivery off. Add each extra charge by name and amount. Review the charges after VAT.
3. On Windows choose **More delivery payments** in the delivery form or **Payments & returns** for pickup. On Android open **Delivery and charges**, apply the changes, get a server quote and choose **More payments**.
4. Check the stock selection, fees and total before taking payment. For a customer payment, select the customer first. For a verified card or Bangla QR payment, check any cash portion and the remaining provider amount.
5. If interrupted, use **Check original transaction**. Wait for the invoice before releasing stock. A payment in review needs reconciliation before collecting again.

The server advertises `trackedExtras` for eligible registers with tracking, delivery, sale and POS access. Older servers do not enable these combined payment options. Separate tender permissions still apply. The server rejects stale delivery prices before initiating a payment and keeps the approved fee when completing the same payment. Tracked price overrides, tracked packages, exchanges with extras and disconnected or replicated checkout remain excluded. No schema migration was added.

## Qualification

- The backend build and 206 integration tests passed. The focused tests exercised both platforms, disabled features, invalid charges, a stale fee before payment, a zone rate change during payment and customer tenders.
- Type checks and the shared (39), Windows (14) and Android (74) tests passed. The web POS production build, 677 tests in 133 files and 11 browser scenarios passed, including lost replies, cashier isolation and queue recovery.
- The Windows installer matched all 73 extracted files and 376 offline assets. The packaged rehearsal covered tracked sales, earlier quotations, customer payments and exchanges. Each tracked payment below had one capture, zero due and one packing charge. No stock holds remained. The disposable Windows shift stayed open.

| Register and stock | Goods | Delivery | Packing | Settlement |
| --- | ---: | ---: | ---: | --- |
| Windows · EX-FIRST and EX-SN-4 | 200 | 30 | 5 | BDT 220 card + 15 cash |
| Windows · EX-FIRST and EX-SN-3 | 200 | 0 | 5 | BDT 205 Bangla QR |
| Android · MUG29-2 | 25 | 10 | 5 | BDT 40 Bangla QR |
| Android · TIN-SECOND | 30 | 0 | 5 | BDT 30 card + 5 cash |

The first Android build showed duplicate delivery and packing rows on the QR confirmation screen. The quoted total was correct and no payment was started. After removing the duplicate rows, the rebuilt app retained the shift. The emulator used a disposable overlay of RC.28 and a local payment simulator.

At QR initiation the simulator recorded one hold, zero sales, the approved delivery fee and a single packing charge. A forced app stop and restart restored the same payment reference. Checking it recorded one capture and one invoice with the correct recipient. The next basket opened with pickup selected and no charges. The split payment consumed one TIN-SECOND unit. MUG29-1 stayed available, TIN-FIRST stayed at two, no holds remained and the Android shift closed with BDT 5 expected and counted.

## Lab records

`D:/ezposzcode/c29lab` contains the manifests, build and rehearsal logs, simulator records and reconciliation results. Cleanup removed 298 verified duplicates and 2,454 generated Android intermediates. Free space on D increased by 3,007,176,704 bytes before the RC.29 builds. All 151 recorded RC.25–RC.28 proof files still matched. The 2,728 frozen RC.6 files, both sealed retired profiles, recovered receipts, metadata and sidecars matched. The retired temporary directories remained absent. The emulator and lab services stopped, all four parent image hashes matched and the lab ports closed.

| File in `candidate/` | Signing | SHA-256 |
| --- | --- | --- |
| `ezPos Pilot Setup 0.10.0-rc.29.exe` | Unsigned Windows x64 | `2681d7834a316d6fa3c44ad6f2d83695d9f8d25c387e673dadf3f9ae39ef38ce` |
| `ezPos-0.10.0-rc.29-lab-x86_64.apk` | Debug key, APK v2, x86_64 emulator | `59b08354571ef95884b906df564ec3072c1ad753fd311eea690ff8844d14af9d` |
