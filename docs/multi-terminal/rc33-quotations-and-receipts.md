# RC.33 · Tracked pack quotations, saved baskets and receipts

23 December 2026 · Based on RC.32 `ee5cf9f9b17420abddbe502dbbea7361a5d56313` · Isolated software lab only

**The tracked pack conversion blocker cleared in the lab. Production rollout remains on hold.** Physical printers, scanners, mobile devices, payment terminals, live payment providers and production signing remain outside this rehearsal. No schema migration or production change was needed.

## Cashier workflows

| Plan item | Windows and Android behavior |
|---|---|
| #54 · Tracked pack conversion | A connected cashier can settle a previously accepted, still valid quotation for a whole batch or serial pack. The sale transaction checks the requested pieces under lock, then checks the stored unit, factor, entered quantity, price and base quantity. An invalid quotation stays unpaid. Recheck stock and permissions, then reissue if the document is stale. |
| #51 · Saved baskets | Standard holds can cross between the web and installed tills. The picker labels shared, installed-only and web-only holds. A web snapshot with unsupported stock or pricing selections stays on web. Older readers cannot take installed packs. An installed reader rechecks a changed conversion before acknowledging retrieval. |
| #36 · Customer history | Customer activity includes branch POS deliveries alongside counter sales. Delivery addresses stay out of these results. The existing customer, branch and permission checks still apply. |
| #55 · Quotations | Open a saved quotation to print or copy on Windows, or print or share on Android. Copies distinguish quotations from receipts and include shop, prices, validity when present, terms, notes, fees and total. The server supplies web terms alongside notes and avoids repeating generated delivery and charge lines. |
| #69 · Receipt search | Under Holds and quotations → Receipt history, combine invoice text with inclusive shop dates and refund status. Paging retains the last submitted search. Completed without returns, partial returns and fully refunded sales have separate filters. |
| #70 · Receipt copies | Open a receipt from history or a converted quotation. Owners and managers see branch receipts. Other permitted cashiers see their own register receipts. The apps re-fetch the document before printing, copying or sharing and refuse a changed document. Copies omit customer account details, internal approval data and payment references. |

**Public links are off by default.** The server requires a trusted HTTPS web POS origin in `EZPOS_RECEIPT_WEB_ORIGIN`, enabled receipt access, an owner or manager with the required permissions, and a completed branch receipt. The cashier must confirm before the app requests a link. Anyone holding that link can read the existing public receipt for up to 24 hours unless revoked. Tests used a synthetic origin, checked access and revocation, and sent no messages. Keep private data out of customer-facing quotation notes.

## Evidence

- The original eight tracked cash failures were reproduced. All 12 cash combinations then settled once across both handoff directions, including four untracked controls, list and overridden prices. Checks covered stale factors, linked sales, remaining quantities and sold serial counts. Four overridden tracked payments were replayed in separate fresh backend processes before acknowledgement. Each returned the original result and left counts unchanged.
- Both platforms passed batch and serial scenarios with cash, verified card, verified Bangla QR, cash plus due, cash plus store credit and cash plus points. These 24 additional fixture cases include the 12 noncash combinations from the comparison plan. The expanded fixtures use independent stock so one success cannot consume the next test's selections. Invalid factors and disabled tracking failed before payment. Verified payments used mocked provider responses.
- In one disposable shop Android held two mugs by serial. The extracted Windows app retrieved them and saved QT-2026-000002. Android accepted it and took BDT 50 cash. Windows then held a twin pack from TIN-SECOND. Android retrieved it and saved QT-2026-000003. Windows accepted it and took BDT 60 cash. Both linked invoices had zero due, one entered pack and two base pieces. Only MUG33-1 and MUG33-2 sold. TIN-FIRST kept two pieces and TIN-SECOND reached zero. Both shifts closed with zero difference.
- The packaged UI rehearsal exercised receipt filters and document actions up to the print, copy and share controls. Separate software rendering produced quotation and receipt PDFs at 58 mm, 80 mm and phone width. Tests checked Bengali text, escaped markup, layout width, no network requests and omission of private fixture fields. No real print job, clipboard transfer or external share was performed.
- The final server change to include web terms was covered by integration tests and the repeated Windows rehearsal. The two-device run preceded that server adjustment. The final fully refunded card and cash filter assertions passed in a focused rerun on both platforms.

| Suite | Passed |
|---|---:|
| Backend integration | 206 |
| Opt-in internal pilot | 4 |
| Shared code, contracts and boundaries | 45 |
| Android | 77 |
| Windows | 14 |
| Web POS | 677 |
| Web checkout and queue recovery in Chromium | 11 |
| Packaged Windows weighted, delivery and quotation rehearsal | 1 |

Backend build, TypeScript checks and package verification passed. The Android emulator upgraded from RC.32 using a separate overlay. The RC.32 parent files, 21 comparison hashes, 40 RC.32 proof hashes, 10 RC.32 source hashes, all 2,728 RC.6 files, and both sealed Windows profiles with their recovered receipt evidence matched. The lab servers, database, app and emulator were stopped.

## Local artifacts

The isolated `D:/ezposzcode/c33lab` folder contains `source-hashes.json`, `proof-hashes.json`, `ledger.log`, `replay33.log`, six software PDFs and the two lab packages in `candidate/`. Keep lab profiles, tokens and data local.

| Package | SHA-256 |
|---|---|
| Unsigned Windows NSIS 0.10.0-rc.33, 73 extracted files and 376 offline assets verified | `916a0aef84d61a7c11673652cf2c3d720c290e8b85a5e1972b3058ad238cf898` |
| Lab-signed Android 0.10.0-rc.33, x86_64 emulator only | `5875e75bd064e5d7b6ba2bf5c3a1577acb6d85bf6048f6070c579323741c46c1` |

RC.34 covers returns, exchanges and voids. Its implementation and any rollout decision remain separate.
