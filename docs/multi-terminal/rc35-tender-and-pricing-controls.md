# RC.35 · Tender and pricing controls

23 December 2026 · Based on RC.34 `661800758ab2a088f85f1ae60b03f07b8934391c` on `development`

**Isolated software qualification passed. Production rollout remains on hold.** Physical hardware, production signing, live providers and field acceptance are deferred. No live merchant data was used.

## Connected checkout on Windows and Android

| Plan items | Behavior and limits |
|---|---|
| #62 and #63 · Tender allocation and gift cards | Redeem a gift card alone or combine distinct gift card, store credit, loyalty, due and cash amounts. The amounts must equal the reviewed invoice in poisha. Customer tenders require an eligible customer and current permissions. Zero cash is supported. Gift card issuance and administration stay on web. |
| #66 · Collections | Collect exact cash across 2–25 invoices for one customer at the current branch. The last allocation can be partial. The register rechecks the selected balances under lock. The whole payment commits together, and recovery matches each invoice and payment. Single-invoice cash collection remains available. |
| #41 and #42 · Clearance, markdowns and VAT | Review a single batch offer, mark price overrides as clearance and enter optional manual VAT. Product tax rules take precedence. The quote and checkout use the existing web sale engine. Unsupported combinations, stacking and stale rates require a new review. Windows limits a preselected markdown to a single basket line and separates ordinary and clearance overrides. |
| #43 and #44 · Pricing and credit exceptions | A connected manager can authorize an exception on a reviewed sale with an ID, PIN and reason. Blank ID selects the current user. A single confirmation can authorize multiple applicable policies. Each policy requires its own permission and consumed approval. Credit exceptions require the business policy and credit management permission. |

**Keep verified card and Bangla QR checkout separate.** These methods still require the provider flow. The mixed payment form does not accept a typed reference as proof. The new pricing review applies to due and allocated tenders, including reviewed cash. Unsupported gift or mixed payment reversals require manager review. Gift codes are excluded from sale payment references and persisted trade receipts.

The server checks the five-minute review against the register, basket, tax, prices, promotions and policy. It compares the authoritative sale snapshot again inside the transaction and rechecks expiry before commit. Android cannot use an ordinary cash quote to bypass a minimum-price review. A shared gift-card check now rejects a one-poisha overdraft.

## Integration and recovery

- In a disposable lab only, apply `ezPosBackend/drafts/native-tenders-pilot.sql` after the native trade and native customer payment scripts. It expands the optional operation constraint. There is no automatic production migration. Without this upgrade the new tender capability stays hidden. Existing native cash, split, pricing, advanced, due, tracking, collection and customer-payment switches still govern their respective actions.
- Recover all pending payments and multi-invoice collections on RC.35 before downgrading. Preserve the register profile and original request key. Older readers lack allocation checks. The API rejects unmarked recovery of a completed new tender operation. Do not ring another sale or repeat a collection while the outcome is unresolved.
- Keep earlier refund precautions in force. Resolve store-credit refunds on a compatible reader. Review mixed funding and unallocated balances before issuing any refund.

## Reconciliation evidence

- Two attempts with distinct keys raced to spend the same BDT 20 gift card. One succeeded, one conflicted and stock moved once. Inactive, expired and underfunded cards, duplicate methods, stale loyalty rates and false card or QR references were rejected. Duplicate mixed requests and recovery returned the original allocations.
- Packaged Windows recovered a lost BDT 105 sale response with BDT 5 VAT. Gift card BDT 40.25, store credit BDT 30.75 and due BDT 34 matched the invoice with zero drawer cash. The test also settled a separate BDT 100 gift sale. Multi-invoice collections reconciled with the web ledger, including a partial final balance.
- Both installed API sessions exercised one BDT 15.75 clearance invoice with BDT 2 cash and BDT 13.75 due. The database recorded one consumed approval each for minimum price, discount and credit. Invalid manager, expired review, changed VAT and changed credit limit were rejected.
- The approved markdown charged two units at BDT 9 with BDT 1.80 product tax. Manual VAT did not stack. A stale tax rate blocked posting. After the offer was cancelled, a one-unit return refunded BDT 9.90 once to cash and restored the original batch.
- On an isolated x86_64 emulator, RC.34 opened a shift and RC.35 retained it after upgrade. Invoice `INV-2026-000001` totaled BDT 10.50 including BDT 0.50 VAT. A BDT 6.25 gift debit left BDT 93.75. Cash and drawer count both equaled BDT 4.25. Due and closing difference were zero. Stock and the selected inventory layer both fell from 30 to 29.

## Regression results

| Area | Result |
|---|---|
| Backend | All 205 test files exercised across runs. Four groups covering 204 files initially passed 1,742 tests, with one failure and three skipped tests plus an opt-in suite. All 25 installed-session tests passed, including the added checks on both platforms. |
| Follow-up backend checks | The WooCommerce store-access fixture returned HTTP 403 instead of 201 once during API key creation. It passed alone, with its complete suite, and on the original database with the same pilot settings. The cause was not reproduced. No access check was relaxed. All 26 assistant and reporting checks and 10 local object-storage checks passed with opt-ins enabled. These counts overlap the main run. |
| Shared and installed | 45 shared tests, 14 desktop tests and 87 Android tests passed. Backend build and TypeScript checks for desktop, mobile and POS passed using the isolated dependencies. |
| Web POS | 695 tests in 134 files and all 35 Chromium scenarios passed, including keyboard navigation, competing cashiers across API processes and lost-response recovery. |
| Packaged Windows | All 12 scenarios passed. The unsigned NSIS payload matched all 73 files from the tested build. Its configuration, application version and 376 offline assets verified. |
| Android | The clean lab build used the copied native host, cached JDK 17, Android SDK and a lab Gradle initialization script selecting the compatible Foojay resolver 1.0.0. The app client retained environment-based configuration. The bundle contained the emulator HTTPS origin and the APK v2 debug signature verified. |

## Lab candidates and preservation

| File | SHA-256 |
|---|---|
| `ezPos Pilot Setup 0.10.0-rc.35.exe` | `fc251d0dc6228b35a389fee0991d0836432e777309302c50ef47c66845aa7023` |
| `ezPos-0.10.0-rc.35-lab-x86_64.apk` | `279aaa7a5d846f50370cfb648eeea11a807036a6757a07cffcd1dc5ed0b950fc` |

The ignored `EZPOS_QA_EVIDENCE/35` folder contains the candidates, test logs, source fingerprints and proof manifest. Both packages are for the isolated lab. The emulator API and five disposable PostgreSQL servers are stopped. All 2,728 RC.6 hashes, both sealed retired profiles and their recovered receipts, metadata and sidecars, 44 RC.33 proof files, 38 RC.34 proof files and six parent emulator images verified.

The next planned development milestone is RC.36, cashier tools and accessibility.
