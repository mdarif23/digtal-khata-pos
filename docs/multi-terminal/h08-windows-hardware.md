# H08 Windows desktop hardware integration

This Windows checkout work on `fix-bug` starts from H07 commit `c122e6bd`.
Production rollout remains on hold. The older RC.6 acceptance checklist has
its own numbering.

## Windows checkout

1. In **Scanner and printers**, choose a Windows receipt queue and 58 or 80 mm
   paper. Optionally choose a different queue for 50 × 38 mm labels. Saving
   settings produces no output. Missing saved assignments stay visible.
2. Leave automatic drawer opening off unless the bridge has been paired and
   verified for this counter. The setup checkbox enables a single request
   after an eligible cash sale. The desktop uses its own terminal identity.
   It cannot list other counters or fall back to a browser USB device.
   The API verifies the sale, cashier, open shift, permission and pairing.
   A saved drawer claim prevents a second dispatch after a lost response.
3. Sign in to the assigned register. **Print label** appears beside Products
   when the two printers are configured and the cashier has full access,
   `products.view` and `products.print_labels`. A register connected to an
   older API that omits the permission keeps its receipt workflow.
4. Select an active variant from the current catalog page. Check its primary
   barcode and catalog price before choosing **Print one label**. The selection
   is separate from the cart. A stale catalog, changed price or failed online
   permission check blocks the job. A scanner terminator cannot submit a scan
   as a print confirmation.
5. Check physical output and the Windows queue before making another copy.
   An accepted job can still be interrupted. Keep the original sale and
   payment. The register menu can produce a marked receipt copy.

## Boundaries and recovery

- Setup stores both queue names in the existing protected profile. The main
  process accepts label requests from the register's main frame only. It
  rechecks the current user, shop, location, terminal and permissions online.
  The renderer supplies one 392 × 296 monochrome bitmap. It cannot supply a
  destination, arbitrary HTML, printer instructions or a copy count.
- Native output checks the exact queue, Windows status and, for USB ports,
  the mapped printer device. No fallback to another queue occurs. Distinct
  Windows names alone cannot rule out aliases for the same physical printer.
- Desktop and bridge share the [H07 sensor check](h07-paper-recovery.md)
  through `@ezpos/windows-printer`. Each app has its own settings. The
  desktop switch defaults off. Windows alone reported Normal with an empty
  RONGTA roll. Without a verified sensor the cashier must check the paper.
- In **Scanner and printers → Advanced → Receipt paper sensor**, enable the
  check only for a verified direct USB ESC/POS receipt printer. Enter the
  exact Windows port and USB model ID. Changing the receipt queue clears the
  assignment. Requalify after replacing the printer or changing ports.
- When enabled, the preflight requires a matching idle queue with zero jobs
  and a present USB device. A single DLE EOT 4 query precedes a receipt,
  copy or counter document. An invalid reply, busy printer or timeout
  blocks dispatch. Saving settings, polling and printing labels never issue
  that query. The sensor cannot detect a power cut after Windows accepts a job.
- Receipt output rejects concurrent requests. After 30 seconds without a
  print callback the result is uncertain. Check the physical output and
  Windows queue before requesting a marked copy. No automatic retry occurs.
- Desktop receipt requests use the POS automatic print guard. Cashier
  warnings identify the invoice in English or Bangla. A label failure has
  no payment, stock or drawer side effects. The existing journal and bridge
  remain responsible for the drawer. No additional pulse path was added.

## Lab verification

The tests used a disposable PostgreSQL cluster, simulated Windows queues and
device identities, a temporary register profile and mocked Electron output.
The compiled main and preload rejected untrusted frames, revoked permissions,
changed terminals, missing queues, malformed bitmaps and concurrent requests.
Chromium reproduced every source pixel for `50381234` and `EZ000000000002`
inside the 49 × 37 mm printable area. This validates the software raster only.

Two earlier Chromium runs each had one intermittent failure, first the
dashboard date range and then the last cart row at laptop size. The final
15-test checkout and recovery run passed in one attempt. The web layout
keeps its previous header styling.

### Packaged Electron rehearsal

An isolated Electron 44.10.1 ASAR exercised the compiled main process, preload,
setup page, SQLite journal and hidden print windows. The lab substituted a
minimal register page, synthetic API and vault, and simulated all printer,
sensor and drawer calls. It verified one cash sale, one drawer request despite
a lost response and a second attempt, a blocked original with a simulated
empty roll, and one correctly marked 80 mm copy after recovery. Revoked label
access and reported label paper-out blocked output. A new authorized job
targeted the separate 50 × 38 mm queue. This did not install an application
or exercise the full cashier interface in Electron.

### Full cashier and attended checks on 2026-12-26

The full packaged cashier screen ran against a loopback API and disposable
PostgreSQL shop. An instrumented lab entry point used a temporary profile,
test credential storage and simulated Electron printer output. The first
run exposed a terminal lookup unavailable to installed registers. After the
fix, a paired lab bridge received exactly one automatic drawer request.

The operator separately approved the following physical checks. No existing
profile, printer driver or service configuration was changed.

| Check | Evidence |
| --- | --- |
| RONGTA USB001 sensor | Read 18 loaded, 126 empty and 18 after reload. The native preflight blocked the empty roll while Windows reported Normal throughout. |
| RP4xx USB002 label | One physical 50 × 38 mm sticker using the native Electron print function. The operator confirmed it fit and scanned 50381234 into the answer field. |
| RONGTA receipt | One physical 80 mm H08 TEST COPY from a saved lab receipt. The operator confirmed clear text, a clean cut and a closed drawer. |
| Automatic drawer | One physical opening through the paired lab bridge during a new packaged cash checkout. The operator confirmed no other output. Receipt and label jobs in this run were simulated. |
| Reconciliation | Lab sale 12 had one accepted receipt, one cash payment of BDT 100, one register posting and one completed drawer command. Stock went from 10 to 9. The drawer request IDs matched in SQLite and PostgreSQL. No pending checkout remained. |

The packaged cashier saw the paper-out warning for the correct invoice
and requested one marked copy after simulated reload. The copy generated
no additional payment or drawer command. A separate fault-injection run
confirmed that losing a drawer response did not allow a second request.

The desktop suite passed 23 tests, the hardware bridge passed 52 and the
web POS passed 894. TypeScript and repository boundary checks passed.

## Remaining work before sign-off

The attended checks used separate jobs. A scan into the actual packaged
checkout followed by one sale with all physical routes enabled together
is still pending. The test harness did not validate a signed installer or
production configuration. Obtain fresh operator approval before each device
operation or driver change. Keep production rollout on hold.
