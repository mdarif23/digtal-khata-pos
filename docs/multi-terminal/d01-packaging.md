# D01 isolated packaging and branding

## Branded build 2

The application name is **ezPos**. The POS uses the lightning mark from
the [web POS favicon](../../apps/web-pos/public/favicon.svg) on green
`#16663d`. The marketing website retains its separate artwork. Both lab
applications display **ezPos D01 Lab** to distinguish them from pilot tills.

| Identity | Windows | Android |
| --- | --- | --- |
| D01 lab | `com.ezpos.pilot.d01` | `com.ezpos.mobile.pilot.d01` |
| Lab version | `0.9.1-d01.2` | `0.10.0`, code 2 |
| Existing pilot, unchanged | `com.ezpos.pilot` | `com.ezpos.mobile.pilot` |
| Proposed new commercial install | `com.ezpos.desktop` | `com.ezpos.mobile` |

The [identity file](../../scripts/d01-identity.json) separates lab settings
from the proposed commercial IDs. Neither ID is registered by this work.
Confirm publisher identity, namespace control and signing lineage before any
distribution. A different ID creates a separate installation. Keep the existing
Windows product name for its Electron userData directory and the existing
Android ID and signer for in-place upgrades. Reconcile outstanding transactions
before any profile migration. The lab registers no pilot URL protocol.

| Current unsigned artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| Windows x64 installer | 121925350 | `78074E45AF67DD07CDFE7276213123FB960328C3DC89635A0B0F50DA9B84C5ED` |
| ARM64 APK | 33952857 | `F5F4BAC7A02838035226D5702127809807F0D3DB59A5FFDD81A9E6061F618B2A` |
| ARM64 App Bundle | 23281097 | `87DA4A1E53A8397F05E2C498C2E9BAE83252CECC21B5559BDBDFFBB44E9E8E92` |

The extracted Windows application and installer contained nine matching
icon sizes, from 16 to 256 pixels. All 73 extracted files matched the packaged
directory. The static setup page rendered with the same mark as the embedded
web POS. Android checks matched 26 artwork resources between APK and AAB,
including the sign-in mark, splash screen, round, adaptive and monochrome
launcher assets. The native library count remained 18. Both packages used
the reserved lab endpoint. The release source map listed 728 sources.
The checks rejected the first installer and the version-code-1 APK.

The regression run passed 894 web POS, 23 desktop and 123 mobile tests,
TypeScript checks and workspace boundaries. No application was installed,
no physical device was accessed and no distribution channel was enabled.
These checks do not cover OS installation, Android launcher rendering on a
handset, upgrade compatibility or signatures.

## Original build 1 record

Source commit `c7cc9a0bc5e9d4cdc46675c16ed30dfa625be0da` on `fix-bug`. These unsigned
artifacts use disposable identities. Keep them out of download directories,
update feeds, stores and production. No installer or app was launched.

| Artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| Windows x64 NSIS, ezPos-D01-lab-x64.exe | 121915353 | `51C380C7BAD73D87275D3BDC086B0049A69EC46168BCE692EC2F880BBF3F933A` |
| ARM64 app-release-unsigned.apk | 34057039 | `10620717FBCA5F3809CE8C1925387378DBD356AD83618236ADA2041880EAFC5F` |
| ARM64 app-release.aab | 23384008 | `91EDE821314381954976EF66978916AC9BEF7A392FA9A035F7B54FCD87D4485F` |

## Inputs and isolation

Use a short, new disposable source directory. Export the reviewed commit with
`git archive` and include the D01 changes in scripts, apps/desktop and
apps/mobile, including the ICO and both PNGs. From the working repository,
check the generated assets with `node scripts/d01-icons.mjs --check`.
Run without `--check` only to regenerate them after a brand change.
Never generate
the Android project in an existing working checkout. Do not copy credentials,
databases, pilot profiles, .env files or lab trust anchors into the source.

The rehearsal used Windows, Node 24, existing workspace and web POS
dependencies and clean, lockfile-based desktop and mobile installs.
Each native app needs its own local link to the copy of packages/pos-core.
Run `npm run build:shared` in the copy. Disable dotenv and Expo telemetry.
Keep signing credentials out of the build environment.

## Windows

Use the D01 config and identity JSON in the scratch scripts directory.
Set `$env:EZPOS_PACKAGING_EDITION = 'D01'` before the embedded UI build.

1. From apps/desktop run `node scripts/check-nsis.mjs` and `npm run build`.
2. Run `./node_modules/.bin/electron-builder.cmd --win nsis --x64 --config ../../scripts/d01-windows.cjs --publish never`. The rehearsal set the output directory to a second lab disk.
3. Extract the embedded 7z payload without running the installer. Compare every
   relative path and SHA-256 against win-unpacked. All 73 files matched.
   7-Zip reported data after the embedded archive, so the comparison covers
   the application payload. It does not validate the installer wizard.

The first experiment changed the executable name but retained the pilot name
inside app.asar. Discard that candidate for testing. The final config sets
both names to ezPos D01 Lab, uses app ID com.ezpos.pilot.d01, and removes
the pilot protocol registration. The app targets the local /api path.
Build 1 used Electron's default icon. Build 2 enables resource editing with
signing disabled and embeds the ezPos icon in the app, installer and uninstaller.

## Android

Generate the lab manifest from the reviewed source using PowerShell 7.
Here $repo holds the unchanged mobile app.json and the D01 helpers, and
$scratch is the separate disposable checkout. Check each exit code before
continuing. The helper writes to stdout.

```powershell
$env:EXPO_NO_DOTENV = '1'
$env:EXPO_NO_TELEMETRY = '1'
$env:EXPO_PUBLIC_EZPOS_ORIGIN = 'https://d01.invalid'
$env:EXPO_PUBLIC_EZPOS_EDITION = 'D01'
$env:NODE_ENV = 'production'
Set-Location "$scratch/apps/mobile"
node "$repo/scripts/d01-android.mjs" config > app.json
node node_modules/expo/bin/cli prebuild --platform android --no-install
Set-Location android
node "$repo/scripts/d01-android.mjs" unsigned app/build.gradle > d01.gradle
if ($LASTEXITCODE) { throw 'Unexpected signing template' }
Copy-Item -LiteralPath d01.gradle -Destination app/build.gradle
./gradlew.bat --no-daemon --max-workers=2 -PreactNativeArchitectures=arm64-v8a :app:assembleRelease :app:bundleRelease
```

The actual build used local Gradle 9.0.0 offline, a separate writable Gradle
home, a read-only dependency cache, the Android Studio runtime and a verified
Temurin 17 toolchain. An offline Gradle init script selected the cached Foojay
resolver 1.0.0 for the React Native plugin requesting 0.5.0. It did not edit
the shipping dependency files. Repeat with the normal resolver before release.
SDK inputs were platform 36, build tools 35.0.0 and 36.0.0, CMake 3.22.1
and NDK 27.1.12297006. The ID is com.ezpos.mobile.pilot.d01, version code 2,
minimum SDK 24 and target SDK 36. The reserved origin cannot serve customers.

## Verification and open gates

From the repository with dependencies installed, run the following checks
against the extracted Windows app, the Gradle-generated release source map
and the two Android artifacts.

```powershell
node scripts/check-rc-artifacts.mjs "$extracted/resources/app.asar" $sourceMap
node scripts/check-d01-packages.mjs $extracted $apk $aab $installer $aaptPath
zipalign.exe -c -P 16 -v 4 $apk
aapt.exe dump badging $apk
aapt.exe dump xmltree $apk AndroidManifest.xml
```

The allowlist covered 382 offline assets. The APK and AAB matched across 18 ARM64 libraries and the
Hermes bundle. The APK passed 16 KiB ZIP alignment and each ELF load segment
declared at least 16 KiB alignment. Backup was disabled, the APK was not
debuggable, and the merged permissions excluded recording audio, overlays
and external storage. APK and JAR signature tools confirmed the absence of
release signatures. Negative checks rejected the old Windows profile,
an APK supplied as a bundle, a non-lab Android ID and a changed signing block.

Before distribution, approve the production identity, version history,
endpoint, signing and upgrade strategy. Verify actual signatures and test
installation, updates, rollback and physical Android checkout separately.
See [signing procedures](rc6-signing.md) and [H09 recovery](h09-android-background.md).
Public downloads and rollout remain on hold.
