# RC.38 · Final software qualification

**Software result.** The tested register workflows and S01–S12 simulations passed across runs. No unresolved money, inventory, privacy or recovery defect surfaced in these tests. Field acceptance and the residual risks below remain open.

This record covers an isolated software exercise on 23 December 2026. It authorizes no production changes. Hardware acceptance, field signing and distribution remain deferred. The lab data, terminals, identities, payment responses and receipts are synthetic.

## Candidate identity

The source starts at RC.37 commit `a0ca91ea29fcb93c8f1741bbb0ad5f63dd070d95` on `development`. The candidate patch updates two lockfiles, the assistant layout, the Playwright server configuration, and the media upload and accessibility tests. Apply the recorded patch to that exact revision in a new isolated checkout. Verify the patch digest and the resulting lockfiles against the manifest. Keep the website working-copy changes separate.

- **Windows** uses unsigned `ezPos Pilot Setup 0.10.0-rc.38.exe`. The new build includes the updated POS chart dependency and the corrected mobile-width layout. SHA-256 `ad61a70609f7ae7e31d43f3ca36c5607c6885c0b89b7c094dbfa36f72fbd8b31`. The NSIS extractor reported trailing data. All 73 extracted files matched the unpacked build, with the correct version, shared checkout setting and 376 offline assets.
- **Android** keeps the exact RC.37 lab APK as the RC.38 qualification input. Neither dependency change affects the mobile package. SHA-256 `c3994db3f001376ad3bbed79afecce13884270cb3c62d863a5bca11d5c933f74`. The app ID is `com.ezpos.mobile.pilot.lab`, version code 37, for an x86_64 emulator and a lab-only TLS origin. The separate recovery builds below are test tools.
- **Web POS** was built from a clean workspace installation. The lock changed only the transitive es-toolkit package, from 1.43.0 to 1.54.0, within Recharts' declared range. The previous POS unit run was stopped when this dependency changed. After the layout correction the complete unit suite ran again. The web API and installed clients' business logic are unchanged.

See the [97-workflow and 120-route review](rc38-feature-review.md), [software and dependency audit](rc38-software-audit.md) and [failure drill results](rc38-failure-drills.md). The review lists 43 supported workflows, 29 with explicit limits, six policy restrictions, 15 office-only groups and four field gates. The review does not establish complete native parity or constitute user sign-off on exclusions.

## Results

| Coverage | Lab observations |
| --- | --- |
| Backend | All 205 test files accounted for. Four database shards ran 203 files with 1,708 passes and four opt-in skips. The device session file passed 25 tests with SQLite recovery enabled. The paired-server file passed all 31 cases across runs. An initial second-shop health check timed out. The unchanged ten-case repeat included the prerequisites and passed. |
| Opt-in coverage | The mock assistant and local object store profiles passed 26 and 10 cases, and the internal pilot passed four. These profiles cover the skipped cases and overlap the main runs. |
| Contracts and clients | Shared build, declaration and boundary checks plus 52 tests passed. Desktop passed 15 tests and Android passed 101. All three clients passed TypeScript. Storefront passed 19 tests and typechecking. Backend compiled and checked 22 storefront routes and scopes. |
| Web register | The corrected build passed all 717 tests across 138 files. 54 distinct browser checks passed across runs. The final core suite passed 35 of 35. The overlapping extended suite passed 27 of 28 before the terminal-dialog sequencing fix. Its accessibility case then passed three consecutive runs. |
| Packaged Windows | The final extracted installer passed all 15 packaged scenarios. Both upgrade orders preserved the original operation keys and reconciled three closes, BDT 300, seven remaining units and zero pending requests per run. The replacement drill passed 20 checkouts, with p95 of 520 ms in this lab. |
| Cross-platform settlement | Four distinct invoices, four units, BDT 400 cash and three balanced shifts. The competing cashiers had only one last-unit winner. |
| Failure drills | S01–S12 ran in software. S05 recovered lost responses with the original payment key on web and installed registers. S07 stopped replay after a register change and protected another cashier's cart. S11 preserved the web basket on storage failure with no sale sent. See the detailed drill record for the other cases, opt-in coverage and simulation boundaries. |
| Load and offline | All three cases passed. Over five minutes, eight cashiers and five readers used 10,001 products, 6,000 prior sales and 2,000 purchases. The test reconciled 2,379 new keys, 2,379 payments, BDT 237,900, 8,379 total distinct invoices and 2,621 remaining units. A bound register recorded offline cash and replayed exactly once after tab closure. These timings describe only the lab. |

### Findings corrected during the runs

1. The workspace and storefront dependency updates removed their respective runtime and development advisories. The separate website is covered in the risk register.
2. At 390 pixels, the business review controls covered the chat title and delete button. The title and edit actions now wrap as a group, and the review controls fit the available width. The original rename, history, evidence, cancellation and delete flow passed after the change.
3. The isolated Playwright API initially constructed a synthetic upload URL with the default `http://localhost:3000` origin. That listener rejected the test image with HTTP 400. The test API now uses the configured isolated origin for generated URLs. The upload test checks that origin before sending the body and refuses redirects. The four focused assistant and media checks passed.
4. The checkout heading was intermittently inaccessible while the terminal setup dialog was open. The test now completes setup before checking the heading. The same assertions remain. The earlier installer was superseded after the layout change. The final verifier initially looked in the earlier candidate directory and rejected the digest. Pointing it at the new installer verified the complete payload without changing the expected digest.

### Android in-place recovery

On a cloned Android 16 emulator, waited through a system UI startup warning and retried a rejected sign-in before enrollment. Opened a zero-cash shift on the RC.36 lab APK and completed one BDT 10 tea sale. Upgraded in place to the candidate. For the second payment a separate connection held the sales table in the disposable mobile database. The harness verified the blocked checkout, force-stopped the app and released the database lock. The server committed the sale and the app had no acknowledgement. On restart it warned against collecting again.

Installed RC.36 code with version code 38 over the same journal. Retrying the pending key recovered the existing receipt. The two original payment references, two sales, BDT 20 cash and 28 remaining units matched. Repeated the interruption in reverse and installed RC.37 code with version code 39. Recovered the third receipt and closed the original shift. SQL confirmed three unique paid sales, three cash payments, three inventory movements, 27 remaining units out of 30, zero reserved, one reconciliation and zero variance on BDT 30. No uninstall, data clear or downgrade override was used between versions.

Both higher-code builds matched the earlier signed lab packages' permissions, lab signer, certificate, API origin and Hermes bundle for the corresponding release. The source map comparisons covered 699 and 702 entries. Android alignment, version and signature checks passed. Windows and Android reader checks also recovered both directions on independent journal copies, rejecting an incorrect variance and preserving the original pending records.

## Isolated rollback procedure

1. Stop new payments at the affected terminal. Record the business, location, cashier, shift, terminal and pending operation references. Check server receipts and reservations. Keep uncertain money blocked for review. Never collect a second payment to clear a pending screen.
2. Verify the qualified SHA-256 manifest and the prior reader's compatibility. After clean shutdown, capture a complete protected profile with its journal and vault using the approved backup procedure. Keep the original intact. Test restoration on an authorized isolated clone first. A snapshot alone cannot account for newer payments.
3. For Windows, keep the same OS identity and protected profile. Reopen with the verified prior package only if the reader and version checks passed. For Android, keep the app ID, lab signing lineage and app data. Install the verified compatible build with a higher version code. The rollback APK is code 38 and the return build is code 39. Both are for this test sequence only. Stop if a newer code is already present or identity, signature, journal or operation scope differs.
4. Use the original payment or close request to reconcile. Compare invoice and payment counts, amounts, customer balances, reserved and available stock, movements, and shift totals with the server. Resume lab checkout only after differences are explained. Restore the verified forward reader in the same way. Escalate mismatches with the original evidence intact.
5. For the web lab, restore the preceding verified web build and compatible API together with native enrollment and pilot capabilities disabled. Preserve browser storage and let the original cashier resolve pending work. Never reverse a committed payment by restoring an older database.

## Residual risks and exclusions

| Remaining item | Disposition |
| --- | --- |
| Prior evidence loss | RC.6 and the retired Windows backups and receipts were previously reported deleted. The current checks cannot recreate or attest to those originals. Verified 262 surviving manifest entries from RC.33 through RC.37 and six parent emulator files. |
| Distribution and hardware | No production keys, deployment, field hardware, real provider transactions, scanners, printers or cash drawers were used. Android x86_64 and unsigned Windows packages are unsuitable for distribution. Field acceptance and the signing and deployment gates remain outstanding. |
| Native limits | Preserve the approved offline ceilings. Ordinary Android draft recovery excludes customer-specific and adjusted lines. Use Hold for unsupported baskets. Review a Windows draft only in its protected session and recheck the current shift and prices. The five-minute stock warning grants no selling rights. |
| Payments and displays | External exchange collections recorded with supervisor confirmation remain distinct from provider-verified payment. Keep unsupported delivery reversals on the web and the narrower display and filter workflows within the feature review's limits. |
| Website tooling | The separate website still has 12 flagged development package entries including three critical. No runtime finding remained in the seven npm lockfile scopes. An optional isolated website patch passed 55 tests, typechecking and both audits. The existing 28 lint errors and one warning remained unchanged. The patch is outside this candidate and was left unapplied to preserve the existing website edits. |
| Scope of verification | The workflow matrix is a source and evidence review. It is not 97 independent hardware trials. Tests used mock and local services. Hardware tests, real recovery-site exercises, the separate SaaS website journey and production rollout remain outside this run. |

## Local record

Use only `EZPOS_QA_EVIDENCE/38/qualified` for this software snapshot. Its manifest lists candidate files, recovery packages, the reproducible patch, the lockfile copies and the reports. The main evidence index in `EZPOS_QA_EVIDENCE/38/proof-hashes.json` also covers the test logs. The Android run and forward-versioned recovery evidence are under `D:/ezpos-c38lab` and `D:/ezpos-r38`. The optional website trial is under `EZPOS_QA_EVIDENCE/38/site-check`. These local records are separate from the Git history. Keep raw profiles, test credentials and local databases out of distribution artifacts.

The emulator and all ten database fixtures stopped. No listeners remained on the checked test ports. The two previous working directories named `candidate` and `freeze` in lab 38 predate the layout correction. Use the separate `qualified` directory and verify `manifest.json` before any later lab rehearsal.
