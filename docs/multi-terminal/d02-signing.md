# D02 signing rehearsal

On 2026-12-26, the isolated Windows lab used [D01 branded build 2](d01-packaging.md)
at commit `71b8d4a4dec8cedde86a583dfc951aad9f3547b3`. **Lab only. Public downloads,
store submission and rollout remain on hold.** All three signing identities
were disposable. No machine trust settings were changed and no production key
or timestamp service was used.

## Review record

| D02 output | SHA-256 |
| --- | --- |
| Windows x64 NSIS | `42DA0CE4B4D0ED352ECD22EC25E89E5E3F7850B8A0087A62E694DDB2BB3D011E` |
| Windows application | `EC880C29CFBBA0AAA4FC12945CB609587BC7E6AA7BE9F1E3221FF1DA88F66D56` |
| Uninstaller captured during packaging | `29D04F6DD270E3C7665CB1DD33052C08DC644F2132F97F2F1A4236422124C228` |
| Android direct APK | `1078F1A0BE3E4EF339DF2E743A991C7747C363EBFAA71CD2AFCD14916D02F8C6` |
| Android upload AAB | `049FE77EDC4D4BCE208BD21DCC2F099EA3F3B99305800653A28AED832F745409` |

The following lab certificate SHA-256 fingerprints apply only to this
rehearsal. All expire on 2026-12-28 UTC. Subsequent rehearsals use new keys
and will generate different fingerprints and signed bytes. Do not install
the certificates, reuse the lab identities or rely on these builds for upgrades.

| Role | Fingerprint |
| --- | --- |
| Windows | `AA3768AE07717881FF612754FD9CB363C443ED3C9A359BE6A361E800E853DCA9` |
| Android direct | `0BC7A15AF5E12DFD751800A55AFF51F4C05AE278E6151078EBF33000619A3146` |
| Android upload | `82BE157D33201CFB43A9E53834A21CA34DCB7A3BD670CAA9D50D4C3EA4E3A489` |

The Windows helper checked the 73-file D01 inventory before it signed a
separate copy of the application. It packaged that copy using electron-builder
26.18.0 and signed the uninstaller and final installer. Verification used the
public test certificate and its independently supplied fingerprint. The
extracted payload matched all 73 files. Only the application executable
changed from D01. The vendor helper and app.asar were unchanged. As in D01,
7-Zip reported trailing data after the embedded archive. The test checked
the captured uninstaller before embedding and the final NSIS file. No
installation or uninstall was performed. Wrong-certificate, unsigned
installer and unsigned payload substitution checks were rejected.

The direct APK passed v2 and v3 verification and 16 KiB ZIP alignment.
All 1,206 APK and 1,219 AAB payload entries matched D01. The JDK verified
each AAB payload entry against the upload certificate. The unsigned inputs
and swapped certificate fingerprints failed verification. JAR warnings for
the short-lived self-signed certificate and missing timestamp were expected
in this lab. No Play delivery certificate or installed upgrade was tested.

## Repeat in a new private lab

Use Node 24, PowerShell 7, the locked desktop dependencies, JDK 17 and
Android SDK Build Tools 36.0.0. The Windows helper checks the binary digest
of osslsigncode 2.16 for Windows amd64. Its upstream ZIP digest was
`125903750DEB7B633C57A81FE3C6AE945A271C30E382B9413A2AF4E4D6248EE3`.
Use trusted tool paths and an access-controlled external parent. Start from
the repo root. Do not supply release credentials in this environment.

1. Set `$inventory` to the original D01 Windows files list, `$payload` to
   the matching unsigned extraction and `$apk` and `$aab` to the two D01
   Android files. Set `$winRun`, `$androidRun` and `$extracted` to fresh
   paths outside the checkout. Keep the D01 evidence read-only.
2. Set `$signTool`, `$sevenZip`, `$java` and `$buildTools` to the local
   osslsigncode executable, 7-Zip executable, Java executable and Android
   build-tools directory. Run each step separately and stop on nonzero exit.

```powershell
$env:D02_PWSH = (Get-Process -Id $PID).Path
node --test scripts/d02-guards.test.mjs
node scripts/d02-windows-lab.cjs sign $signTool $winRun $payload $inventory
& $java scripts/d02-android-lab.java sign $buildTools $androidRun $apk $aab
& $sevenZip x "$winRun/package/ezPos-D02-lab-x64.exe" "-o$extracted"
```

3. Record the new public fingerprints separately at creation. Supply those
   recorded values as `$winPin`, `$directPin` and `$uploadPin` to a second
   verification pass. Compare the output hashes against the creation record.

```powershell
node scripts/d02-windows-lab.cjs verify $signTool $winRun $winPin $inventory $extracted
& $java scripts/d02-android-lab.java verify $buildTools $androidRun $directPin $uploadPin
```

4. Check that no temporary PFX or PKCS12 key files remain, including after
   an interrupted run. Keep only the lab outputs, public certificates,
   verification records and logs. Do not publish the installer blockmap.

## Production gates

Keep the helpers restricted to these lab inputs. For a release, separately
approve production IDs, endpoints, key custody, signing lineage and trusted
Windows timestamping. Use the [release signing procedure](rc6-signing.md)
and verify with an independent release reviewer. Rehearse fresh installs,
in-place upgrades, pending-payment recovery and rollback with the intended
production lineage before considering distribution. Lab success grants no
distribution approval.
