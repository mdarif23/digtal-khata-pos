# Phase 13.4 · Controlled groups and support handover

**16 December 2026 · Isolated lab complete · Production and merchant expansion on hold**

[Cashier and shift lead guide](phase-13-shift-guide.md) · [Reconciliation](phase-13-3-reconciliation.md) · [Redacted test record](phase-13-4-evidence.json) · [Version history and known incidents](phase-13-pilot.md)

## Release decision

Only synthetic shops participated. The release lead owns version compatibility and the hold decision. Merchant operations owns close review and cashier training. The support incident owner tracks disputed receipts. These are role assignments for the exercise. No field responders or merchant contacts have been appointed. No exceptions, production migrations, signed installer distribution or changes to web merchant settings were approved.

Before the exercise, all 12 simulated closes across four groups and the 21 Phase 12 recovery captures matched the saved records. Version changes and operation access were then tested separately. **Passing a test changes no permissions.** The following rows describe independent trials and do not constitute a rollout sequence for real shops.

| Group and owner | Version and allowed scope | Evidence | Fallback |
|---|---|---|---|
| Windows · Release lead | Unsigned 0.9.1-alpha.1 and established 0.9.0, journal v1, connected whole-unit cash | Candidate first, rollback, upgrade, then normal sale. Three balanced closes and no pending work. | Keep the compatible API. Restore only the qualified previous archive on a readable established v1 profile. |
| Initial Android shop · Merchant operations | Mobile 0.10.0 allowance code under Node. One named installation, one pre-reserved cash sale. | SQLite recovery and BDT 100 close passed before adding the next shop. A later unused reservation was surrendered, with a separate BDT 0 close. | Pause new grants on this assignment. Keep connected checkout and original receipt recovery available. |
| Second Android shop · Support incident owner | Same code. A separate temporary approval on one installation, with new enrollment already disabled. | One BDT 100 payment recovered after two withheld responses. Four total balanced drawer sessions across the three simulated shops. | Leave the approval expired. Preserve the original SQLite ledger and resolve its outstanding reference. |
| Connected-only control · Merchant operations | Same code, no offline approval | New reservations refused. A connected BDT 100 checkout balanced during the other shop's pause. Foreign upload and receipt lookup were refused. | Keep connected cash only. Stop if the assigned API is unavailable. |
| LAN pair · Release lead | Windows candidate and paired shop API. Two connected tills share the shop allocation. | [Phase 13.3](phase-13-3-reconciliation.md) covers three WAN and shop outages, six receipts and six closes. No additional LAN shops entered this exercise. | Retain the assigned shop server and reader. Never re-enter a sale against cloud. |
| Web and mixed branch · Merchant operations | Existing web POS 0.0.0 with API 1.0.0. Existing authorizations only. | 672 unit tests, ten browser cases in each switch configuration and the mixed storefront close regression. | Retain the existing browser profile, web checkout and order recovery. Keep native operations separate. |

The project base was `506c0c58` with local changes. The Windows archives are pinned by [SHA-256](phase-13-4-evidence.json). The API and web source files matched the lab mirror. The Android exercise ran the SQLite allowance module from the mobile workspace, SHA-256 `e511554f2ab4fdfb15801d8989f84beca5858fa08e6fbe69c465a9170e2d5091`. No installed Android application or physical terminal was qualified.

## Scope and rollback

1. **Review before adding a group.** Record the version and digest, tenant, location, installation, terminal, user, operation, approval expiry, owner, previous reader and prior closes. Confirm that no stop condition applies. In this lab only one additional synthetic shop received an approval. The connected-only control stayed outside the group.
2. **Change the reader separately.** Start the compatible API reader first. Record the original installation and outstanding references. Stop new work, reconcile, close the app and retain a consistent protected backup. Verify that the target reads the profile, schema and existing receipt format before a new write. For the older build, confirm clean exit and successful resume before the first shift. The forced interruptions in the automated test are fault injection only.
3. **Change one capability.** Only the isolated cloud fixture uses the existing [Android pilot schema and approval](phase-10-3-android-offline.md#enable-only-in-an-isolated-pilot). Grant the exact business, branch, terminal, user and installation for a short interval. The four-minute test assignment does not extend [offline limits](checkout-ownership.md#approved-disconnected-limits). Other native trade, office, stock and register-operation features stayed off. Do not treat an app update as authority for payments, refunds, credit, voids or inventory changes.
4. **Pause narrowly.** For this lab the test owner expires the one matching approval and checks that exactly one row changed. Refresh the till, verify that the offline option disappears and confirm that a new reservation is refused. This cannot recall a basket already stored on a disconnected device. Ask the cashier to stop new work and reconcile every existing basket. Preserve grants, database, application profile and authentication. Leave the original reader, upload, acknowledgement, verification and receipt routes running. If a wider stop is required, pause new enrollment or new grants separately. Never disable all Android access as a shortcut for pausing new grants.
5. **Roll back safely.** Keep the previous reader available. Verify journal and key compatibility before restoring the exact approved version. A missing key, unsupported schema or unexplained pending item requires quarantine. No profile reset, second pairing, fabricated acknowledgement, stock reset or automatic release of expired grants. Reconcile before considering new access. All temporary approvals in this exercise ended inactive.

## Support incident rehearsal

The [integration test](../../ezPosBackend/src/test/internalPilot.integration.test.ts) used the same recovery API as **Settings → Hardware → Receipt and payment recovery**. The operator was simulated. The [cashier guide](phase-13-shift-guide.md) still needs a supervised walkthrough with a person.

| Observed state | Response and evidence |
|---|---|
| Cash saved, server awaiting upload | Keep the original key. Inspect the reference. The manager saw `device_pending`. |
| Server committed, upload response withheld | Expire only this installation's approval. Confirm that the device still has the same pending payment and the server has exactly one invoice. A new grant, premature close and early verification were blocked. |
| Manager sees `device_ack` | Record escalation. Check the same invoice and counter under the correct business. The other shop could neither upload this payment nor see its receipt. Contact the responder separately. |
| Invoice saved, acknowledgement response withheld | Sync the same payment. The saved invoice and sale ID matched. The following retry only sent the acknowledgement. Another sync sent nothing. |
| Both sides confirmed | Count cash, check payment and inventory, then close. Refresh the manager review. The stale review failed. Recording the final result twice with the same request produced one verification entry. The escalation also appeared only once. |

All three simulated shops together recorded three sales, BDT 300 collected, two confirmed allowances, one released unused basket, zero unresolved grants and zero hardware commands. No money or inventory was corrected manually.

## Reproduce and verify

Use [the isolated lab setup](phase-13-pilot.md#repeat-in-the-isolated-lab), disposable loopback `ezpos_test`, the optional pilot tables, mock payments, jobs off and a fresh shell for each run. Use the same local evidence directory as the saved Phase 13.3 captures. Save combined UTF-8 output under the names below. Stop after any nonzero exit. Keep raw logs outside the repository.

1. From the root, run `node scripts/verify-phase12.mjs --check LAB_DIR ANDROID_DIR` and `node scripts/reconcile-phase13.mjs --check LAB_DIR lab-20261216-1305` before the exercise.
2. For `handover134windows.log`, use the candidate-first [Windows drill](phase-13-pilot.md#repeat-in-the-isolated-lab) with no Android operation switches. From `pos` run `npm run test:e2e -- windows-upgrade pos-checkout queue-recovery --workers=1 --reporter=list`.
3. For `handover134groups.log`, from `ezPosBackend` enable `EZPOS_INTERNAL_PILOT=1` and `EZPOS_HANDOVER_TEST=1` for this process only. Leave `EZPOS_RECONCILIATION_RUN` unset. Run `node --import tsx --test --test-force-exit --test-reporter=spec --test-name-pattern="controlled groups" src/test/internalPilot.integration.test.ts`. The test restores its in-process switches on exit.
4. For `handover134off.log`, clear native switches and run `npm run test:e2e -- pos-checkout queue-recovery --workers=1 --reporter=list` from `pos`. For `handover134units.log`, run `npm test -- --maxWorkers=3 --testTimeout=15000` there.
5. From the root run `node --test scripts/verify-phase13-handover.test.mjs` and `node scripts/verify-phase13-handover.mjs LAB_DIR`. Compare the original captures using `node scripts/verify-phase13-handover.mjs --check LAB_DIR`. Review fresh results separately because timings change the digests. Stop the lab services.

The verifier reads only the saved captures and report. Digests detect changes to the local evidence. They cannot authenticate the operator, certify a build or authorize deployment.

## Open release gates

- Stop immediately for a duplicate charge, missing accepted sale, cross-business exposure, unsafe stock reset or unexplained financial difference. Preserve evidence and isolate affected work. Repeat the sequence after resolution.
- Retain both compatible readers. The [two historical Windows installations](legacy-windows-recovery.md#formal-retirement) were retired after both payments were verified. Their original journals still contain sent operations and must remain isolated as evidence. Require an inventory of installed versions and pending formats, reconciliation of every outstanding reference, proof of no remaining use and release-lead review before retiring a reader.
- Keep physical equipment, signed distribution, independent-site recovery, live merchant training and production on hold. Before any real group, assign and test [incident contacts](phase-13-shift-guide.md#who-to-contact), obtain consent and complete field validation. Before further expansion require three consecutive real business closes per group including an outage and demonstrated recovery, reviewed evidence and explicit rollout approval.
