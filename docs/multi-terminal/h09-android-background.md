# H09 Android recovery and Windows bridge polling

## Scope

The isolated Windows lab used a disposable PostgreSQL database, the API,
Android register modules under Node with file-backed SQLite, and the bridge
command loop. The test supplied simulated queue status, drawer and print
adapters together. Only the lab process used these adapters. No service
was installed and the physical printers, drawer and scanner were left alone.
Production rollout remains on hold.

The fresh emulator booted and was shut down without installing the app.
No handset was available. The earlier [attended checkout](h09-android-runtime.md)
used a different database. Its invoice numbers can overlap with these.

## Recovery results

| Drill | Observation |
| --- | --- |
| Client stopped after server payment commit | A new process reopened the pending SQLite proof and recovered INV-2026-000001. One cash payment, one register posting and no drawer request were recorded for the sale. |
| Two simulated connection failures | The bridge waited about one second and then two seconds before its first successful poll. |
| Bridge stopped after simulated drawer dispatch | A new process read the journal and acknowledged command 3 as recovered. INV-2026-000002 had one drawer request and one simulated signal. Repeating the original receipt and drawer requests produced no extra writes. |
| Paper out and interrupted status polling | Command 5 failed before output. One explicit copy after reload completed as command 6. The client reported uncertainty when polling stopped. A separate read-only API check confirmed completion. |
| Bridge absent for 48 seconds | The previous status remained readable. A new label request received HTTP 409 and the command count stayed at six. After reconnection a fresh label request completed as command 7. |
| Same cashier returns | Backgrounding, sign-out and opening another register invalidate the previous hardware session. Software tests cover stale callbacks, a late payment reply and cancelled polling. Old sessions cannot authorize output after foreground access returns. |

The first loop and its recovery process made 159 successful polls over
approximately 166 seconds. Reconnection was tested separately. The lab
harness restarted the process. Windows Service Control Manager recovery
was outside this test.

Two ৳100 sales reduced stock from 10 to 8. Expected and counted cash
were both ৳200. The closed shift had zero difference. Seven commands
produced six simulated writes across the full run, including two labels,
two original receipts, one copy and one drawer signal. No unacknowledged
result files remained.

Regression checks passed for 123 mobile tests, 54 bridge tests and
894 web POS tests, both mobile and bridge TypeScript checks, and workspace
boundaries. All 64 earlier runtime evidence hashes matched. The dedicated
emulator, ADB server, bridge processes, API and database stopped.

## Remaining attended checks

Obtain fresh permission before each device operation. Verify actual Android
background and resume during checkout, return from the Android print dialog,
direct handset connectivity and scanner pairing, and installed Windows
service recovery with approved hardware. If output is uncertain, check the
counter and queue before requesting any copy. Never repeat a payment or
drawer pulse to resolve an uncertain printer result.
