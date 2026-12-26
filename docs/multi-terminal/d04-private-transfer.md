# D04 offline distribution rehearsal

This lab step checks whether a private copy matches the two reviewed
[D02 outputs](d02-signing.md). Use Node 24.2+ and the original checkout
with its sibling lab directory. Keep the lab outside any web root or sync
share. No website configuration, server, device or key is required.

```powershell
node scripts/d04-transfer.mjs copy D02-20261226-1645
# Use only the folder name printed by this run in place of XXXXXX.
node scripts/d04-transfer.mjs verify D04-copy-XXXXXX
$env:EZPOS_D04_TEST_COPY = 'D04-copy-XXXXXX'
node --test scripts/d04-transfer.test.mjs
```

The script creates a new folder for each attempt. It checks both sources,
checks each temporary copy before renaming it, writes the manifest last
and reads the bundle back. Only the Windows x64 installer, Android ARM64
direct APK and exact lab manifest qualify. Recovery means starting a fresh
copy from the verified sources. Never finish an interrupted run by hand.
The optional test uses a disposable duplicate for negative checks.

The trusted comparison comes from the checked-out script. A matching
manifest alone cannot approve a file. These byte checks do not renew
signatures, establish production trust or grant distribution permission.
The D02 certificates are disposable. Do not install these files, expose
the lab folder, publish a download link or enable updates. D03 stays
disabled by default. Production signing, install and upgrade rehearsals,
rollback, independent review and rollout approval remain separate gates.

## Installation and recovery rehearsal, 2026-12-26

The isolated run used D03 commit `120c0a47` and the two pinned D01 builds.
The web POS checkout suite passed 17 tests. Separate SQLite and recovery
suites passed 15 desktop and 48 mobile tests. No live shop was paired.

### Windows x64

Run `node scripts/d04-desktop-lab.cjs <7za.exe> <D01-build-1-installer> <D02-installer>`
using absolute paths to the pinned lab files. The harness extracts both NSIS
payloads and launches the packaged programs with a new shared test profile.
All 73 files per extraction matched the earlier inventories. Versions
`0.9.1-d01.1`, `0.9.1-d01.2` and `0.9.1-d01.1` opened setup in order.
The SQLite probe survived both transitions and integrity checks passed.
The probe is artificial. The journal contained no payments.

### Original Windows NSIS rehearsal in a disposable VM

On 2026-12-26 the actual per-user installers ran silently on Windows 10
x64 build 19045 under a local account in VirtualBox 7.2.22. A separate
VirtualBox home and disk on D kept the existing VMs untouched. Networking,
USB, shared folders, drag and drop and shared clipboard were disabled.
The guest returned results through a serial log. The clean desktop snapshot
was restored before the final run.

| Stage | Observed result |
| --- | --- |
| Clean install | Unsigned D01 build 1 registered, opened setup and exited normally. A synthetic marker was added to the empty SQLite journal. |
| In-place upgrade | D02 lab-signed build 2 replaced build 1, opened setup and retained the marker. |
| In-place rollback | The build 1 installer replaced build 2 directly. Version, executable, application archive and setup reverted. The marker survived. |
| Uninstall | The executable, Start menu shortcut and uninstall registration disappeared. The journal and updater cache remained. |
| Reinstall | Build 2 opened with the original marker. SQLite integrity and foreign key checks passed. |

All four setup processes and application exits returned zero. Each install
had one matching per-user registration, the expected shortcut target and
installer cache hash, and no desktop shortcut. An initial close attempt
during protected-storage initialization exceeded 30 seconds. The process
subsequently exited. The final harness allows initialization to finish
before closing. Early exit remains a separate timing concern.

The original build 1/2 test is historical. Do not use those installers
for new lab installations. For the revised test, use only a fresh offline VirtualBox guest named `D04LAB`
with local user `d04test` and COM1 routed to a new lab log. Snapshot
before mounting a read-only ISO containing the following files.

| Guest file | Source |
| --- | --- |
| D04guest.ps1 | scripts/d04-windows-guest.ps1 |
| probe.cjs | scripts/d04-windows-probe.cjs |
| build3.exe | Revised offline installer, version 0.9.1-d01.3 |
| build4.exe | Revised offline installer, version 0.9.1-d01.4 |
| node.exe | D02 lab Node 24.24.0 x64 |

Run the guest script from the mounted disc in a normal Windows desktop
session. It validates the machine, clean state and pinned binaries before
installation. Review all seven PASS records, the D04 COMPLETE line and
the sign-in screenshots. Keep the VM and its credentials private.

**Distribution stays on hold.** Both historical installers write to the pilot's
`%LOCALAPPDATA%\ezpos-desktop-updater` location. Keep them off the pilot
account. This lab rollback accepted an unsigned predecessor. It does not
qualify a trusted release rollback, SmartScreen, automatic updates or a
paired shop with pending sales. Repeat with the approved signing lineage
before distribution.

### Revised cache and startup checks

Builds 3 and 4 are unsigned lab derivatives of the same revised source.
They use distinct version metadata to exercise the installer transitions.
Use a separate copy of the branded build tree, compile the latest desktop
sources, then stage the shell with `EZPOS_PACKAGING_EDITION=D01`. From
`apps/desktop` in that copy run the following with the local build tools.

```powershell
foreach ($build in '3','4') {
    $env:EZPOS_D04_BUILD = $build
    & ./node_modules/.bin/electron-builder.cmd --config ../../scripts/d04-windows.cjs --win nsis --x64 --publish never
    if ($LASTEXITCODE) { throw "Build $build failed" }
}
```

The guest harness checks six reviewed SHA-256 pins for the two installers,
executables and application archives. A rebuild can change the bytes.
Review new outputs before revising pins. Keep D02 signing inputs and the
D04 offline transfer catalog separate from these disposable packages.

The old app ID and product name keep the D01 lab profile stable. The lab
package name selects `ezpos-desktop-d01-lab-updater`. The guest places a
non-executable marker at the pilot cache path before installing, verifies
its digest throughout and checks the lab cache against each installer.
Do not manually migrate or delete the old shared cache.

At first launch the harness waits for the actual register window and
requires the vault to be absent before requesting a normal close. It
rejects a refused request, a wait exceeding 30 seconds, a nonzero exit
or a leftover temporary vault. Both process exit time and observed wait
must meet the limit. It then reopens the same profile and checks protected
storage and SQLite. No force quit is used to pass the test.

#### Retest results, 2026-12-26

The normal Windows launch uses no graphics override. Closing during first
setup cancels the outstanding key check. The app skips vault persistence
and printer discovery on cancellation. The SQLite journal closes through
the normal shutdown path. Neither immediate application exit nor a second
wait for Chromium key creation improved first-login behavior. Neither
experiment is included in the revised installers.

| Windows 10 x64 guest, one virtual CPU | Result |
| --- | --- |
| Idle desktop after stopping OneDrive setup in the guest | All seven checks passed. Window gone in 624 ms, SQLite sidecars absent in 3,733 ms, OS exit in 22,501 ms and observed wait 22,578 ms. |
| Original first-login snapshot with competing activity | **Failed 30-second process limit.** Window gone in 295 ms and SQLite sidecars absent in 644 ms. The process returned zero after 33,754 ms. |
| Manual recovery after the timeout | Reopened the same register and observed local storage ready. Normal exit returned zero. The encrypted vault existed and no temporary vault remained. |

The idle run covered clean installation, early close and reopen, upgrade,
rollback, uninstall and reinstall. The pilot marker remained unchanged
throughout. The separate lab installer cache persisted after uninstall.
The SQLite marker survived every transition with no actual sales.

#### Windows shutdown under load

The delay occurred after an explicit close request. The register window
disappeared in under a second. Guest traces later showed just one runnable
main-process thread. SQLite sidecar absence is a milestone, not proof of
the exact database close time. Guest counters sampled Windows Defender
at 96–100% of the single CPU in several intervals. The traces suggest CPU
contention. They do not identify a unique cause inside Windows or Electron.

On the original one-CPU first-login snapshot, a change to shutdown priority
took 32.550 s and a graphics override took 39.853 s. An extra Defender
scan before launch passed once (18.348 s) and failed on repeat (47.752 s).
None of these actions is part of the final procedure. Keep protection and
first-login tasks enabled. Do not force termination or retry a transaction.

For the repeatable lab test, shut down the clean Windows guest before
installation and snapshot it while powered off. Use four virtual CPUs,
6144 MiB of memory and VirtualBox's Hyper-V paravirtualization provider
for this Windows guest. Keep networking, USB and shared folders disabled.
Restore the same powered-off snapshot for each run, reapply these settings
if necessary and use the same read-only disc with builds 3 and 4. Run
the guest script with `-LoadTest` from the first Windows desktop after boot.

The switch starts one ordinary local CPU worker for up to two minutes at
first launch. The guest checks that the worker is alive and consumed CPU
during early close. It logs the Windows setup process count. Both Windows
exit time and elapsed wait must be within 30 seconds for every close.
Waiting for a late return is diagnostic only. It cannot turn a failure into
a pass. All timings below are elapsed waits in seconds.

| Guest | Early close | Close after reopening | Upgrade | Rollback | Reinstall |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2 CPUs | 50.206 (failed) | — | — | — | — |
| 4 CPUs, first run | 4.403 | 1.339 | 1.015 | 0.311 | 0.156 |
| 4 CPUs, repeat | 3.696 | 1.698 | 0.757 | 0.270 | 0.240 |

Both four-CPU runs recorded seven passes with two OneDrive setup
processes at first launch. The first run required a VM pause and resume
during uninstall. The repeat finished without intervention. VirtualBox
logged a timer catch-up warning, so the repeat also recorded the guest's
serial output against a host stopwatch. The host measured 5.24 seconds
from the first-login process report through the first exit, including
launch, and 1.72 seconds from the reopened window's launch report to exit.
The SQLite marker survived all transitions and the pilot cache was unchanged.

#### One- and two-CPU Windows lab procedure

On these small guests, separate first sign-in to Windows, installation
and first launch. The following procedure uses the same pinned builds,
normal app shutdown and 30-second limit. It changes the lab installation
sequence only. It does not change the desktop executable or make a
restart mandatory for customers.

1. Use the offline D04 guest and Windows PowerShell 5.1. Run
   `D:\D04guest.ps1 -PrepareOnly` on the clean account. This mode checks
   the machine and media, then waits for two samples 12 seconds apart
   without `OneDriveSetup`. An active sample resets the count. Preparation
   fails after 15 minutes. Leave Windows protection and background
   processes enabled. The resident OneDrive client can remain running.
2. After `D04 PREPARED`, shut down normally and snapshot the clean guest.
   Boot with 6144 MiB, full CPU allocation, the Hyper-V guest interface
   and the original isolation settings. Run `D:\D04guest.ps1 -InstallOnly`.
   The script installs build 3 and checks its hashes, registration,
   shortcuts and isolated cache. Require `D04 STAGED`. Neither preparation
   nor installation counts as a startup pass.
3. Shut down Windows normally before the first launch and take a second
   snapshot. Restore this installed snapshot separately for each run.
   The lab used one CPU with HPET off or two CPUs with HPET on. These
   are VirtualBox guest settings. Mount the same read-only media.
4. Run `D:\D04guest.ps1 -ResumeInstalled -LoadTest`. The script rejects
   an existing journal, vault, temporary vault or altered pilot marker
   and rechecks the installed payload before starting the CPU worker
   and register together. Require zero first-login setup processes,
   positive worker CPU use and both exit measurements within 30 seconds.
   Preserve the serial log and host timestamps. Require seven passes and
   `D04 COMPLETE` for the full cycle. Never interrupt the VM during a run.

The table shows elapsed waits for process exit, in seconds. Each short
repeat used the same checks through the fresh SQLite marker, then stopped
before the upgrade. Dashes indicate stages outside that repeat.

| After installation and shutdown | Early close | Reopen and close | Upgrade | Rollback | Reinstall |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 CPU, full | 27.919 | 24.017 | 27.733 | 0.528 | 0.425 |
| 1 CPU, startup repeat | 20.857 | 27.728 | — | — | — |
| 2 CPUs, startup repeat | 11.062 | 19.711 | — | — | — |
| 2 CPUs, full | 10.567 | 19.696 | 0.603 | 0.165 | 0.186 |

Both full cycles passed all seven checks, including preservation of the
SQLite marker through removal and reinstall and an unchanged pilot cache.
The one-CPU early-close worker consumed 26.047 and 20.172 CPU-seconds.
The two-CPU worker consumed 10.391 and 10.094 CPU-seconds. VirtualBox
logged a clock warning during the two-CPU full cycle. No pause, reset
or forced process termination was used in any of these four runs.

The guest timers start at the close request. Host serial timestamps
include extra work before the request and after process exit. In the
one-CPU repeat, for example, the interval between the launch and close
log lines was 32.142 s while Windows measured 27.634 s from the request
and the guest stopwatch measured 27.728 s.

#### Controls and remaining limits

Immediate first launch still has an intermittent one-CPU timeout. With
first-login tasks active, the one-CPU guest took 35.075 s to exit. After
Windows setup finished, one complete cycle passed with only 1.064 s to
spare on reopen, then early close took 35.735 s on repeat. Waiting for
idle before adding load, changing process priorities and switching timer
settings did not reliably fix that sequence. No such priority or idle
override is part of this procedure.

For a separate sustained-load diagnostic, `-LoadTest -SteadyLoad` waits
for the worker to consume two CPU-seconds before starting its normal
two-minute load and signaling readiness. The run fails if the signal
does not arrive within 60 seconds. Immediate launch in this mode passed
one cycle but failed early close on repeat at 32.204 s. Keep this result
separate from simultaneous startup.

Two attempts with two CPUs stalled before ezPos launched, including one at
the Windows desktop. The prepared two-CPU guest with HPET enabled passed
all seven checks even without the additional post-install restart
(10.476 s early, 25.741 s reopened). VirtualBox logged a clock warning
during that cycle. The results support a lab workaround, without
identifying a unique cause or establishing minimum physical hardware.
Keep downloads and rollout on hold pending signed target-machine tests.

### Android API 36

Compile the D02 and D04 Java helpers together into an external classes
folder. See the commands in `scripts/d04-android-lab.java`. Each run uses
a separate disposable signer, so keep all three APKs from the same run.
The helpers perform no device operations. Do not install on a pilot phone.

| Package | Result on the x86_64 emulator with ARM64 translation |
| --- | --- |
| D01 identity, D04 signer | Clean install and upgrade succeeded. Both launches failed when SoLoader searched for x86_64 libraries inside the ARM64 APK. |
| D04 identity, separate signer, `--emulator` | Native library extraction enabled. Builds 1, 2 and 3 opened sign-in. App UID 10218 and first install time stayed unchanged. |

Build 3 carries build 1's payload under a higher version code. Only the
manifest differs between those two sets of uncompressed APK entries.
No uninstall, downgrade override or app data reset was used. The fixture
uses pinned binary manifests and is unsuitable for a production build
pipeline. Rebuild any real rollback from reviewed source with the approved
signer. Verify signed-in data and pending sale recovery with the release
configuration before release approval.

### Physical Android follow-up

The TECNO SPARK Go 2 (Android 15, ARM64) accepted the D04-signed
`com.ezpos.mobile.pilot.d01` APKs without the emulator adaptations.
The fresh installation, in-place upgrade and forward-versioned rollback
used codes 1, 2 and 3 in sequence. The Android app UID and first-install
time were unchanged. The process was foregrounded at each check, and
the operator confirmed the original, updated and restored sign-in screens.
The lab app was left installed at code 3 by request. The disposable signer
is distinct from D02 and is not available for future updates.

The lab server address is intentionally invalid. No shop login, checkout
or transaction migration was tested on this phone. No driver change,
device reset, downgrade override or app data clearing was needed.
