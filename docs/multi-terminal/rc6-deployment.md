# RC.6 deployment and recovery runbook

**HOLD · Isolated software baseline only · 16 December 2026.** No merchant, field or production activity is authorized. The section on verification can be used now. The later steps are a rehearsal plan for a separately authorized environment. Never install the unsigned Windows package or debug-signed Android builds on a merchant device.

## Verify the baseline

The lab folder is `D:\ezposzcode\rc6-freeze`. The independent workspace record at `docs/multi-terminal/rc6-baseline.json` lists the manifest digest, scope and parent revision. That revision alone omits local RC.6 work. The manifest identifies the exact files. Keep a trusted copy of the record and verifier separate from the lab. Hash verification detects changes relative to that record. It does not prove publisher identity.

From the trusted workspace root run this read-only check. Use the approved directory if the lab copy has been relocated.

```powershell
$baseline = 'D:\ezposzcode\rc6-freeze'
$pin = Get-Content -Raw -LiteralPath 'docs/multi-terminal/rc6-baseline.json' | ConvertFrom-Json
node scripts/verify-rc6-baseline.mjs $baseline $pin.manifestSha256
if ($LASTEXITCODE -ne 0) { throw 'Stop. Preserve both copies for review.' }
```

The freeze contains the build inputs under `source`, selected handover documents under `source/docs/multi-terminal`, the original RC.6 evidence under `evidence`, and repeat checks under `validation`. The pin stays outside the freeze. No dependency trees, merchant profiles, database clusters, lab TLS keys or signing keystores are required to verify it. Preserve the separate original evidence stores. Never run a build or database inside the frozen folder.

For later work, copy verified inputs to a clean workspace and record the baseline digest and intended changes. Use a new candidate ID and manifest. Never update RC.6 in place, relax the verifier or replace the trusted digest to clear an error.

## Decision record

Open one change record per environment and group. A release lead records the decision and UTC time for each gate. Unresolved items keep that stage on hold.

| Gate | Required evidence and owner | Current state |
|---|---|---|
| Software | Release lead verifies baseline digest, checkout, queue recovery, known exceptions and compatible readers | Lab only |
| Signed candidate | Key custodian and verifier complete the [signing procedure](rc6-signing.md) and test both upgrade directions using the authorized identity | Pending |
| Field acceptance | Site lead supplies consent, equipment inventory, [hardware results](rc6-hardware-acceptance.md), independent-site restore and recovery evidence | Deferred |
| Support readiness | Merchant operations supervises the [cashier walkthrough](phase-13-shift-guide.md). Test the primary and backup contacts and private escalation channel | Pending |
| First real group | Product owner and release lead record explicit approval for exact site, operations, signed hashes, stop conditions and rollback window | **Hold** |
| Expansion | Three consecutive real business closes per group including an outage and demonstrated recovery, reviewed evidence and separate approval | **Hold** |

Record change ID ____, window and time zone ____, environment ____, affected tenant, location, installation, user and till aliases ____, release lead ____, operations lead ____, support and backup ____, database owner ____, prior and proposed versions/digests ____, approval references ____, backup and restore check ____, decision and time ____.

## Before changing a writer

1. Confirm the target environment, assigned server, branch clock and business date. Inventory old client and API versions, receipt formats, pending keys, device approvals and offline allocations. Export a redacted support summary. Keep the current web merchant configuration, login and checkout modes unchanged.
2. At the original browser, check pending and failed sales, unsynced drafts, payments and queue age. Resolve them before moving that counter. Never clear IndexedDB, cookies, a SQLite journal or a protected installation to force a clean start. Keep a separate authorized web till available. Do not run two writers on one drawer.
3. Reconcile and close affected shifts. Capture cash, invoices, due balances, payment references, returns, stock by unit, reservations and queue counts. Preserve the protected profile, key access, consistent database backup, versioned configuration and previous approved readers. Test restore to an isolated target. Trace transactions after the snapshot through the protected commit record. Stop if recovery cannot be demonstrated.
4. Check compatibility in both directions. Review each schema change separately with the database owner. Keep older receipt lookup, replay, acknowledgement, grant resolution and sign-in routes available. The SQL under `ezPosBackend/drafts` is pilot material. This runbook authorizes no schema changes. Do not run pilot fixture, seed, reset or fault-injection commands against live services.

## Controlled sequence after authorization

| Order | Action | Proceed only when |
|---|---|---|
| 1 · Readers | Start the compatible API and recovery readers first. Confirm database identity, health, TLS, assigned sync destination and writer fencing. | Prior versions can look up a known receipt. Cross-business lookup is refused. Existing web checkout, shift and recovery checks pass. |
| 2 · Web control | On an isolated test shop verify an ordinary sale, reload after an ambiguous reply, one original invoice and queue recovery. Inspect cart, cash, stock and receipt lookup. | No duplicate or missing charge, no unexplained pending work and no web configuration change. |
| 3 · One register | Verify signed hashes and publisher on the designated host. Stop new input and close the client normally. Install in place on the original profile. For a replacement, fence and reconcile the original first. | Expected identity, register, branch, API, previous receipts, journal and permissions are readable. No enrollment or profile reset was needed for an upgrade. |
| 4 · Scope | Apply only the approved capability to the named assignment for the approved period. Record old and new settings, actor and expiry. | Other users and locations remain excluded. Connected cash works before any separate offline exercise. |
| 5 · Observe | Complete a supervised shift using [the shift guide](phase-13-shift-guide.md). Monitor queue depth, oldest item, failed payments, response time, sync throttles and unknown device actions. | The original payment is resolved exactly once, stock and cash agree, and the operator can locate a saved invoice. |
| 6 · Close | Run the checks below and retain redacted evidence. Review any difference with the shift lead before changing scope. | Release lead records either continued hold or an explicit next decision. No automatic expansion. |

### Switches and boundaries

- Preserve existing settings by default. `EZPOS_NATIVE_ENROLLMENT` controls new pairing. `EZPOS_WINDOWS_PILOT`, `EZPOS_ANDROID_READS` and `EZPOS_ANDROID_CHECKOUT` affect access needed by existing clients. Confirm their actual scope before changing anything. Never use a broad access shutdown to stop only new grants.
- Android offline operation requires its own `EZPOS_ANDROID_OFFLINE` capability and an exact active approval. Follow [the pilot rules](phase-10-3-android-offline.md) and [approved limits](checkout-ownership.md#approved-disconnected-limits). A server switch cannot recall a basket held by a disconnected device. No change to native payments, inventory, trade, office or fulfillment permissions follows from installing a client.
- Pause the affected assignment first. If necessary, pause new enrollment separately. Keep both compatible readers, session refresh and recovery available. A shop server isolated from cloud remains the assigned writer for its tills. Do not re-enter its sales in cloud.

## Stop and recover

**Stop affected writes** for a duplicate or missing sale, incorrect business or register, unknown tender, incompatible key or journal, unsafe stock reset, unexplained variance, missing recovery evidence, failed signature or loss of an incident responder. Preserve timestamps, original operation IDs and before/after counts. Notify the shift lead and incident owner. Keep unaffected web registers operating if their state is verified.

1. **Unknown payment.** Do not collect again. In **Settings → Hardware → Receipt and payment recovery**, look up the original reference on the assigned server. Match the business, counter, invoice, tender, cash and stock. A stale or missing response leaves the item unresolved. Replay only the unchanged original operation when supported. If the invoice is already saved, retry only its outstanding acknowledgement.
2. **Uncertain peripheral result.** Inspect the printer and drawer with the operator. A copy uses the saved receipt. Never replay a drawer command or sale to obtain a printout.
3. **Windows.** Pause input and preserve the full profile and protected key. Use only a verified compatible signed predecessor for the established journal format. Check pending version 1 operations and receipts before any new sale. Quarantine unknown formats or missing keys. Never use either [retired Windows profile](legacy-windows-recovery.md#formal-retirement) as a fallback or enroll it again. Leave the two historical uncounted synthetic shifts untouched.
4. **Android.** Pause new grants, account for unused baskets and preserve existing upload and resolution paths. Use the tested in-place, higher-version-code procedure from [signing](rc6-signing.md). If identity, schema or key compatibility is uncertain, isolate the device. Do not uninstall, wipe, manufacture acknowledgements or release grants on expiry alone.
5. **API, web or site failure.** Keep a single active writer. Return to a previous compatible web build only after verifying queue and cached asset compatibility. Keep the reader API available. Fence the old database before any approved independent restore. Do not overwrite a live database to undo a client upgrade. Follow [recovery and limits](phase-12-recovery-and-limits.md) and compare the last protected commit with restored receipts.
6. **Resume.** Record the cause, recovery decision, outstanding exceptions and who approved reopening. Require a clean receipt lookup, verified queue and balanced counts on the affected register. Confirm the first new authorized sale on the assigned server. Keep disputed work isolated until reviewed.

## Close evidence

For every register and business date match each original operation to its invoice, payments, register entries and inventory movements. Compare expected cash with the independent physical count. Include opening cash, change, collections, payouts, cash refunds and approved adjustments. Match noncash amounts and dues separately. Reconcile stock by base unit including returns, reservations and grants. Record queue depth, unresolved age and all pending or unknown outcomes. Use the [reconciliation example](phase-13-3-reconciliation.md) and [handover](phase-13-handover.md).

Record the calculated and counted cash ____, variance ____, outstanding items and owner ____, inventory exceptions ____, first and last matching receipt aliases ____, restore and reconciliation durations ____, evidence IDs ____, shift lead ____, reviewer ____, decision/time ____. Leave every unresolved close open for investigation.
