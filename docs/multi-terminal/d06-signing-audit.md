# D06.5 signing preparation and release security review

**Decision on 27 December 2026 — hold production signing, downloads and rollout.**
The private rehearsal passed. No production credentials, timestamp service,
certificate installation, store submission, device installation or publishing
job was used. The D06.2 and D06.4 installations used different signing
identities. Do not install this rehearsal's files over them.

## What was tested

The inputs were [D06.2](d06-candidates.md) from D05 commit
`70fde128a7385271626d2c6dc85e8d75cd12eb0e`. Copies of the
[D02 signing tools](d02-signing.md) ran in an account-restricted directory
outside the checkout with D06.2 input digests substituted and outputs
labelled D065. The repository's D02 tools retain their original restrictions.
The local audit folder is `D065-910b9f7438` under the sibling lab directory.
Use the evidence and recorded public hashes for inspection only.

### Windows x64

The first NSIS rehearsal carried the vendor's unsigned `resources/elevate.exe`
even with elevation disabled. The desktop configuration now sets
`packElevateHelper` to false alongside `perMachine` and `allowElevation`.
Use a fresh output directory. Reusing an unpacked directory can carry old
files forward. Reassess the helper if the installation scope changes.

For the second rehearsal, the reviewed 73-entry inventory was reduced by
exactly that file. The resulting inventory SHA-256 was
`89064EE5F98481386C2BD6456AD19891BE779D0006F392D11F10A2639378DD8B`.
The isolated builder used electron-builder 26.18.0, the new per-user
configuration and publication disabled. Only the signed application
executable changed among the remaining 72 files. The extracted archive
matched the full inventory including `app.asar`. 7-Zip reported trailing
data as in D06.2. The lab verifier checked the application, captured
uninstaller and installer with the test certificate. Windows reported
`UnknownError` for trust and no timestamp on all three. A wrong signer,
truncation and a one-byte change failed verification. The rebuilt installer
still needs an isolated installation and upgrade rehearsal.

### Android ARM64

The D06.2 unsigned standard APK and AAB were copied unchanged. The direct
APK passed v2/v3 verification and 16 KiB ZIP alignment. All 1,206 APK
and 1,219 AAB payload entries matched the unsigned inputs. Every AAB
payload entry was verified with the separate disposable upload certificate.
Swapped certificates, unsigned inputs and a changed or truncated APK
were rejected. No Play-delivered APK was tested. No signing private keys
remained in the output directories after the helpers exited.

### Rehearsal SHA-256 records

| Lab artifact or certificate | SHA-256 |
| --- | --- |
| Windows certificate, second run | `5E036CB40CEB9C3B17CC65C46686EAF7306843E4233E0FA2ACE933A16D60E57B` |
| Windows application | `3EC49407ED167535DC8F59056EAB8370664920293E509853BD3A30FC5D6B3A5B` |
| Windows uninstaller | `0AB239825A51304E33924534B03CA3E72320FF762AB3609BC54606E9F271F196` |
| Windows NSIS, second run | `FB67C613FDF0F457736696698646D26C3325886B9FDD763F63B232A8BAB0931C` |
| Direct APK certificate | `A02039C423119E4567A9C4EEB373D51B9392200B47A850A7A9F954C80D948508` |
| Upload certificate | `1A2EC0393542440495FF265D43CF77DDD73FE64FF30D8239F05ED8654AE98D54` |
| Direct APK | `04FB6DBE22542A7C33873932234F68995B059924835A6ED306B7FF8E67426AC9` |
| Upload AAB | `F701FE285385F1422566D5538045B2296B40EDD0AC7198ADD52CE53E8B3E8F30` |

## Source and delivery checks

Run the following from the checkout with workspace dependencies installed.

```powershell
node --test scripts/d06-release-guard.test.mjs
node scripts/d06-release-guard.mjs
```

The workspace CI job now runs these checks. The guard inspects staged
filenames and private key headers, public files including ignored files,
and both approved storefront ZIPs against the source manifests.
Git and all five Docker contexts exclude mixed-case native installer and
key filenames. Keep credentials and artifacts outside the repository.
These checks do not scan Git history or prevent a local dev server from
serving a file copied into its public directory after the check.

The local pass inspected 3,592 indexed paths and 35 public files. npm audit
reported zero known advisories for the workspace, desktop, mobile, website
and storefront lockfiles including development dependencies. This does
not cover Gradle, the SDK or all native tooling. The architecture check,
38 release tests, 29 desktop tests, 128 mobile tests, 894 web POS tests and
62 website tests passed. Docker builds and hosted CI were not run in this
phase. The one-CPU Windows configuration remains experimental.

## Production signing handoff

Use the [signing procedure](rc6-signing.md) with a new release record.
Do not use any digest or identity above as a production trust anchor.

1. Record an approved commit, clean build agent, dependency and tool
   versions, reviewed source and artifact hashes, operator, key custodian
   and independent verifier. Refresh the dependency and native tool audits.
2. Confirm control of the proposed commercial IDs `com.ezpos.desktop` and
   `com.ezpos.mobile`, the production HTTPS origin and each distribution
   channel. A new identity requires an explicit migration plan for pilot
   registers. Confirm no pending transactions before migration.
3. Obtain signing authorization separately. Keep private keys with the
   approved signing provider. Use publicly verifiable Windows publisher
   trust and SHA-256 timestamping. Record the Android direct, upload and
   Play app-signing certificates by role. Verify lineage against previous
   deliveries. Keep distribution disabled.
4. On a trusted verifier use [the read-only checker](../../scripts/d06-verify-signed.ps1)
   from PowerShell 7. Supply the expected signed file digest and certificate
   SHA-256 from independently reviewed records. Run Windows checks separately
   for the app, uninstaller and installer. Verify the publisher identity,
   effective build settings, timestamp policy, endpoints, permissions and
   release inventory independently.

```powershell
./scripts/d06-verify-signed.ps1 -Channel Windows -File $exe -FileSha256 $fileHash -SignerSha256 $publisherPin -SignTool $signToolExe
./scripts/d06-verify-signed.ps1 -Channel AndroidDirect -File $apk -FileSha256 $apkHash -SignerSha256 $directPin -VersionCode $approvedCode -BuildTools $buildTools -Java $javaExe
```

For Play delivery, check the upload AAB separately using the upload
certificate, then run the APK check with `AndroidPlayDelivery` and the
**Play app-signing certificate** on the delivered ARM64 package. The
checker expects the proposed commercial package, an ARM64 APK with native
libraries and a single reviewed signer. It does not qualify split APK
sets or signing rotation. Its ten rejection cases passed locally.
The trusted production success paths remain untested. A successful check
keeps distribution on hold.

5. Rehearse the exact signed installation, interruption, update, data
   retention and rollback with unresolved sales and shift reconciliation
   in isolated targets. Resolve the translated emulator issue separately.
   Record a distinct publication and deployment decision only after review.

The verification procedure follows [Microsoft SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool),
[Android app signing](https://developer.android.com/studio/publish/app-signing)
and [apksigner](https://developer.android.com/tools/apksigner).
