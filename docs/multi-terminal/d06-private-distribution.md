# D06 private distribution and release qualification

## D06.1 offline inspection

The first rehearsal tests handoff controls on one isolated PC. Public downloads,
installation, automatic updates and production rollout remain disabled. One-CPU
Windows support remains experimental. No file was sent to another person,
device, hosting service or store.

The source baseline for the regression checks is `70fde128` on `fix-bug`.
The only permitted transfer inputs are two archived [D04 fixtures](d04-private-transfer.md).
Both predate the D05 notification changes. A successful inspection cannot
qualify this source baseline or either artifact for installation.

| Fixture | Local qualification result | Release decision |
| --- | --- | --- |
| Windows x64, 0.9.1-d01.4 | Matched 121,925,609 bytes and the pinned digest. Authenticode was absent. The PE header checksum was zero and the verifier warned about the mismatch. | Hold |
| Android ARM64, 0.10.0 code 2 | Matched 33,961,613 bytes, package ID and ABI. APK v2 and v3 signatures, the D04 disposable certificate fingerprint and 16 KiB ZIP alignment passed. | Hold |

The Android certificate SHA-256 was
`C74BEEB768D16181DDBA5EA29AB7A5382D63FAAEF65772A35FFEB3D606CD00C8`.
The Android code 3 rollback, emulator package, Windows D02 installer and
other inputs are excluded. The CLI pins file sizes and SHA-256 values.
Signature and alignment checks above were performed separately with the
local Android build tools and Windows signature verifier.

## Rehearse a handoff

Use Node 24.2+ and an existing private sibling `lab` folder outside the
repository and any web or sync root. Run from the checkout. Set
`$windowsFixture` to the archived D04 build 4 EXE and `$androidFixture`
to the D04 handset run's `v2.apk`. Never execute or install a staged file.

```powershell
node --test scripts/d06-private-lab.test.mjs
$win = node scripts/d06-private-lab.mjs issue windows "$windowsFixture" | ConvertFrom-Json
$phone = node scripts/d06-private-lab.mjs issue android "$androidFixture" | ConvertFrom-Json
node scripts/d06-private-lab.mjs review windows $win.run
node scripts/d06-private-lab.mjs review android $phone.run
node scripts/d06-private-lab.mjs audit windows $win.run
node scripts/d06-private-lab.mjs audit android $phone.run
```

To cancel a pending inspection, run `node scripts/d06-private-lab.mjs revoke <run-name>`
before review. The first review or revocation wins. Expiry, an incomplete
decision or an interrupted copy requires a fresh issuance. Preserve the
original folder for inspection. Audit rechecks the original decision time,
ticket and current file bytes without renewing the ticket.

Each issuance creates a fresh directory. On Windows, a private access rule
for the current account is applied before copying and checked again on use.
The inbox contains only a renamed binary and a signed one-hour inspection
ticket. Its public verification key stays with the local issuer outside the
inbox. The disposable private key exists only in memory. The signature
authenticates the lab ticket and confers no installer or publisher trust.

Expiry and revocation control the local review command. They cannot recall
bytes, restrict an administrator or defend against someone controlling the
issuer account. This setup simulates both sides on one PC. No recipient
authentication service or external download link exists.

## Rehearsal results

Both fixture inspections passed independent process audits. Cross-platform
requests and duplicate reviews failed. A separately revoked Android ticket
could not be reviewed. Automated checks covered modified metadata, unexpected
files, truncated transfers, expiry, competing decisions and interrupted writes.
The default desktop, mobile and web POS suites passed, as did the website
tests for the disabled-by-default, loopback-only download preview.

## Remaining qualification

1. Produce versioned candidates from the reviewed source commit and record
   their build inputs, digests, publisher signatures and compatibility.
2. Rehearse authenticated private recipient access, cancellation and an
   independent verifier on isolated targets. Keep the site disabled.
3. Verify installation, upgrade, interrupted installation and rollback with
   the intended signing lineage. Include pending transactions, SQLite
   recovery and shift reconciliation. Keep one-CPU Windows experimental.
4. Record separate release approval before enabling any public distribution
   or rollout. No review result from this tool grants that approval.
