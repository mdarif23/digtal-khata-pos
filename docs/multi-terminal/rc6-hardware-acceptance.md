# RC.6 hardware acceptance record

**Deferred · No physical device or site tested.** This is a blank record for an authorized field rehearsal. Keep production isolated. Use test accounts, synthetic products, mock payments and a test drawer. A lab APK, emulator, PDF driver or simulated command cannot qualify a physical device.

## Prepare one record per setup

Copy this form into the restricted evidence location for each site, device combination and build. Leave the frozen original blank.

| Required before testing | Enter actual values |
|---|---|
| Run ID, date, local time zone and site consent reference | ____ |
| Operator, shift lead, release lead, incident contact and backup | ____ |
| Site, branch, register, installation and user aliases, assigned API and clock offset | ____ |
| Windows model, CPU, RAM, disk free, OS build, browser and profile alias | ____ |
| Android model, ABI, OS/security patch, free storage and camera | ____ |
| Scanner interface and mode, printer model, driver, port and paper width, drawer and display models | ____ |
| Router, shop server, UPS, independent restore destination, network conditions | ____ |
| Approved software versions, hashes, signer fingerprints and previous compatible readers | ____ |
| Approved workload, scan/checkout latency thresholds, test window and abort contact | ____ |
| Protected backup ID, recovery check, starting stock, drawer count and queue depth | ____ |

Record **Pass, Fail, Blocked or Deferred** per row with timestamps, observed values, evidence ID and initials. Use N/A only for a feature excluded from that configuration, with the reason and reviewer. Missing evidence leaves the row open. Test each supported combination, including each paper width and connection type actually proposed.

## Execute only after field authorization

Use a fresh test business. Start with BDT 0, an untracked BDT 100 base unit and counted inventory. For the standard sale tender BDT 120 and give BDT 20 change. Reset the fixture between independent scenarios only after reconciling the preceding one. Preserve outstanding work.

| ID | Exercise and pass criteria | Result / evidence |
|---|---|---|
| H01 | Verify signed package, assigned server, branch and cashier. Confirm the original web register opens, receipt search works and no unexplained operation is pending. Do not share an active drawer across clients. | Deferred / ____ |
| H02 | On each scanner, read known, unknown, repeated and rapid consecutive barcodes. Verify the exact variant and quantity per intentional scan. Unplug and reconnect. No phantom line or duplicate. Record scan count, errors and scan-to-cart p95 against the agreed target. | Deferred / ____ |
| H03 | On Android, deny then grant camera access, switch apps, lock and resume. Check manual search, focus, permissions and no background scans. Check Bangla and English labels and totals at the intended display size. | Deferred / ____ |
| H04 | Complete the standard cash sale. Print Bengali and English lines, long item names, totals, invoice ID and change. Verify alignment, margins and legibility. Simulate paper out and a disconnected printer. Recover by printing a marked copy of the same invoice. No second payment or drawer action. | Deferred / ____ |
| H05 | Observe the intended drawer action once on authorized cash collection. Inspect an uncertain result before any manual action. Verify no automatic reopen after reconnect, replay or reprint. Check the customer display shows only the supported customer view. | Deferred / ____ |
| H06 | Use independent tills and shifts on one branch. Sell concurrently, then race for one remaining unit. Confirm one winner, correct rejection on the others, no negative stock, no duplicate invoice and no cross-branch visibility. | Deferred / ____ |
| H07 | Disconnect WAN with the shop API reachable, then separately disconnect a till from its assigned API. Do not redirect it to another writer. Verify the approved offline limits below, no unauthorized checkout and correct pending indicators. | Deferred / ____ |
| H08 | With a reserved Android basket, interrupt connectivity after recording cash, restart offline, then restore connectivity. Verify the original key, blocked new cash until verification, one receipt on replay, bounded retries and explicit return of unused stock. | Deferred / ____ |
| H09 | On dedicated disposable equipment, use the approved power-interruption procedure during a test shift. Check UPS behavior, safe restart, original SQLite journal and recovery after a committed sale with a lost reply. Test low storage with a bounded fixture. No lost, duplicated or silently cleared operation. | Deferred / ____ |
| H10 | Rehearse signed upgrade, compatible rollback and replacement. Fence the old writer, account for every grant and verify credentials and receipt history on the approved reader. Measure reconciliation and replacement independently. | Deferred / ____ |
| H11 | Rehearse independent-site restore. Verify the old writer stays fenced. Compare the last protected off-host commit, every intervening sale, tender, stock movement and pending request. Record first new test sale acknowledged at both ends and recovery times. | Deferred / ____ |
| H12 | Count cash and stock independently, match receipts and approved adjustments, verify queues and pending hardware actions, then reopen the original web POS. Verify unchanged merchant settings, checkout and prior receipt lookup. | Deferred / ____ |

### Limits and evidence

- Apply the [approved internal limits](checkout-ownership.md#approved-disconnected-limits) only where enforced. Require a named assignment, verified time and access, open shift, valid subscription and exclusive stock. Android requires a previously reserved exact basket. Only walk-in BDT cash and whole untracked base units qualify. No discounts, overrides or negative stock.
- Verify BDT 2,000 per basket, BDT 10,000 unconfirmed per device and BDT 20,000 per branch. Try one poisha over each bound. Stop at the earliest of four hours from verification, business midnight, shift end or access, allocation or subscription expiry. Reject unknown time, clock rollback and unavailable storage. No new disconnected permission follows from this form.
- Use the [approved recovery targets](phase-12-recovery-and-limits.md). Cloud recovery within 60 minutes and shop recovery within 30 minutes both start at interruption. Replacement register within 60 minutes starts **after reconciliation**. Report the reconciliation delay separately. Require zero confirmed sales lost with independent evidence.
- Record the count, p95, maximum and error count for the agreed workload. Keep only redacted screenshots, print samples, timing logs and reference aliases in the report. Keep sensitive originals restricted. Never attach passwords, pairing codes, customer details, signing keys or raw profiles.

## Close and sign off

| Measure | Before | After | Expected / exception |
|---|---|---|---|
| Cash, change and counted variance | ____ | ____ | Standard sale net +BDT 100, variance 0 |
| Stock and outstanding reservations | ____ | ____ | Standard sale −1 unit, all holds explained |
| Unique invoices, tenders and movements | ____ | ____ | One matching set per standard sale |
| Queue, oldest pending age and unknown device commands | ____ | ____ | No unexplained or unresolved work at acceptance |
| Cloud / shop / replacement / reconciliation durations | ____ | ____ | Record each clock separately |

**Stop immediately** on unsafe equipment, wrong scope, unknown payment, missing evidence, duplicate, unexpected stock/cash difference or an unreachable responder. Pause affected writes. Preserve the original device and use the [incident procedure](rc6-deployment.md#stop-and-recover). Never charge again to recover an invoice.

Operator ____ · Shift lead ____ · Release lead ____ · Date/time ____ · Exceptions and retest IDs ____ · Decision **Deferred**.

Field acceptance alone cannot authorize rollout. Keep the [group approval conditions](phase-13-handover.md) in force.
