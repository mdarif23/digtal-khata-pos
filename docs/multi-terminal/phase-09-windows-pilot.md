# Phase 09 — Windows register pilot

15 December 2026 · Desktop and hardware · Version 0.9.0 · Windows x64

**Internal qualification only.** Production rollout is on hold. This is an unsigned per-user NSIS installer. The approval for [disconnected limits](checkout-ownership.md) remains separate. No disconnected native selling, new PostgreSQL migration, production enrollment, automated update feed or mobile release is included.

## Build

Use Windows x64 with Node 24 or later and npm. Install the root dependencies and the independent desktop dependencies. Keep Electron tooling out of the web and API deployment images.

```powershell
npm ci
npm ci --prefix ezPosDesktop
npm run check --prefix ezPosDesktop
npm test --prefix ezPosDesktop
npm run installer --prefix ezPosDesktop
```

The build uses the Vite POS entry and places the packaged UI under `ezPosDesktop/build/ui`. Output is `ezPosDesktop/dist/ezPos Pilot Setup 0.9.0.exe`. Check the distributed binary with `Get-FileHash -Algorithm SHA256`. The SHA-256 of this development build is `4146F505BF735E15C8D7C4D3AFEFB7DDCB893FE82612C589FEA4ADA7AA282A36`. A rebuild can produce a different hash.

## Counter setup

1. Use an isolated pilot business and the matching API build. For shop mode, verify the server is paired and the staff member has a valid local login. New installations require `EZPOS_NATIVE_ENROLLMENT=true` and `EZPOS_WINDOWS_PILOT=true` on the assigned API. Both default to off. Use HTTPS with a trusted certificate outside loopback. Keep cloud and shop origins separate.
2. Check the **original browser** on the counter. Review pending payments, failed uploads, unpaid card intents and local receipts. Confirm each original operation with its accepting server. Close the old shift and reconcile allocations before replacement. If any work is uncertain, keep that device and profile intact and stop the cutover. The Windows app cannot inspect or migrate another browser's IndexedDB. Manager review and the sign-in confirmation are required.
3. In web Hardware settings, create an active terminal and issue its one-time PC code. Create a cash register at the same location. Stop browser checkout on this register before pairing. A new station assignment replaces the previous proof. Businesses allowing unbound browser sales must manage those other workstations separately.
4. Launch the pilot. Select the Windows receipt printer and paper width if available. Enter the approved server origin, business, location and terminal IDs, PC code and operator credentials. Use the same Windows profile on every restart. The protected installation is bound to that target. A replacement needs manager review.
5. Open the assigned shift via **Register → Cash register** (Ctrl+2). Ctrl+1 returns to checkout. Installed launch links are `ezpos-pilot://shift` and `ezpos-pilot://checkout`. Scan into product search with a keyboard-mode scanner and Enter suffix. Only whole-unit, untracked, full cash payments are supported in this pilot. Discounts, price overrides, delivery, electronic tenders and credit are outside the pilot checkout.
6. Use **Register → Reprint a saved receipt** for recent copies. Printing is separate from payment and drawer dispatch. If a drawer result is unknown, inspect the drawer and original bridge command before further action. A recorded drawer request cannot be repeated by the app. Configure and authorize the existing hardware bridge independently. **Customer receipt display** shows the last completed receipt on a second screen. It does not stream the cart.
7. **Export support summary** saves version, platform, architecture, storage type, operation counts, screen count and printer configuration status. Never send the SQLite profile or Windows credentials as a support attachment.

## Storage and recovery

[Main process](../../ezPosDesktop/src/main/index.ts) owns the local scheme, menus, profile and device actions. A sandboxed [preload](../../ezPosDesktop/src/preload/index.ts) gives the React UI a small set of actions. Installed sign-in and refresh credentials remain in a Windows-protected file. [Register transport](../../ezPosDesktop/src/main/register.ts) uses a fixed API surface and selects the verified business, branch and terminal. The [server](../../ezPosBackend/src/middleware/auth.ts) independently validates installed sessions. Web access tokens and cookies use the existing browser integration.

The [SQLite journal](../../ezPosDesktop/src/main/journal.ts) in the Electron user-data directory uses WAL, full synchronization, a schema version guard and a startup consistency check. It retains catalog pages with revision digests, cart drafts, frozen sale requests, grants, pending operations and confirmed receipts. Treat this database as sensitive business data. It is not independently encrypted. Protect the Windows account, disk and backups. Do not delete the profile, copy an open database without its WAL, or move a protected credential file between machines.

| Situation | Operator response |
|---|---|
| Internet unavailable, assigned shop server reachable | Keep using the verified shop and its local stock authority. The shop sends its accepted receipts to cloud after reconnect. |
| Assigned API unreachable | The setup page and receipt counts load locally. Stop new payments. Reconnect to the same authority. No automatic destination switch occurs. |
| Interrupted before the local commit | No API sale was sent. Check the restored cart. A final edit during the short draft debounce can be missing. |
| Interrupted after the local commit | Resume on the original installation and account. Use **Retry checkout** to verify the identical operation. A new shift cannot silently accept that pending payment. |
| API accepted, local confirmation missing | Replay the frozen key and payload. The existing invoice is authoritative. No automatic drawer replay occurs. |
| Shift, access or origin changed | Preserve unresolved evidence for manager review. Do not start a second sale. Resolve the original server record first. |
| Paper failure or unknown drawer action | Inspect the hardware. Reprint the saved invoice as a copy. Never repeat payment to get a printout. |

A frozen sale and any granted unit debits share one SQLite transaction. Only a verified server reply can mark it applied and clear the draft. The allowance code is tested locally and deliberately has no renderer entry point. Disconnected sales still require centrally assigned non-overlapping unit and value budgets, a verified shift and durable trusted time under the approved limits.

## Update and fallback

Use reviewed, signed installers for distribution. Updates are manual. Before changing versions, stop new work, reconcile every pending key, close the app and retain a consistent protected backup. Keep the previous compatible installer and verify the profile on a test machine first. Newer database versions are refused. Do not downgrade a profile with an unsupported schema. This first build has no previously qualified release.

To pause the pilot, stop new enrollment, keep the original API available for outstanding receipt checks, reconcile the queue, then turn off `EZPOS_WINDOWS_PILOT` and restart the assigned API. For a lost till, revoke immediately in Hardware settings and quarantine outstanding work. Keep local evidence. Reassign the web station only after review. Never run both owners of a counter concurrently.

## Verification and release hold

- Six [journal tests](../../ezPosDesktop/test/journal.test.cjs) passed. Child processes exited before, during and after the transaction and after simulated acceptance. Tests cover exact payload recovery, grant rollback, duplicate protection, printer failures and uncertain drawer requests.
- The [Windows test](../../pos/e2e/windows-pilot.spec.ts) passed against the extracted installer payload. It checked setup with browser networking disabled, the support export field list, closed-shift refusal, connected payment, missing printer, no drawer command on reprint, restart and forced termination after a real API commit. Replaying the original request produced exactly one row for its key.
- The [paired-server test](../../ezPosBackend/src/test/crossMode.integration.test.ts) ran two packaged tills in separate Electron data directories under one Windows account with separate operators and shifts. Both sold while the cloud was stopped. A shop outage failed API requests without switching destinations. After both servers restarted, the two cloud receipt identities and digests matched the original shop receipts.
- All 79 targeted backend tests passed across device sessions, terminals, multiple tills, offline terminals, sale intents and cash registers. These include six device session tests covering Windows flag enforcement, terminal mismatch, restricted actions and role changes.
- The web POS suite passed 669 tests and the shared suite passed 17 checks. All 43 browser tests passed, plus a checkout concurrency test across two API processes. The backend, POS and desktop TypeScript checks passed.

Use disposable databases only. For the Windows Playwright case, configure the normal isolated POS E2E environment, enable both pilot flags and set `EZPOS_PILOT_EXE` to the absolute executable path. Run `npm run test:e2e -w pos -- windows-pilot --workers=1`. For the dedicated paired run, set `INTEGRATION_TESTS=1`, `EZPOS_DESKTOP_LAN_TEST=1`, both pilot flags and the executable path. From `ezPosBackend`, use `node --import tsx --test --test-force-exit --test-name-pattern="cloud boots|rotates the stopped|cloud→LAN|Windows tills" src/test/crossMode.integration.test.ts`. This fixture resets the named stage databases and starts its own API processes. Keep it separate from the ordinary cross-mode run.

**Required on the target equipment before rollout** — clean installation and registration of launch links, reboot, in-place update and rollback with preserved data, two physical PCs, a real scanner, the authorized cash drawer, paper-out and disconnected-printer recovery on 58 mm and 80 mm printers, Bangla alignment and the second display. No machine-wide installation, actual reboot, live cash or physical hardware action was performed during software verification.
