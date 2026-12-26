# H07 paper detection and cashier recovery

The isolated lab verified the paper sensor and cashier recovery path on
2026-12-26. The [attended hardware report](h07-attended-recovery.md) covers
the earlier tests. Production rollout remains on hold. No installed bridge
configuration or Windows printer setting was changed.

## What the hardware reported

The operator confirmed the warning light with the roll removed and confirmed
it cleared after reloading. The Windows queue reported Normal in both states.
The [standard USB status request](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/usbprint/ni-usbprint-ioctl_usbprint_get_lpt_status)
returned 24 both times. The first diagnostic rejected a one-byte response
because it expected a four-byte result. The log captured the returned length
and value. The subsequent check accepted either length.

| RONGTA on USB001 | Empty roll | Reloaded |
| --- | --- | --- |
| Direct ESC/POS roll sensor | 126 (0x7E) | 18 (0x12) |
| Updated bridge preflight on a second cycle | Blocked with paper_out | Ready |

The operator approved each live check. The bridge used a temporary sensor
binding. No receipt, label or drawer job was sent during this qualification.
The earlier attended power-loss drill stopped at band 14 of 100 despite
Windows accepting the job. No additional numbers printed on restart.
A separately authorized short recovery slip printed once and cut correctly.
The interrupted drawer drill produced one physical opening and zero
replayed dispatches with a simulated drawer on restart.

## Checkout recovery

Three isolated browser checkouts used a disposable database and simulated
outputs. One exercised the receipt failure alone. Two exercised receipt and
drawer failures together, including one replay of the captured sensor values.
Each recorded one sale, one cash payment, one register posting and one item
sold. The POS paused receipt dispatch, allowed checkout to finish and sent
no job on resume. Each deliberate copy and separate label completed once.
The UI distinguishes Windows queue acceptance from physical output.

The final checks passed 882 web POS tests, 51 bridge tests and 15 Chromium
checkout and offline recovery tests. Both TypeScript checks and architecture
boundaries passed.

## Limits and handoff

- The [sensor binding](../../apps/hardware-bridge/README.md#optional-receipt-roll-sensor)
  is opt-in. Only the attended RONGTA model and connection were verified.
- The control checks the roll immediately before dispatch. It cannot guarantee
  that paper will last through the job or detect a later interruption.
- If the final failure acknowledgement is lost, journal recovery retains the
  outcome only. A generic warning can replace the specific paper message.
- The cashier should check the queue and output before making a copy.
  A receipt pause does not cancel jobs already accepted by Windows.
