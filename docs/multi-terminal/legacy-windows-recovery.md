# Legacy Windows incident · 16 December 2026

**Both Windows installations were formally retired in the isolated lab.** The original profiles, sealed backups and recovered receipts remain isolated as evidence. Both synthetic shifts remain open because no cashier count was supplied. Production rollout remains on hold and physical equipment tests are deferred.

## Outcome

| Check | First rehearsal A | Second rehearsal B |
|---|---|---|
| Operation fingerprint, first 12 hex digits of SHA-256 | `134cd3fc0ad2` | `14933c76f29d` |
| Local time of saved operation, Asia/Dhaka | 12:41:27 | 12:42:10 |
| Original v1 journal | One sent, no receipt | One sent, no receipt |
| Server | One completed and paid sale | One completed and paid sale |
| BDT tender / change / net / due | 120 / 20 / 100 / 0 | 120 / 20 / 100 / 0 |
| Opening stock / sold / remaining | 10 / 1 / 9 | 10 / 1 / 9 |
| Recovered journal | One confirmed, none pending | One confirmed, none pending |
| Server shift | Open, no count | Open, no count |

**The BDT 200 is already recorded.** The recovery added no sales, payments, drawer movements or stock changes. No refund, hardware command, sync conflict or outbound replication item was present in either fixture. Both test businesses had finance ledger posting disabled. The two open shifts each have a zero opening float and one BDT 100 sale entry. No independent closing count exists.

## Formal retirement

On 16 December 2026 at 14:04:58 Asia/Dhaka, following owner approval, a single transaction in the isolated lab database revoked the two installed Windows sessions, removed both station bindings, expired their access and marked the two dedicated terminals inactive. Each installation matched its recovered receipt, original operation, cashier, branch, terminal and shift. Neither had a bridge, unused pairing code, unused station ticket, outstanding stock allocation or sync conflict.

The transaction recorded a system audit event named `pos_terminal.retired` for each terminal. A separate connection verified both events, both revocations and both inactive terminals. Hash comparisons confirmed that the other 1,398 terminal rows, 4,957 other session rows and the two businesses' sales, line items, payments, stock, shifts and register movements were unchanged. No Windows sign-in was attempted with the missing keys.

All 672 web POS unit tests passed. All ten browser checkout and queue recovery cases passed against a separate disposable database initialized with the project migrations. No application changes were required.

**Retention decision.** Keep the original profiles, sealed backups and both recovered receipt journals as evidence only. The SHA-256 fingerprints below matched before and after retirement. Never launch or re-pair these profiles, retry their sent operations, collect again or restore them to service from a backup. A restored lab database from before retirement must remain isolated until the two revocations are verified or reapplied. Retain the compatible reader for evidence review.

The two uncounted shifts are separate from device retirement. Do not infer a closing count from expected cash or include them as successful pilot closes. See the [shift and support procedure](phase-13-shift-guide.md).

## Why the Windows sessions could not be restored

Both stopped profiles still contained the encrypted device vault and the SQLite database with its write-ahead log. Both lacked Chromium's `Local State` file containing the wrapped Windows profile key. The [first-launch incident](phase-13-pilot.md#first-launch-incident) occurred before the persistence check was added. The other lab profiles had distinct vaults. No matching backup was found in the searched lab directories, upgrade profiles or rehearsal trace file lists. The available backup set predated both installations. A key from another profile cannot establish this installation's identity.

## Evidence chain

1. Verified that the pilot process was stopped. Copied each full profile including the SQLite sidecars into a restricted folder outside the repository. Verified all 93 entries per original against its preserved copy. Used a separate working copy for database inspection.
2. Checked SQLite integrity, foreign keys, journal version, original operation key, destination, cart scope and cached shift. Matched the named installation, terminal, cashier, business, branch and register to the loopback lab database.
3. Validated each request with the backend checkout schema. Recomputed the payload hash and the accepted-receipt digest. Checked invoice, item, price, payment, change, due, drawer, stock and absence of competing records.
4. Enforced PostgreSQL read-only transactions on the recovery pool. Called the [existing sales service](../../ezPosBackend/src/modules/sales/sales.service.ts) in the lab using the original payload and desktop shift. Both responses explicitly reported replay. Each receipt matched a separate branch-scoped receipt read. No API checkout was submitted from a replacement device and no acknowledgement was fabricated.
5. Used SQLite backup to create isolated journals, then passed each matching replay response to [Journal.confirm](../../ezPosDesktop/src/main/journal.ts). A mismatched sale ID was rejected before confirmation. A second confirmation and a lookup under the wrong profile were rejected. Reopened each journal and verified the saved receipt, unchanged operation payload, empty pending queue, no drawer claim, integrity and foreign keys. Compared server records and original hashes again.
6. Rechecked the web POS with 672 unit tests and ten browser checkout and recovery cases. The browser run used a separate disposable database. No web POS or backend runtime change was needed.

## SHA-256 fingerprints

| Case | Original and preserved profile tree | Recovered SQLite file |
|---|---|---|
| A | `892a11b407d43887279b8e248baf8c782a1c46ac9a3cbfb4767718d679fdc14c` | `60ee09559bc5f13d4fa6eae1c79f517b255eaf09b26c228c96e3657e8e78750f` |
| B | `8a0c1bc4963d5687925b0c753e3858f7fcfa9c20f9f04fc489018385c81c797e` | `7ee9e2952bb1e435e97e386d632a4c0e05a5593f742e12e9c7f3e9c884f0625b` |

The private lab folder includes a read-only `verify.cjs` for these files. It hashes sorted relative paths with file digests or directory markers. It checks the recovered files for unmerged WAL or rollback journal content. Keep raw profiles, installation details and receipt bodies outside version control.
