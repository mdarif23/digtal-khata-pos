# H07 attended hardware recovery

The isolated lab used the local H07 working tree on `fix-bug` on 2026-12-26.
The [earlier software checks](h07-hardware-reliability.md) remain separate.
Production rollout is on hold.

## Printer disconnect

The RP4xx printer was switched off at an idle counter. Its Windows queue
continued reporting Normal with zero jobs. The initial USB presence check
mistook the connected parent hub for the printer. A second, targeted check
confirmed that the printer itself was absent. The previous readiness check
would have accepted a job. None was sent while the printer was off.

The bridge now reads the USB monitor's exact `Device Id` for a numbered USB
port. It blocks a missing device, an inconclusive result and an unhealthy
queue before Windows submission. The label dialog advises checking the queue
before retrying a partially acknowledged batch. The captured offline state
failed the revised readiness check. The reconnected printer was present on
USB002 and its queue was empty. The operator reported no unexpected label.

A second attended power cycle exercised the updated bridge directly. With
the RP4xx turned off, the bridge reported `offline` and refused dispatch.
After power was restored it reported `listed` and allowed dispatch. Both
checks were read-only. Neither sent a print or drawer job.

## Attended outputs

The lab rendered the test documents offline from the saved simulated sale 22.
It submitted each through the bridge print adapter once, with the approved
queue, a fresh readiness check, an empty queue, a fixed image and a one-use
dispatch marker. This did not create a new sale, repeat payment, start a
live command worker or send a drawer pulse.

| Check | Observed result |
| --- | --- |
| RP4xx label | Operator confirmed exactly one 50 × 38 mm sticker with the content inside the edges. |
| Wireless scanner | One scan into the confirmation field returned `50381234`, matching the test item. |
| RONGTA receipt | Operator confirmed one 80 mm bilingual TEST COPY, readable English and Bangla, and one correct cut. The drawer stayed closed. |
| Regression | 46 bridge tests and 861 web POS tests passed. Both TypeScript checks and architecture boundaries passed. |

## Remaining limits

The operator deferred paper-out. USB presence cannot establish paper supply.
A job already in the spooler may run on reconnect. No print was deliberately
queued against an offline device. The receipt printer was not power-cycled,
and testing did not force an interruption during physical drawer operation.
The scanner check here verified the code read from the sticker. It did not
submit a new POS cart or payment. Obtain fresh permission before any further
physical operations.
