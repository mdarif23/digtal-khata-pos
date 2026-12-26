# ezPos Hardware Bridge

A small local service that runs on the **Windows POS terminal** and opens
cash drawers for ezPos. It pairs with the ezPos backend using a one-time
code, polls for authorized drawer commands, fires the ESC/POS drawer-kick
pulse through a receipt printer, and reports the outcome back.

## Architecture

```
ezPos Backend  ◄──── outbound HTTPS ────►  this bridge  ──►  receipt printer  ──►  cash drawer (RJ11)
  (authorizes,      claim / ack loop         (executes          ESC p m t1 t2      24 V pulse on
   audits, relays)                           kick bytes)                          pin 2 or 5
```

**The bridge is outbound-only.** It never listens on a port. The web POS
never talks to it directly — it asks the backend, which relays. That removes
the whole localhost attack surface (CORS abuse, DNS rebinding, CSRF on local
APIs, Chrome Local-Network-Access prompts) by design: there is no local API.

**The bridge is never the financial system of record.** It moves no money
and stores no business data beyond its own identity. Drawer-open events are
audit records in the backend, not ledger entries.

## Requirements

- Windows 10/11 (any edition) — or Linux for development (raw TCP only)
- Node.js 22 LTS
- Network access to the ezPos backend (outbound HTTPS)

## Install

```powershell
# From the repository root
Set-Location apps/hardware-bridge
npm ci               # optionalDependencies pull koffi (winspool FFI) on Windows
```

## Pair (once per terminal)

1. In ezPos: **Hardware → Pair a terminal** → a one-time code (10 minutes).
2. On the Windows machine:

```powershell
npm run pair -- --backend https://api.your-ezpos.com --name "Front Counter"
# paste the 8-character code when prompted
```

Use an HTTPS origin for the backend. Loopback HTTP is available for local development outside production.
Run pairing as the Windows account that will run the service. Confirm the business,
branch and terminal shown before exchange. Type the displayed business/branch IDs.
The bridge verifies the returned terminal name, ID and location before saving.
Changing the backend of an already paired bridge requires explicit unpairing.
Keep the previous credentials protected until the new pairing is confirmed.

The bridge receives its secret **directly from the backend** — it is stored
hashed server-side and is never displayed again in ezPos. Local state lives
in `%USERPROFILE%\.ezpos-bridge\` (override with `EZPOS_BRIDGE_DATA_DIR`):
`credentials.json` and `config.json`. On Windows, new credentials use current-user DPAPI. Existing plaintext records stay readable until re-pairing. Use **Replace or renew bridge** before the 90-day expiry.

## Configure a printer

Stop the bridge and run `printer.cmd` in the unpacked Windows bundle. Select the exact queue or network destination and type SELECT after checking it. Run `doctor.cmd` under the account that will run the bridge. Restart the bridge after changing a destination.

Advanced configuration in `~\.ezpos-bridge\config.json`:

```json
{
  "backendUrl": "https://api.your-ezpos.com",
  "pollIntervalMs": 2000,
  "drawerPrinter": "Counter thermal",
  "printers": [
    { "kind": "rawTcp",  "name": "Counter thermal", "host": "192.168.1.50", "port": 9100, "pin": 2, "onMs": 50, "offMs": 500 },
    { "kind": "spooler", "name": "USB thermal",     "printerName": "POS-80",         "pin": 2, "onMs": 50, "offMs": 500 }
  ]
}
```

- `rawTcp` — network printers; the kick bytes go straight to TCP 9100. Most
  reliable transport; use this when the printer is on the network.
- `spooler` — USB printers via the Windows print spooler (RAW job). The
  exact `printerName` is the one Windows shows; `doctor` lists them.
- `pin` — drawer connector pin **2** (drawer 1) or **5** (drawer 2). Some
  clones wire the solenoid to pin 5 — try the other pin if nothing happens.
- `onMs`/`offMs` — pulse times, clamped to 2–510 ms on the wire (2 ms units).

The selected name must identify one configured output. A single output still works without a saved selection. Ambiguous or missing selections block dispatch.

## Separate receipt and label queues in the Windows lab

Use a disposable test shop and the matching API, web POS and bridge builds.
Apply migration `0256_terminal_printing` to the lab database before enabling
print routing. Keep the original terminal pairing and execution journals when
upgrading. Leave production settings unchanged until acceptance.

1. Pair the Windows bridge to the test location. In the web POS hardware
   settings, bind that terminal to this computer before opening the shift.
2. Stop the bridge. Run `printer.cmd` (or `npx --no-install tsx src/index.ts printer`
   from this directory). Use option 1 for a drawer connected to the receipt
   printer. Run it again and use option 3 to assign the two queues by number.
   Verify the names before entering SELECT. A zero disables that print route.
3. The attended lab used `RONGTA 80mm Series Printer` on USB001 for receipts
   and the drawer, and `RP4xx Series 200DPI TSPL` on USB002 for labels.
   Do not choose a duplicate queue or a second name for the same device.
   Check with `npm run doctor` and start the bridge. The Windows default
   printer does not select either destination.
4. Choose **Printer routing on this computer** in Hardware settings. The
   default preserves browser and USB behavior. The bridge option sends one
   compact 80 mm receipt per print request and supports 50 × 38 mm TSPL
   labels only. Use browser printing for custom receipt layouts or long
   receipts, and PDF for other label sizes. A4 invoices remain separate.
5. Enable automatic receipt printing in the saved receipt template and
   automatic drawer opening in Hardware settings if wanted. Disable any
   automatic kick on the printer driver. A completed sale needs a positive
   cash payment, the bound counter, an active shift and drawer permission.
   Reprints, payment retries and recovered sales must not reopen the drawer.
6. Use keyboard mode with Enter or rapid Tab on a wireless scanner. Press
   F8 to focus product search. Verify the variant and quantity before paying.
   Select the product in Barcode Generator to print a label separately.

The bridge uses exact queue names and locally generated ESC/POS or TSPL
commands. The API accepts bounded monochrome bitmaps. It clears the image
on claim or when it sweeps an expired job. Print history stores the command
outcome. A completed job means Windows accepted the job. Inspect the actual
paper before reprinting a job whose outcome is uncertain. Never repeat a sale
to recover a missing printout.

Windows can keep a USB queue in the Normal state after its printer loses
power. For ports such as USB001, the bridge checks the USB monitor's
`Device Id` against the connected Plug and Play device before submitting
a receipt, label or drawer job. The hub's `Parent Device Id` cannot confirm
printer presence. Missing device information or insufficient access under
the bridge account blocks that USB route. Check the cable, power, selected
queue, port mapping and account permissions before retrying.

The presence check cannot detect every paper fault or prevent a disconnect
after dispatch. Inspect pending Windows jobs before reconnecting a printer.
Keep the drawer clear. A queued job can run when the printer reconnects.
Check the physical output and queue again before requesting a copy.

### Optional receipt roll sensor

The attended RONGTA lab verified the following fields in a disposable bridge
configuration. These are example fields to merge into an existing lab profile.
Keep the existing backend, drawer and label assignments.

```json
{
  "receiptQueue": "RONGTA 80mm Series Printer",
  "receiptPaperSensor": {
    "queue": "RONGTA 80mm Series Printer",
    "port": "USB001",
    "usbModel": "VID_0FE6&PID_811E"
  }
}
```

The sensor is off by default. Enable it only for a verified ESC/POS printer
on the exact Windows queue, port and USB model. A matching drawer uses the
same check. Queue reassignment through the printer setup clears this option.
The binding identifies a model and port. Requalify after replacing equipment.

Immediately before dispatch, the bridge checks for a healthy idle queue and
queries the roll using [ESC/POS DLE EOT 4](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/dle_eot.html).
A paper-out response, busy queue, mismatched binding, unavailable device,
invalid response or timeout stops dispatch. The bridge does not enable driver
bidirectional support. Background polling, diagnostics, label jobs and network
drawers do not send this sensor query.

For a reported empty roll, the web POS pauses new bridge receipts at that
counter in the current browser. The cashier can also pause them manually in
Hardware settings or on the completed sale. Check the paper, warning light,
last printout and Windows queue, then choose **Resume receipts**. Resuming
does not resubmit earlier jobs. Request one copy of the saved sale if needed.
The browser pause leaves label and drawer requests independent. The bridge
still checks the sensor before opening a drawer on the same receipt queue.
An already accepted Windows job may print later. Never repeat payment.

## Run

```powershell
npm run doctor          # config, credentials, backend auth, adapters
npm start               # claim + execute loop (Ctrl+C to stop)
```

### Run as a Windows service

The bridge is a plain long-running console process. Either:

- **Task Scheduler** (no extra software): create a task, "Start a program",
  `node.exe`, arguments `<bridge path>\dist\index.js run` (after `npm run
  build`), trigger "At startup", run under the POS user account, restart on
  failure; or
- **NSSM**: `nssm install ezpos-bridge "C:\Program Files\nodejs\node.exe" "<bridge>\dist\index.js run"`.

## How commands flow

1. A cashier's POS (or an automatic post-cash-sale rule) asks the backend to
   open the drawer. The backend **authorizes** the request (permissions
   `cash_drawer.open` / `cash_drawer.open_without_sale`, terminal in the
   caller's location, sale in the terminal's location), stores a command
   with a short TTL (15 s), and returns its id.
2. The bridge claims an authorized command and acknowledges validation and execution. It persists a local execution marker before dispatch. On restart it can report a saved result. Never clear execution markers while investigating missing outcomes.
3. The POS polls the command status and shows the cashier the result.

**Outcome honesty** (no drawer sensor is assumed — most drawers have none):

- TCP connect refused / printer missing → `failed` (nothing was sent; the
  cashier may deliberately retry).
- Bytes handed to the socket or spooler → `completed`, with the detail
  *"no open-sensor feedback"* — the printer accepted the job; whether the
  coil physically fired cannot be sensed through this transport.
- Anything ambiguous → `unknown_outcome`.

**Never retried automatically.** A drawer kick that may already have fired
is never repeated by the bridge; a new kick is a new, explicit,
user-visible command.

## Hardware qualification

One attended checkout does not establish field acceptance. Capture model, firmware, Windows build, service identity, driver, media width, languages and results. Test at least 100 attended or instrumented operations per route, including network loss, queued jobs, power loss, paper-out and restart. Stop on unexpected activity. The bridge never infers an open drawer from successful transmission.

## Security model

- **Outbound-only client** — no local HTTP listener, no local API to attack.
- Terminal secrets are hashed on the server and protected on Windows. Rotate by pairing again. Access is revoked
  immediately on terminal deactivation/deletion (per-request re-read).
- Commands: authorized server-side per request; the bridge executes only
  validated drawer or fixed-size raster jobs. The server cannot choose an
  arbitrary Windows queue or supply a printer command string.
- Logs: secrets are never logged (redacted to prefix + last 4).

## Development & testing

```bash
npm run typecheck
npm test            # ESC/POS bytes, config store, command loop
```

Hardware-dependent tests run against **mock adapters**; the loop tests use a
mock backend implementing the claim/ack state machine. One test exercises a
real refused TCP connection to pin down the `failed` vs `unknown_outcome`
split. The koffi/winspool binding is **implemented but unverified** on
physical Windows hardware — verify with `doctor` before relying on it.

Physical verification checklist (document for your deployment):

1. `doctor` shows backend OK and the configured printer.
2. An authorized no-sale command in POS with a recorded reason operates the assigned drawer under supervision.
3. A cash sale in ezPos opens the drawer automatically (terminal chosen in
   Hardware settings).
4. Deactivating the terminal in ezPos locks the bridge out within one poll.
5. Rotating the secret locks out the old credentials immediately.
