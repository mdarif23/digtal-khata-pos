# D06.2 private candidate rehearsal

The source is the D05 commit `70fde128a7385271626d2c6dc85e8d75cd12eb0e`.
Keep these files outside the repository and web roots. The
[D06.1 handoff](d06-private-distribution.md) still accepts only its original
D04 fixtures. Candidate testing grants no publication or rollout approval.

| Platform | Previous lab build | D06.2 candidate | Installation identity |
| --- | --- | --- | --- |
| Windows x64 | 0.9.1-d01.4 | 0.9.1-d01.5 | com.ezpos.pilot.d01 |
| Android ARM64 | 0.10.0 code 3 | 0.10.0 code 4 | com.ezpos.mobile.pilot.d01 |

Both use the existing ezPos D01 Lab branding. The desktop package name
remains `ezpos-desktop-d01-lab` for the separate updater directory. The
embedded web POS uses the local register API. Android uses the reserved
`https://d01.invalid` origin. Both retain the empty D05 catalog.

## Build isolation

1. Export just the root npm manifest and lock, packages, scripts, desktop,
   mobile and web POS from the commit using `git archive` into a new short
   path. Use Node 24 and keep temp files, Gradle home and build outputs
   on the lab drive. Do not copy environment files, profiles or real keys.
2. Install both native dependency trees using their lockfiles with
   `npm ci --offline --ignore-scripts --no-audit --no-fund`. This rehearsal
   reused the workspace and web POS dependencies. Point both native apps
   and the web build at the exported shared packages and compile those first.
3. In the **export only**, set `lab.desktopVersion` and
   `lab.androidVersionCode` in `scripts/d01-identity.json` to the candidate
   values above. Keep the existing IDs. Follow the [D01 build steps](d01-packaging.md).
   For NSIS use `--publish never` and the candidate filename
   `ezPos-D06-lab-5-x64.exe`. Generate the mobile config to a separate file
   before replacing the exported app.json. Use unsigned Gradle release inputs.
4. Gradle 9 failed with the old Foojay resolver's reference to
   `JvmVendorSpec.IBM_SEMERU`. The lab-only init script used in D01 maps
   resolver 0.5.0 to 1.0.0. This run used a fresh Gradle cache, Android Studio
   JBR, Temurin 17, SDK 36 and NDK 27.1.12297006. Keep the resolver change
   outside the shipping source and requalify with the intended release toolchain.
5. Run the D01 package and RC artifact checks from the exported tree before
   signing. Preserve the standard APK, AAB, source map and SHA-256 records
   separately from any compatibility build.

## Windows upgrade drill

Extract each NSIS payload with 7-Zip without launching the installer on the host.
Compare every relative path and SHA-256 against its corresponding unpacked
directory. Both inventories contained 73 matching files. 7-Zip reported
trailing archive data on both installers. The VM verifies installer behavior
separately.

From the working checkout use the D06 helper with the two installers, their
extracted folders and the independently recorded candidate SHA-256.

```powershell
node scripts/d06-windows-guest.mjs $oldInstaller $newInstaller $oldPayload $newPayload $newHash
```

Write that output to a fresh optical image as `run.ps1`. Include
`scripts/d06-windows-probe.cjs` as `probe.cjs`, the two installers as
`build4.exe` and `build5.exe` and the pinned Node binary from the D04
rehearsal. Run the script only in an isolated copy of the clean D04
workstation VM. The guest guards require the original lab user and computer
name, VirtualBox, optical media and no physical network adapter.

The guest creates one synthetic sent payment in an empty database and checks
the exact key, state, payload, basket, zero receipts, SQLite integrity and
foreign keys after transitions. It cannot contact a server or collect money.
This is a continuity test. It does not confirm payment reconciliation with
a shop API. One-CPU Windows support remains experimental.

## Android upgrade drill

Compile `scripts/d02-android-lab.java`, `scripts/d04-android-lab.java` and
`scripts/d06-android-pair.java` together into a dedicated lab class directory.
Use the D04 **unsigned** rollback APK and the fresh unsigned APK. Obtain the
candidate digest and matching Hermes digest from the independent package checks.

```powershell
java -cp $classes D06Pair $buildTools $newSigningFolder $rollbackApk $candidateApk $apkHash $hermesHash
```

Optional final arguments are an extracted-libraries build and its digest.
The helper checks all non-manifest payload entries against the standard build.
Each run generates one disposable direct signer and deletes its key. The
pair can test the Android package manager's same-signer upgrade rule.
The D04 phone build has a different, discarded signing key. **Do not attempt
an in-place upgrade on that phone or uninstall its existing app.**

## D06.2 results, 26 December 2026

**Lab only.** No publisher signature, production signing lineage, public
download or release approval. The source identifiers above are lab overrides.
The Windows installer and standard Android inputs are unsigned. These
SHA-256 values identify this run only.

| Artifact | SHA-256 |
| --- | --- |
| Windows NSIS build 5 | `6127CD6A65A8CD21A230797A5CE7326D4315EAB6CB9AF11F2EC594B7BC70E248` |
| ARM64 APK code 4 | `866919EAA4367BBFBE1DDAA3BF46FD45C5A199CAAC722259670D87E0056249DD` |
| Android App Bundle code 4 | `6DF7456D9BD7823183D52AD42DCC97BB37E43A588378CE4BE2B295CC59FC4B11` |
| Disposable lab certificate | `CADAA8EDB43E7B4D6D0C5728F4C4282DE2DDDD635624BBBEC1426759DD048BBC` |
| Signed baseline APK code 3 | `6EFBE7B4BBCE0AD52429BF66A88C01FD954C0ACD22BC6D8FBB23FAF4F667B628` |
| Signed standard APK code 4 | `CBA9B1E78129F14E1F4A9250ACF9CAC9C86BA0DE1FDCAC9EEE57F31A61677E0C` |
| Signed emulator APK code 4 | `2F9BD44F15DCC290330AFE6924A2DAA359E1C011B6F5E8218A0BE4298B2982CA` |

### Windows

The offline Windows 10 x64 VM used two virtual CPUs and 4 GiB RAM. Both
73-file payloads matched their build inventories. Seven checks passed in
`guest.log`. The guest closed build 4 during startup, completed a fresh
install check, upgraded to 5, rolled back to 4, uninstalled with retained
data, reinstalled 5 and confirmed the separate pilot cache was unchanged.
Both versions opened and closed normally after installation. The synthetic
payment stayed unresolved with the original key and body, no duplicate
receipt and clean integrity and foreign-key checks. The VM shut down.
After the run the seed helper gained an empty-queue check and transaction.
A separate SQLite rehearsal verified that a second seed fails without
changing the first record.

### Android

The APK and AAB have matching application ID, version name and version code.
Both carried the same Hermes bundle and 18 ARM64 libraries. Package checks
also verified 26 artwork files. The APK targets API 36 with minimum API 24.
The three lab APKs passed 16 KiB alignment, v2/v3 signature and payload
checks. The helper deleted the disposable private key.

| Android API 36 x86_64 emulator with ARM translation | Result |
| --- | --- |
| Install signed baseline, upgrade 3 to standard 4 | Passed. Same package, signer, app UID 10217 and first-install time. |
| Launch standard 4 | **Failed on this emulator.** SoLoader searched the APK's x86_64 path for `libreactnative.so`. See `crash4.txt`. |
| Replace 4 in place with emulator-only 4 | Passed. Same UID and install time. No data clearing. |
| Launch emulator-only 4 | Passed. After selecting Wait on an Android System UI alert, the same ezPos process remained in front on the empty lab sign-in screen. See `signin.png`. |

For the emulator variant rebuild the same release APK with
`-Pexpo.useLegacyPackaging=true`. Only `extractNativeLibs` changed in the
decoded manifest. All other entries had identical uncompressed content.
Keep the standard failure separate from this compatibility result. The
emulator and its dedicated ADB server were stopped. No phone, sign-in,
checkout or Android customer data was used. The standard build still
needs startup and data-retention qualification on an ARM64 target with a
compatible signing lineage. No candidate was added to the distribution
allowlist or update catalog.

### Regression checks

Desktop and mobile type checks passed. Desktop passed 29 tests, mobile
126 and the packaging, transfer, update and private distribution checks
23. The architecture boundary check passed. During concurrent builds and
VM work, one web POS refund queue test exceeded the default five-second
limit. All four tests in its file passed on a separate run. The subsequent
full run passed all 894 tests across 166 files with the same timeout.
No web POS code or test settings changed.
