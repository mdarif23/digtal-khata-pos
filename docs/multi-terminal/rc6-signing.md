# RC.6 signing procedure

**Prepared only · Signing and distribution on hold.** No signing credentials are needed to inspect the baseline. The frozen NSIS installer is unsigned. The x86_64 APKs use a debug certificate, emulator origin, temporary TLS trust and the separate `com.ezpos.mobile.pilot.lab` identity. Keep all four packages in the lab. Never countersign or redistribute them.

## Release inputs

1. Obtain approval for the specific build, target OS, channel and signing identity. Record the change ID, build operator, key custodian and independent verifier. A signing decision grants no deployment access.
2. Have the verifier check the [baseline](rc6-deployment.md#verify-the-baseline). Copy source into a new restricted directory. Use the exact lockfiles and record Node, npm, Java, Android SDK/NDK, builder and operating system versions. Do not modify the freeze. Record and review each change required to produce the signed derivative, including version, ABI, network trust and signing configuration.
3. Use a clean, controlled build agent and approved signing service or protected key store. Restrict the signing identity to the release job. Check certificate subject, fingerprint, usage, validity, chain, timestamp service and recovery ownership against an independently maintained register. Keep passwords, PINs, private keys, tokens and keystores out of commands, repositories, logs, archives and support exports.
4. Recheck dependencies against current advisories, including native tooling. Review the desktop peer exception in the [RC.6 qualification report](release-candidate-lab.md#rc6-hardening). Stop for a changed lockfile, unexplained dependency, missing key continuity or uncertain publisher. Record the approved unsigned input hash and expected output identity.

## Windows x64 · Authenticode and NSIS

1. Install root dependencies, then run `npm ci` inside `ezPosDesktop` with its project `.npmrc`. Run `node scripts/check-nsis.mjs`, `npm run check` and `npm test`. Confirm the inspected tree is NSIS only. Retain the established application ID, Windows profile path, protocol and installer scope.
2. The [lab configuration](../../ezPosDesktop/package.json) sets `win.signAndEditExecutable` to false. In the reviewed signing override set it and `win.signExecutable` to true and set `forceCodeSigning` to true. Set the approved version explicitly. Confirm the effective config before packaging. Configure the approved Windows signing provider to select the expected certificate, SHA-256 file digest and RFC 3161 timestamp with SHA-256. Remove any lab-only suppression of certificate discovery if the chosen provider requires discovery.
3. Build the desktop application and stage the UI. Use the [Windows builder](https://www.electron.build/win/) with the reviewed override, x64 NSIS target and `--publish never`. Sign the application executable and applicable owned binaries before packaging. Sign the uninstaller and final installer during packaging. Preserve vendor signatures. Stop if any required signing step is skipped or timestamping fails.
4. Inspect the installed payload in a clean authorized test environment. Verify the exact expected publisher, trusted chain and timestamp on the installer, application executable, uninstaller and other required binaries. Retain the final SHA-256 of each file and of `resources/app.asar`. Compare the packaged UI and offline asset inventory with the reviewed build. Repeat fresh launch, upgrade, pending-receipt recovery and rollback using the signed versions.

Run the following verification for each required signed file in PowerShell with the Windows SDK available. Supply the independently approved certificate thumbprint. Treat warnings as failures. See [Microsoft SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool).

```powershell
param(
  [Parameter(Mandatory)][string]$File,
  [Parameter(Mandatory)][string]$ExpectedThumbprint
)
$ErrorActionPreference = 'Stop'
$path = (Resolve-Path -LiteralPath $File).Path
& signtool.exe verify /pa /all /v /tw $path
if ($LASTEXITCODE -ne 0) { throw 'Signature or timestamp verification failed' }
$signature = Get-AuthenticodeSignature -LiteralPath $path
if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
    $signature.SignerCertificate.Thumbprint -ne $ExpectedThumbprint) {
  throw 'Unexpected signer, invalid chain or missing timestamp'
}
Get-FileHash -LiteralPath $path -Algorithm SHA256
```

## Android · release identity

1. Approve the channel first. For direct delivery use the protected app signing key compatible with the installed package. For Play App Signing, keep the upload key separate and verify delivered APKs against the **app signing certificate**. Confirm the actual package and certificate lineage on an existing deployment before selecting an upgrade path. See [Android signing guidance](https://developer.android.com/studio/publish/app-signing).
2. Build from the reviewed mobile source and shared core. Confirm the intended application ID against [app.json](../../ezPosMobile/app.json), the approved HTTPS `EXPO_PUBLIC_EZPOS_ORIGIN`, required physical ABIs, backup policy and minimal permissions. Exclude the lab suffix, debug signing configuration, temporary CA, emulator alias and synthetic data. Check the merged manifest and release network security configuration. Fail if the release is debuggable.
3. Allocate an unused version code higher than every installed version in that channel. Configure the release variant to use the protected signing provider. For a direct APK, build the release variant and verify the final artifact. If signing an unsigned APK separately, perform any alignment **before** signing. For Play, build the signed release bundle and keep publication disabled. Verify the bundle upload identity and separately inspect the APKs generated for delivery. Keep the signed bytes unchanged.
4. On a trusted build host use the SDK tools below on each final APK. Require a successful exit and review warnings. Compare the printed SHA-256 certificate fingerprint to the approved channel record, including any authorized rotation. Confirm package, version code, permissions and ABIs against the release ticket. [Android APK signature verification](https://developer.android.com/tools/apksigner)

```powershell
param([Parameter(Mandatory)][string]$Apk)
$ErrorActionPreference = 'Stop'
& apksigner.bat verify --verbose --print-certs $Apk
if ($LASTEXITCODE -ne 0) { throw 'APK signature check failed' }
& aapt.exe dump badging $Apk
if ($LASTEXITCODE -ne 0) { throw 'APK metadata check failed' }
Get-FileHash -LiteralPath $Apk -Algorithm SHA256
```

5. Prove in-place update and recovery using the authorized identity. For rollback, rebuild compatible previous code with a higher unused version code and the same signing lineage, verify independently and retest. Never uninstall, clear data or bypass Android downgrade checks. A different package ID cannot recover the lab application's private journal.

## Custody and release record

| Required entry | Value |
|---|---|
| Change ID, baseline digest, source changes and toolchain | ____ |
| Platform, channel, package ID, version, version code and architectures | ____ |
| Key reference, public fingerprint, publisher, validity and timestamp where applicable | ____ |
| Input and final hashes, verification logs and evidence location | ____ |
| Signed predecessor, compatibility test, rollback artifact and digest | ____ |
| Operator, independent reviewer and UTC timestamps | ____ |
| Signing authorization / distribution authorization | Pending / On hold |

Keep the signed derivative, manifest and redacted verification evidence separately under access control. If a key is lost, suspected compromised or mismatched, suspend releases, isolate the agent and notify the key custodian. Record affected versions, follow the platform recovery or revocation process and requalify the update path. Never silently replace the Android signing identity. Return to the [deployment gates](rc6-deployment.md#decision-record) for a separate decision.
