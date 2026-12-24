# Final software audit · S01–S12

**16 December 2026 · All 12 software scenarios passed in isolation after one web POS fix. Production remains on hold.**

The lab used synthetic businesses on a Windows host, disposable PostgreSQL databases on loopback, local HTTP servers and mock payment responses. The working tree was based on `506c0c58`. The [previous pilot evidence](phase-13-handover.md) remains a separate snapshot. The current web POS was built and tested from source. The previously packaged Windows readers exercised their own protected v1 journals. Android used the mobile SQLite code under Node.

## Finding and correction

**S07 failed before the fix.** On a shared browser, reads already hid other cashiers' sales. A delayed write carrying the original scope, or a new scope reusing the original key, could replace an IndexedDB entry. The browser reproduced both cases across user, business, branch and terminal changes. This was an isolated storage test. No real merchant records were involved.

[The outbox writer](../../apps/web-pos/src/features/pos/offline/db.ts) now checks the current register before opening storage and again inside the read/write transaction. It reads the existing key without filtering and aborts on an ownership or destination mismatch. [The browser regression](../../apps/web-pos/e2e/queue-recovery.spec.ts) also switches cashier while the write is suspended and confirms that the original cashier can still update the unchanged record. No database upgrade or queue rewrite is required.

The [offline smoke fixture](../../apps/web-pos/offline-allowance-smoke.mjs) was missing the current server-mode and destination inputs. It now supplies those inputs and seeds the historical unscoped format directly for recovery testing. The production recovery procedure still requires explicit matching of the original sale.

## Control receipts

The [30-pen control](../../apps/api/src/test/salesUom.integration.test.ts) used separate stock fixtures for the two cases, one box of 12 at BDT 120 and two pieces at BDT 12 each. There was no tax or discount. The second sale used a named customer. Repeating the original request returned the original sale. Forced failures across ten posting tables left the pre-sale balances unchanged.

| Result per fixture | Invoice | Cash posting | Due | Units moved | Remaining | Cost | Margin |
|---|---:|---:|---:|---:|---:|---:|---:|
| Cash | 144 | 144 | 0 | 14 | 16 | 70 | 74 |
| Cash plus due | 144 | 100 | 44 | 14 | 16 | 70 | 74 |

## Failure matrix

Each drill ID is the public reference for the corresponding test and capture below. Operation UUIDs, merchant details and raw logs stay private. Other drills use purpose-specific fixtures such as 201 queued sales, a single remaining unit or two distinct serials. Counts from separate runs overlap.

| Drill | Interruption and required result | Observed evidence |
|---|---|---|
| S01 | Stop after 200 uploads. Keep the remainder visible and block stock replacement. | [Agent](../../apps/api/src/test/syncAgent.integration.test.ts) reported 200 pushed and one pending. [Managed repair](../../apps/api/src/test/stockRevision.integration.test.ts) refused to fetch with one outstanding receipt. |
| S02 | Accept only the customer. The dependent sale must wait. | The first push reported zero sales and one pending. The second sent the mapped customer ID and settled the sale on its own acknowledgement. |
| S03 | Exhaust retries. Preserve the sale and freeze replacement. | No automatic operation or stock request, one outstanding receipt on the correct branch. A separate paired-server case recovered the original payment after the retry ceiling without a second cash movement. |
| S04 | Sell one unit after the stock response is built. Reject stale stock. | The revision was discarded. Local quantity fell by one and the pending sale survived until upload. |
| S05 | Drop a successful reply and replay the same operation. | [Browser checkout](../../apps/web-pos/e2e/pos-checkout.spec.ts) recovered after reload and network failure. [Windows](../../apps/web-pos/e2e/windows-upgrade.spec.ts) replayed the saved payload with one invoice, payment, drawer entry and deduction per sale. |
| S06 | Deliver callbacks early, concurrently, repeatedly and after capture. | [Mock payment notifications](../../apps/api/src/test/saleIntents.integration.test.ts) preserved one captured payment ID, one BDT 25 payment and zero due after a late invalid callback. Early verification before session creation returned also settled once. |
| S07 | Change register during replay. Block disclosure, alteration and further submission. | [Replay test](../../apps/web-pos/src/features/pos/offline/offlineStore.test.ts) retained the pending sale and made one request. Chromium rejected delayed and colliding writes after the fix. The original record survived reload. |
| S08 | Race two tills, an online reservation and an offline grant for the final unit. | In three [allocation races](../../apps/api/src/test/offlineTerminal.integration.test.ts), sales plus online holds plus offline allocations equalled exactly one. |
| S09 | Cross expiry during a simulated seven-day interruption. Preserve committed cash. | [SQLite](../../apps/mobile/test/allowances.test.mjs) reopened with both baskets intact. Advancing the supplied clock seven days blocked new spending. Only the previously paid basket uploaded, once. The unused basket was explicitly surrendered. A separate API test confirmed late replay of a pre-expiry receipt. |
| S10 | Change readers with pending cash and restore a backup in isolation. | Windows 0.9.1-alpha.1 → established 0.9.0 → candidate recovered the same operation in both directions. [SQLite backup](../../apps/desktop/test/journal.test.cjs) and a restored LAN database replayed without duplicate sales. |
| S11 | Stop the process before, during and after storage commit. | Desktop and Android SQLite crash tests preserved either no committed payment or one recoverable payment. Full or unwritable storage rolled back the debit. The web POS kept the cart and sent no sale when recovery storage was unavailable. No physical slip was printed. |
| S12 | Interrupt page two while editing the product, deleting an alias and selling a serial. | The [shop worker](../../apps/api/src/test/crossMode.integration.test.ts) restarted with page zero staged, resumed at page index one and converged to the revised name and 204 aliases. The sold serial was restricted locally. Cloud rejected its resale with HTTP 409 while a different serial remained in stock. One BDT 100 payment and one unit remained accounted for. |

## Capture checks

The core suite covers S01–S06 and S08. The paired suite adds real shop and cloud processes, queue recovery, customer attribution, shift histories, dues, stock and restore checks. The catalog run uses a separate cluster. Web unit tests include S07. The two browser runs cover S05, S07 and S11. Windows adds S10. Desktop and mobile suites cover S09–S11. The allowance smoke test exercises two tabs and 187,501 grants. The guard suite checks evidence readers and package boundaries.

| Local capture | Passed | SHA-256 |
|---|---:|---|
| audit-core-final.log | 81 | `bdcc92db825e221e67b07cc55d9ff76767ff5c103a05856a28e36b7352b6963f` |
| audit-cross.log | 31 | `295c87ae3ff99edf0ea3adea07fcce1fea37e18d96e0242d36d425ddfe35219d` |
| audit-catalog.log | 4 | `f985fe4a4e0accf16f287fc13cfc9c5ce366c8d0278627439b1a494077b77d31` |
| audit-desktop.log | 9 | `cb889058d9ec3a5d0a766bd7723b9c1bf261b4c67110a431d70a7210061855ac` |
| audit-mobile-all.log | 45 | `84cb5dad2e6ba6364d84886e625de0058852d1abbe310dfbc5884756822589df` |
| audit-windows.log | 11 | `9901bc3c1be06c28ee91939f26aee06db54f86e35c5303bf2af02fa2d3c586fc` |
| audit-weboff.log | 10 | `7190e4e71b3e401958da4375655c5eeadd0ce49130dca8449833fca046037f55` |
| audit-units.log | 672 | `549b4526585f7a23c6412b9af2dd9c76a09148e1e6ca1fe40fb97d2657404070` |
| audit-allowance.log | 7 | `20e52dc7bb7e32fda34f017a4b124c80b0bb76408c6b995a180625922f6f0ea8` |
| audit-guards.log | 23 | `cb2cb250c8a757530388977d4de82bd1345feef5c4c8d2d0c9ee3b9da6a720b8` |

The API, web application and queue browser spec passed TypeScript checks. Package boundaries and whitespace checks passed. All 21 saved Phase 12 captures, 12 prior close records and four Phase 13.4 captures still matched. Compare the original local files using `Get-FileHash -Algorithm SHA256`. Fresh reruns have different timestamps and digests.

## Reproduction

Use the [disposable environment](phase-12-recovery-and-limits.md#reproduce-in-an-isolated-lab). Keep jobs disabled and the provider set to mock. Do not use a merchant profile. Run the following from `apps/api` with integration mode enabled on loopback `ezpos_test`. Run the paired commands separately. They recreate their stage databases and need unused ports 3100 and 3200, PostgreSQL 18 tools and a fresh disposable cluster via `EZPOS_PITR_TEST_PORT`. Leave archive, standby, hardware and desktop LAN switches off.

```powershell
node --import tsx --test --test-force-exit --test-concurrency=1 --test-reporter=spec src/test/syncAgent.integration.test.ts src/test/stockRevision.integration.test.ts src/test/salesUom.integration.test.ts src/test/lanSync.integration.test.ts src/test/offlineTerminal.integration.test.ts src/test/saleIntents.integration.test.ts
node --import tsx --test --test-force-exit --test-reporter=spec src/test/crossMode.integration.test.ts
$env:EZPOS_LINK_DRILL='1'
$env:EZPOS_CATALOG_DRILL='1'
node --import tsx --test --test-force-exit --test-reporter=spec --test-name-pattern='cloud boots|rotates the stopped|cloud→LAN|S12 resumes' src/test/crossMode.integration.test.ts
```

Require the S12 case and `CATALOG_RESTART` marker. Close that shell to clear the flags. Repeat the [two browser configurations](phase-13-handover.md#reproduce-and-verify), POS unit tests and `node offline-allowance-smoke.mjs` from `pos`. Run the desktop journal and profile tests against the compiled desktop modules. From `ezPosMobile` run `node --experimental-strip-types --test --test-reporter=spec test/*.test.mjs`. From the root run `node --test scripts/*.test.mjs` and `node scripts/check-boundaries.mjs`.

**Release hold.** The two [legacy Windows installations](legacy-windows-recovery.md#formal-retirement) were subsequently retired in the isolated lab. The original profiles, backups and receipts remain preserved. No new acknowledgements or stock corrections were fabricated. Physical equipment, independent-site recovery, signed distribution, named support responders, merchant training and real business closes remain outside this audit. Retain the compatible readers. No production database, deployment or enrollment changes were made.
