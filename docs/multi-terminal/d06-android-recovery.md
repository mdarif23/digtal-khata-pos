# D06.4 Android installation and recovery

## Scope

The existing TECNO installation uses the discarded D04 test signer.
The [D06.2 candidate](d06-candidates.md) has a different signing certificate.
An in-place upgrade of the existing D01 app would require a compatible
signer. Leave `com.ezpos.mobile.pilot.d01` installed at code 3. Do not clear
its data, change its settings or use a downgrade override.

The attended rehearsal uses a separate package, `com.ezpos.mobile.pilot.d64`,
with launcher label **ezPos D64 Lab**. The Android application and activity
class names retain the D01 namespace. The compiled sign-in interface also
retains D01 branding and the reserved lab address. Keep both fields empty.
The test checks ARM64 loading, installation identity and continuity without
accessing a shop. It cannot establish release signing continuity or migration
of a signed-in phone.

## Build the three fixtures

Use the exact unsigned D04 rollback and standard D06.2 APK as inputs.
Use a new private directory outside the repository. No device is required
for this step.

```powershell
javac -d $classes scripts/d02-android-lab.java scripts/d04-android-lab.java scripts/d06-android-pair.java scripts/d06-handset.java
java -Xmx512m -cp $classes D06Handset $buildTools $newDirectory $unsignedCode3 $unsignedCode4
```

The fixture generator checks the SHA-256 of each source APK before processing.
It changes the package ID, matching private permission, provider authorities,
resource package name and launcher label. Code 5 also changes the baseline
version code for a forward-versioned rollback. These substitutions depend
on the exact lab inputs. Never use this helper for a release build.

| Code | Application payload | Purpose |
| --- | --- | --- |
| 3 | D04 rollback | Clean install |
| 4 | D06.2 standard ARM64 | Upgrade |
| 5 | Code 3 with a higher version code | Restore earlier code in place |

The generator verifies decoded manifests, launcher, package, version, ABI,
16 KiB alignment, APK v2/v3 signatures and every uncompressed entry.
It checks that code 5 matches code 3 except for its manifest. The standard
native library packaging is preserved throughout. Each run generates a
single disposable signer, removes its private key and saves public hashes
in `verified.txt`. Keep all three files from the same run together.

## Attended procedure

Obtain permission before each device operation. Confirm the intended phone,
available storage and package identities. Stop if D64 is already installed
with a different signer. Never remove another installation to make room.

1. Install code 3 without replacement. Record its UID, install time, ABI,
   version and signer. Launch it and confirm the empty sign-in screen.
2. Create a new Android package installer session for code 4. Stage only
   the first 1 MiB, abandon only the newly returned session ID without
   committing, then compare code 3 with its original installation record.
   This models cancellation before commit. No power interruption is needed.
3. Upgrade in place to the verified code 4. Check the same UID, signer,
   ABI and first-install time. Launch and verify sign-in.
4. Install code 5 in place and verify identity and the original sign-in
   screen. Record whether the operator elects to retain the D64 lab app.

## Pending-sale recovery on the workstation

Run `node --experimental-strip-types --test test/update-notice.test.mjs`
from `apps/mobile` with Node 24. The SQLite tests interrupt a child process
after a committed offline sale and after a server receipt has been recorded.
Both cases simulate losing the resolution response, restart again and
confirm the pending sale still blocks update review. The recorded receipt
avoids a second upload. Only resolution is retried after acknowledgement.
Both scenarios require one local sale, zero restored spending allowance,
clean SQLite integrity and foreign keys, and review eligibility only after
confirmation. These tests use the shared checkout logic with synthetic
responses and disposable databases. They do not exercise handset storage,
a real server or a live shift.

Public downloads, automatic installation and production rollout remain
on hold. One-CPU Windows support remains experimental.

## Rehearsal evidence, 27 December 2026

The TECNO KM4 ran Android 15 on ARM64. It already had D01 code 3 and
had no D64 package. The following checks used only the new D64 installation.

| Operation | Result |
| --- | --- |
| Install code 3 | Passed. Clean install and original sign-in confirmed. |
| Cancel a staged upgrade | Passed. Android accepted 1,048,576 bytes into a new installer session and abandoned it before commit. Code 3, UID, signer, first-install time and last-update time remained unchanged. |
| Upgrade to 4 | Passed. Same installation identity. The operator confirmed the updated sign-in screen and lightning logo. |
| Restore the baseline using code 5 | Passed. Android retained the same UID, first-install time and signer. The operator confirmed the original sign-in screen returned without a crash. |

The operator chose to keep D64 at code 5. D01 was left untouched.
No further phone operations were performed.

The independent APK comparison found only manifest and resource table
changes between the standard build and the handset fixture. Code 4 retained
the original Hermes bundle, all 18 ARM64 libraries and the DEX payload.
Code 5 matched code 3 except for the manifest. The generator rejected a
truncated APK before signing. No signing key was retained.

| Lab input or output | SHA-256 |
| --- | --- |
| Disposable signing certificate | `3B33758BC87C4A7AD38F268B6E86E7F59F93FD0B078A46F328F23C702AD55F59` |
| D64 code 3 | `7EC983B990146D2328303C724D03E975FB0272C6777BBCC3FB112C15CC8843B4` |
| D64 code 4 | `0E15655B4767B840FB29712E0DF8021ED3A3949E61C825646A8C4F5D36E8BE3E` |
| D64 code 5 | `162BBDACB81E5C9B157401CC2F3B6BA47EAA2AE384A69E77BDFD96DEFA92B8B6` |

All 128 mobile tests, 894 web POS tests and 33 release checks passed.
The architecture boundary check passed. The standard D06.2 APK itself
remains untested on this phone because of the existing signer. The
translated x86 emulator issue remains separate. Qualify the exact signed
release, a populated register and server-side reconciliation before
considering a rollout.
