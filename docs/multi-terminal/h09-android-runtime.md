# H09 Android runtime and attended checkout

**Passed in the isolated lab on 2026-12-26. Production rollout remains on hold.**

## Runtime

The lab started a fresh Android 36 x86_64 virtual device with its own
storage and ADB server. The Android emulator used the current H09 Hermes
bundle in a copy of the existing Expo native lab shell. The shell still
reports its RC.37 version. The test copy used a temporary signing key and
trusted the private lab certificate for the emulator host address.
The original RC.40 APK and emulator profile were left in place. This
exercise does not qualify a production APK or a physical Android phone.

The emulator connected over HTTPS to a loopback test API backed by
disposable PostgreSQL. The operator approved installation and one
software-only checkout. The Android owner setup enrolled a new lab
terminal and opened an empty register. A test-only Windows bridge identity
was attached to that terminal without changing another bridge profile.

## Android cashier rehearsal

The cashier screen requested a label, accepted one keyboard scan of
`50381241` followed by Enter and offered **Add scanned · 1 pc**. The test
added the item once, requested a quote and enabled automatic drawer
opening for the shift. Android recorded one exact BDT 100 cash payment
and requested the original receipt for `INV-2026-000001`.

The Windows bridge used simulated output adapters for this sale. Command
1 was a label, 2 a drawer signal and 3 a receipt. The database recorded
one payment, one accepted receipt, one posting and one drawer request.
Stock went from 10 to 9 and the cashier returned to an empty basket.
All 894 web POS regression tests passed during the emulator session.

## Attended equipment checks

Only separately approved operations may use physical output. The lab
worker verifies the expected command, terminal, queue and job count.
A one-use marker prevents a second dispatch. Windows acceptance and the
operator's observation are recorded separately.

- The RP4xx queue was idle on USB002 with zero jobs. Command 4 contained
  the same 392 × 296 pixels as the rehearsal. Windows accepted one 50 × 38 mm
  label. The operator confirmed a single correctly fitted sticker.
- A focused Windows input window received `50381241` from the wireless scanner.
  The lab relayed that value and one Enter to Android. The app found the
  correct item and waited for an explicit add. This tests the Windows
  keyboard relay. Direct Android Bluetooth or USB pairing remains untested.
- The original quote expired while awaiting attendance. The Android app
  refreshed its session and requested a fresh quote. The cashier verified
  one item, BDT 100 total, BDT 100 simulated cash and zero change.
- Confirming the sale created invoice `INV-2026-000002`. Command 5 sent
  one automatic drawer pulse through the RONGTA on USB001. The operator
  confirmed exactly one opening and no paper output, then closed the drawer.
- Command 6 printed the original 80 mm receipt after separate approval.
  The operator confirmed the invoice, item, amount, zero change and clean
  cut. The drawer stayed closed and there was no second label. Both RONGTA
  checks reported zero jobs, USB present and a loaded roll reading of 18.

## Shift reconciliation

Each invoice had one cash payment, one accepted receipt, one register
posting, one drawer request and one completed original receipt command.
The first sale used simulated output and the second used physical output.
Stock closed at 8 units. Starting at zero, the disposable shift closed with
BDT 200 expected, BDT 200 counted and zero difference in Android and
PostgreSQL. No cash changed hands. Both invoices remained in Android
receipt history after refreshing the register.

## Paper-out recovery

With the shift closed, Android reopened `INV-2026-000002` from recent cash
receipts. Windows showed Normal on USB001 with zero jobs both before
and after the operator removed the roll. The direct sensor reported 126
with the roll out. Command 7 failed with `paper_out` before spooling.
Android displayed **Out of paper. Reload and check the queue.** The
operator confirmed no output or drawer movement during the interruption.

After the operator reloaded paper, a fresh authorized copy request
received sensor value 18 with zero pending jobs. Windows accepted command 8.
The operator confirmed that one **CASH RECEIPT COPY** printed for the
correct invoice and cut cleanly. There was no duplicate print, label or
drawer opening.
The ledger still showed two payments, two register postings and two drawer
requests across the two sales. There were no unsettled hardware commands
or retained print images. The shift remained balanced.

## Scope and shutdown

The lab used a separate Windows process for each authorized dispatch.
The Android app, API and bridge executed their normal command paths with
one-use guards around the adapters. The exercise did not test a continuously
running Windows service or direct scanner pairing on an Android handset.
The operator approved shutdown of the temporary emulator and its dedicated
ADB server. The API and PostgreSQL cluster stopped and all lab ports closed.
The original RC.40 lab APK retained its recorded SHA-256 hash.
