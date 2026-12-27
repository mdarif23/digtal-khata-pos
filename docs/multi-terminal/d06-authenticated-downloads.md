# D06.3 authenticated download rehearsal

**Private lab only. Public downloads, installation and rollout remain on hold.**
Windows and Android passed the same-PC transfer drill. The unsigned Windows
installer still has experimental one-CPU support. The Android APK uses a
disposable signer. The standard APK's startup failure on a translated x86
emulator remains recorded in [D06.2](d06-candidates.md).

## Scope

The operator CLI pins the length and SHA-256 of the standard D06.2 Windows
build 5 and disposable-signed Android code 4. The ARM64 emulator variant,
unsigned APK, AAB, D04 fixtures and other builds are excluded. The
[D06.1 offline inspection](d06-private-distribution.md) keeps its own pins.

A short-lived Node process binds only to `127.0.0.1` on an OS-assigned port.
The issuer models two testers on one account. Each grant has a random path
and a separate 256-bit bearer credential. The link alone cannot retrieve
bytes. The receiver gets both through local worker memory. No credential
appears in command arguments, saved links or audit events. A successful
transfer demonstrates possession of the lab credential. No external user
directory or real tester identity has been verified.

The issuer serves a verified in-memory snapshot. Each GET requires the
original host, grant path, bearer credential, matching digest ETag and
a bounded range of at most 1 MiB. Requests cannot skip forward. The
issuer checks expiration and revocation for each request, rejects concurrent
use of a grant and records authorization before sending bytes. The main
grant expires after five minutes or closes on verified acceptance. The
issuer can revoke a grant locally. There is no HTTP administration route.
Revocation cannot recall previously delivered bytes.

## Run on the isolated workstation

Use Node 24.2+ and an existing private sibling `lab` directory outside
the checkout and web roots. Set `$win5` to the D06.2 NSIS candidate and
`$apk4` to the D06.2 signed `lab-4.apk`. The command creates a fresh,
access-restricted directory per run. No installer is executed.

```powershell
node --test scripts/d06-access.test.mjs
$w = node scripts/d06-access-lab.mjs rehearse windows "$win5" | ConvertFrom-Json
$a = node scripts/d06-access-lab.mjs rehearse android "$apk4" | ConvertFrom-Json
node scripts/d06-access-lab.mjs audit windows $w.run
node scripts/d06-access-lab.mjs audit android $a.run
```

The first receiver closes its file and exits after syncing 1 MiB. A fresh
worker reads the length of `artifact.part` and resumes with the same live
grant. An invalid range response or broken HTTP body never advances the
checkpoint. Before acceptance the receiver hashes the entire file, including
the saved prefix. The operator checks it again, consumes the grant and
creates `artifact.bin` without replacing existing evidence. A separate
process checks the file against the local pins after the server stops.

Use `verify <platform> <run>` for an offline byte check. Use `audit` to
also reconcile `access.jsonl` against the scripted transfer, denial,
expiry, revocation, pause and completion events. These are local logs.
An administrator controlling the account could modify them. Keep incomplete
runs for review. A stopped issuer, expired grant, damaged prefix or failed
audit requires a fresh rehearsal. No grant survives issuer restart.

## Results

| Candidate | Run | Resumed bytes | Verified total | Blocks | Audit events |
| --- | --- | ---: | ---: | ---: | ---: |
| Windows x64 | `D06-private-2slGPi` | 120,878,822 | 121,927,398 | 117 | 248 |
| Android ARM64 | `D06-private-Ztwhpo` | 32,917,133 | 33,965,709 | 33 | 80 |

Both runs rejected the other tester's credential, a revoked transfer after
its first block, an expired grant and replay after completion. Both passed
offline verification and history reconciliation. Tests also covered a
damaged saved prefix, linked partials, an existing destination, an interrupted
response, invalid ranges, clock rollback and failed audit writes.

The regression run passed 33 release and access tests, 29 desktop tests,
126 mobile tests, 894 web POS tests and two website preview tests. The
architecture boundary check passed. No app, site, catalog or deployment
configuration changed.

## Remaining qualification

Use an isolated ARM64 target for the standard APK and a compatible signing
lineage for upgrade testing. Keep the existing phone installation intact.
Rehearse interrupted installation, rollback, pending sale recovery and shift
reconciliation before considering release. Remote tester authentication,
transport security, publisher signatures and public access require separate
qualification and approval.
