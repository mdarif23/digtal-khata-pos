# H07 hardware reliability and recovery

The isolated software checks passed on 2026-12-26. The integration baseline is
`3fb73877` on `fix-bug`. These checks include local H07 changes after that commit.
Physical failure drills remain open. Production rollout is on hold.

## What the lab verified

The lab used a fresh PostgreSQL 18 database named `ezpos_test`, local API and web
servers, Chromium, mock payments, injected Windows queue adapters and a loopback
TCP receiver. No operation sent output to a device. The sole approved Windows
queue read reported Normal and zero jobs for both the receipt and label printers.
That snapshot cannot establish physical delivery, paper availability or drawer position.

| Check | Result |
| --- | --- |
| Web POS | 861 unit tests across 163 files and 15 Chromium checkout and queue recovery tests passed |
| Terminal API | 17 integration tests passed, including concurrent claims, stale retries, late acknowledgements and removal of expired images |
| Hardware bridge | 43 tests passed, including 100 successful submissions and four injected faults for each print route |
| Shared packages | 77 tests passed, including payment eligibility, recovery and architecture boundaries |
| TypeScript | API, web POS and bridge checks passed |
| Scanner | 100 synthetic scans and 100 echoes with one injected lookup failure produced 99 successful scans |
| Rendering | English and Bangla receipts and 392 × 296 label images rendered in Chromium |

Six synthetic cash checkouts ran across the change set. Two exercised normal
operation, three simulated an empty paper roll followed by an explicit copy,
and one dropped the receipt submission response after the API accepted it.
Each database check found one paid sale for 100, one cash payment, one register
posting, one unit sold, one drawer request, one completed receipt and one
completed label. Each paper-out case also had one failed original receipt.
No print bitmap remained for these checkouts.

The loopback bridge drill covered crashes before and after acknowledgement,
interruption during execution, connection refusal and reconnection. Recovery
retained the original command without sending another pulse. Browser tests
also covered lost sale responses, reload, unavailable recovery storage, a
cashier change, dropped card initiation and competing offline senders.

## Recovery rules for the next attended test

- Verify the saved sale, payment and command history before making a copy.
  An unknown outcome requires checking the device and its queue first.
  Never repeat a payment or drawer operation to recover a print.
- A missing, ambiguous, unhealthy or unrecognized Windows queue blocks output.
  Reconnect only to the assigned queue. Recheck paper and pending jobs before
  requesting a copy. A delayed Windows job could still print after reconnection.
- The synthetic nine-item receipt fit, while the ten-item sample exceeded
  the bridge image limit. Actual height depends on text wrapping and settings.
  For overflow, use the cashier warning to choose browser or USB printing
  and print a copy of the saved sale.
- Expiry cleanup runs when a terminal is polled, a command is claimed or a
  matching request is repeated. An idle terminal can retain an unclaimed
  image until the next sweep.

Obtain fresh approval before operating equipment. Still to verify in person
are paper-out and reconnect behavior on each driver, physical copy count and
cut, Bangla legibility, scanning the printed 50 × 38 mm label, and drawer
behavior during recovery. Keep the drawer empty and clear for any separately
authorized drawer test.
