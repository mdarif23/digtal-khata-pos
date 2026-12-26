# D05 automatic update checks in the isolated lab

The D05 rehearsal runs a local monitor against the five archived
[D04 packages](d04-private-transfer.md). It reads the files and reports
changes to the console. The optional native rehearsal also stages two
private copies and produces a temporary catalog. Public downloads, installation and production
rollout remain on hold. One-CPU Windows support remains experimental.

## Run the checks

Use Node 24 from the repository root. The unit tests use inert local bytes.

```powershell
node --test scripts/d05-update-check.test.mjs
```

For the full rehearsal, set `$desktop` to the isolated D04 desktop folder
containing `dist-d04-3` and `dist-d04-4`. Set `$android` to the D04 handset
signing run containing `v1.apk`, `v2.apk` and `v3.apk`. Keep those inputs
outside the repository. The emulator packages have a different identity.

```powershell
node scripts/d05-update-lab.mjs "$desktop" "$android"
```

The harness compares each file with a pinned size and SHA-256 digest before
starting. A mismatch stops the run. Preserve the failed inputs and check
the original build records before retrying. The script never starts an
installer, contacts a device or server, or changes a journal or updater cache.

## Observed results

The monitor checks immediately and repeats after each completed check. The
rehearsal uses a 100 ms delay and a simulated interrupted feed on the first
attempt. It checks the same pending payment twice, reporting just one deferral.
After simulated reconciliation, the next check can report availability.

| Simulated installation | Candidate | Observed decision |
| --- | --- | --- |
| Windows x64 build 3, one CPU | Build 4 | Experimental, no update recommendation |
| Windows x64 build 3, two CPUs | Build 4 | Deferred, then available for review |
| Android ARM64 code 1 | Code 2 | Deferred, then available for review |
| Android ARM64 code 2 | Code 3, rollback payload | Deferred, then available for review |

Windows compares the numeric suffix within the D01 lab version family.
The D04 Windows rollback from 4 to 3 was a manual VM drill. Automatic
checks reject that downgrade. Android uses the increasing version code
even when all three display versions are identical. Only the D01 lab
application IDs qualify. These checks establish no commercial CPU minimum.

## Trust and recovery limits

- An in-memory Ed25519 key signs only the fixed lab metadata during each
  run. The checker receives its public key separately. D04 Windows builds
  remain unsigned, and the Android signer was disposable. Metadata
  verification does not establish publisher trust for either platform.
- A signed offer is bound to its platform, application, build, revision,
  validity period and file digest. Unknown fields, download locations,
  stale offers, conflicting revisions and changes to an advertised build
  are rejected. The console-only check remembers revisions in memory.
  The native rehearsal also uses a separate SQLite file in its run folder.
- A failed check clears an earlier availability notice. The monitor retries
  serially and suppresses consecutive duplicate messages. Every result
  retains the distribution hold.
- The harness supplies simulated flags shaped like Windows journal recovery
  and Android register activity. Unknown state, an open shift, checkout,
  draft, offline work or payment recovery defers the recommendation.
  No live cashier session, payment record or database was used.

## D05.2 – D05.5 native rehearsal

The checked-in catalog is empty. To make a disposable native test build, run
the following from the original checkout with a private sibling lab folder.

```powershell
node scripts/d05-update-lab.mjs "$desktop" "$android" --native
```

1. Keep the new `D05-notices-*` directory outside the repository. Staging
   uses a fresh folder per attempt. The harness reads back the hash before
   and after renaming each partial file to `verified.bin`. Keep interrupted
   attempts intact and rerun in a fresh folder. Never execute these files.
2. The checker closes and reopens its revision database and verifies the
   same signed offers again. Only then does it write `labCatalog.ts`.
   Each entry expires after 24 hours. It carries no installer path, URL,
   secret or signing key. Each run has a new key and an independent database.
3. In a **disposable source copy only**, substitute that file for
   `packages/pos-core/src/labCatalog.ts` and rebuild the shared package.
   Point both applications at that copy. Use the D04 Windows build 3
   metadata and the D01 Android config with version code 2. Keep the
   Android server set to `https://d01.invalid`. Never copy the catalog
   into the working checkout, a pilot profile or a release build.
4. Compile the desktop app and export the Android bundle. Run both native
   test suites in the disposable copy and again with the empty catalog.
   The Android target is the D04 forward-versioned rollback fixture.
   The lab validates metadata and bytes before compilation. The applications
   recheck the embedded notices locally and do not contact an update service.

### Cashier experience and safety

Windows shows a menu item and Android shows an English or Bangla banner.
Both support a one-hour reminder within the running process. They recheck
on a 15-second timer and on focus or resume. One-CPU Windows shows only
an experimental status. No notice can launch an installer or restart a till.

Review requires a successful closed-shift response less than a minute old.
Windows observes the existing current-session response and invalidates it on
writes. Android requires the current online register and start screen. The
till endpoint omits blocker counts when the shift is null. If supplied,
both counts must be zero. Unknown state defers review.

The read-only SQLite check covers every local cashier. It checks journal
versions (Windows 1, Android 0), pending writes, drafts, allowances and
unreconciled sales. Missing required tables, invalid journal JSON or a
failed read defer review. Only a boolean leaves the journal check.

### Software evidence

- The compiled Electron tests used simulated Windows APIs. They covered
  menu visibility, one and two CPUs, reminders, shutdown, stale session
  responses and payment recovery.
- The Android export produced a Hermes bundle. A React rendering check
  with simulated native controls covered both languages, deferral,
  backgrounding, resume and reminder persistence across remount.
- Two disposable SQLite journals survived two abrupt Node process exits.
  The first process froze a Windows sale and an Android payment. The
  notice-enabled build deferred both, retained their original keys and
  exited before reconciliation. Back in the default build, each payment
  reconciled once. A final reopen found one receipt on each platform.
- Interrupted staging, same-size corruption, storage errors and conflicting
  revisions were tested separately. Existing packages and profiles were
  never replaced.

### Remaining release checks

These are software checks using disposable builds. A real OS installer
interruption, a signed in-place upgrade with pending transactions, native
device lifecycle behavior and production publisher trust remain unverified.
No live update feed or cross-release signing lineage is configured. Recheck
all cashiers and pending work before any future installation. Public
distribution and production rollout require separate approval.
