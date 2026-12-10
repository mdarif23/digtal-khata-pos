# ezPos Finance Phase 9 production hardening

## Calculation and verification

- Cash position sums debits less credits across the business's cash GL through its current accounting date. Pending SSLCommerz and Steadfast clearing balances are shown separately. Attributed active accounts contribute available funds after restrictions, with a zero floor per account. Missing material restrictions, attribution or currency evidence can make consolidated liquidity unavailable. An observed reconciliation balance describes the check date. Later ledger changes can invalidate the match.
- Actual cash flow rolls opening cash forward by posted receipts less payments. The report clamps the range to the opening ledger date and the current business date. Opening journals contribute to opening balance. Posted originals and their reversal journals each contribute on their own accounting date. Consolidated transfers, including paired all-cash manual journals, contribute zero gross movement. Provider payouts containing SSLCommerz cash reclassifications use the net cash leg in both directions, including reversals. Check that opening plus net movement equals closing, and compare the same-day closing to recorded cash on the Finance Overview and Cash Position screens.
- A cash refund reduces cash when its payout reaches a cash GL. A provider refund held in clearing affects recorded cash once it reaches cash. Credit notes and related operational balances can affect obligations before cash moves. Cash flow preserves the existing financing classification for the whole loan payment. Principal reduces account 2080 and interest debits account 5090. The P&L reports interest separately. A future-dated repayment enters future booked forecast movements while today's ending cash excludes it.
- The legacy cash-flow endpoint retains its opening-journal movement convention. It shares transfer and SSLCommerz normalization with Actual Cash Flow. The overview now exposes its recorded and available cash totals with the business accounting date. Its P&L retains the selected date range. Legacy cash, bank and wallet buckets use the current accounting date and cover seeded and mapped cash GL accounts. Use Cash Position for the consolidated amount when other cash GL accounts exist.
- The forecast rolls forward recorded opening cash over daily movements. It uses complete-day POS cash receipt history by weekday, dated calendar events, median customer/supplier payment delays when evidence suffices, configured recurrence, and scheduled principal and interest after accounted-for payments. It excludes commitments and unverifiable events from projected totals and reports their counts. Affordability, reserve and shortage checks use the affected days throughout the horizon. A scenario preview affects only the projected series. User parameters are stored separately when a scenario is saved.
- The saved forecast comparison uses fully elapsed business dates and requires actuals over the same opening coverage and currency, with a zero ledger reconciliation difference. MAE is mean absolute error, bias is mean forecast less actual, and WAPE is total absolute error divided by total absolute actual. WAPE is unavailable when the denominator is zero. Mature snapshot backtesting chooses up to six non-overlapping windows from the past 365 days and reports sample counts per model version. Phase 9 identifies new forecasts as `cash-flow-v3` because of the reversal normalization. Saved payloads retain their original versions.

The saved-snapshot regression scored two synthetic, non-overlapping 30-day windows against reconciled ledger movements. An overlapping third window was excluded. This fixture verifies the scoring calculations with known amounts. It provides no measure of live forecast accuracy.

| Measure | Daily samples | MAE (BDT) | Bias (BDT) | WAPE |
| --- | ---: | ---: | ---: | ---: |
| Receipts | 60 | 0.33 | -0.33 | 100% |
| Payments | 60 | 0.05 | -0.05 | 100% |
| Closing cash | 60 | 0.28 | -0.28 | 0.28% |

The planning fixtures verified recovery on the day after a temporary BDT 40.00 cash shortfall, a BDT 90.00 reserve gap, and a BDT 2.00 funding gap on an immediate inventory purchase despite positive end-of-window cash. The dated supplier option stayed within model limits and cost BDT 1.00 more. The financing fixture counted a future-dated BDT 23.00 booked repayment once and kept current ledger interest separate from principal. Previewing and saving a scenario left underlying ledger, inventory and operational records intact.

## Local performance

Measured authenticated loopback HTTP on Windows with PostgreSQL 18.6. The synthetic business held 24,000 paid POS sales, 24,001 journals, 48,003 journal lines and four locations over 180 days. The fixture concentrated on cash history and had no dated open dues or settlement integrations. Three warmups preceded 20 serial measured requests per endpoint. Timings include authentication, SQL and JSON decoding. Opening cash of BDT 40,000.00 plus net movement of BDT 7,190,111.00 tied out to BDT 7,230,111.00 on Actual Cash Flow, Cash Position and Finance Overview.

| Endpoint | Median ms | p95 ms |
| --- | ---: | ---: |
| Cash position | 96.6 | 111.5 |
| Actual cash flow, 180 days | 196.4 | 263.0 |
| Overview, 30 days | 174.1 | 187.8 |
| Calendar | 23.7 | 27.1 |
| Forecast, 90 days | 201.4 | 228.2 |
| Cash risk | 207.1 | 262.8 |
| Intelligence, 90 days | 834.2 | 971.0 |

Sales and refund posting paths persist transactional ledger entries. The finance router runs reports and previews on demand, and the scheduler invokes the alert sweep separately. These timings describe a single local reader and synthetic activity. They provide no throughput target for concurrent POS and finance workloads.

## Coverage and access limits

- Historical actuals start from authorized opening evidence. Payment method defaults and aggregated or shared GL accounts can limit individual balances. Manual observations and statement references are the available evidence for account checks. External statement matching and FX conversion require additional data.
- Forecast backtesting uses the booked ledger as available at comparison time. A later backdated correction can change measured actuals, while saved predictions stay fixed. A clean ledger roll-forward establishes internal consistency. Operational events that never posted can still require reconciliation.
- Consolidated finance overview and ledger permissions grant business-level reads. The calendar applies assigned-location filters for staff and withholds shared payroll and settlement information where scope or permission is insufficient. Payroll detail reads have their own payroll permissions. The cash forecast controller requires business-wide staff scope. Risk, scenarios, planning and intelligence are owner-scoped. Subscription state gates writes. Phase 9 uses the existing subscription and RBAC policies, which have no finance-specific feature flag.
- Loan clients should generate a UUID once per repayment and reuse it on retry. A matching replay returns the existing payment even when it closed the loan. A changed payload with the same UUID returns 409 for identified conflicts. Calls that omit a UUID retain their prior behavior.

## Changed files and compatibility

| Area | Files |
| --- | --- |
| Backend finance | `finance.actualCash.service.ts`, `finance.forecast.calculations.ts`, `finance.overview.controller.ts`, `finance.overview.service.ts`, `finance.tools.service.ts` |
| Backend verification | `src/test/financeLedger.integration.test.ts`, `src/test/crossMode.integration.test.ts`, `src/test/procurementPriceHistory.integration.test.ts` |
| POS data | `finance.api.ts`, `finance.types.ts`, `hooks/useFinance.ts`, `hooks/useFinance.test.tsx` |
| POS views | `PaymentAccountsPanel.tsx`, `CashForecastPage.tsx`, `FinanceOverviewPage.tsx`, `FinanceReportsPage.tsx`, `FinancialCalendarPage.tsx`, `JournalPage.tsx`, `LoansPage.tsx` |
| Documentation | `docs/finance-growth/phase-9-production-hardening.md` |

The overview response adds `cashPosition` with `asOf`, `currency`, `recordedCash` and `availableCash`. Overview and legacy cash-flow requests validate calendar dates. The active POS caches finance data by tenant and signed-in user for the touched reports and account screens. Forecast saves and repayment retries use a Web Crypto UUID helper compatible with HTTP LAN terminals. Repayments reuse the existing optional client UUID field and its unique index. Phase 9 has no database or migration prerequisites beyond the existing Phase 1–8 schema.

The cross-mode regression fixture invokes the standard journal-aware migrator once per disposable database and starts attached child processes on Windows. The previous setup invoked a separate Node process for each migration file. The procurement date-filter fixture computes tomorrow from the business date. Its prior UTC date could equal the current business date after midnight in Dhaka. Both fixtures retain their original assertions.

## Deployment verification

1. Check the repository CI and application builds against the intended release revision. Record the backend regression results, compare POS TypeScript diagnostics with the baseline, and run browser journeys on the isolated environment.
2. Take a database backup and verify its restore on a disposable instance. Check that the Drizzle journal and files through `0159_loan_financing_schedules` match the release. Run `npm run db:migrate` from `ezPosBackend` against the intended database only after deployment authorization. Phase 9 uses the existing schema and migration set.
3. Use a representative staging tenant and reconcile recorded cash and restricted funds against authorized evidence. Compare consolidated cash, cash-flow roll-forward, P&L interest and the financing schedule. Include a transfer, a cash refund and reversal, a provider settlement, and a known missing-data case.
4. Sign in as owner, accountant and cashier, and use a second tenant and branch. Verify expected access for finance reports, forecast snapshots, payroll, and scenario records. Verify trial expiry limits mutations. In a staged trial, replay one repayment and scenario request ID and overlap two risk sweeps.
5. Run reports during POS checkout and refund traffic and measure both workloads. Monitor report p95 and database saturation, cash reconciliation differences, scheduler errors, and duplicate or delayed alert delivery.

## Local verification commands

Tests used Node 26.13 and a fresh loopback PostgreSQL 18 cluster, the mock payment provider, console email and a loopback-only Node socket guard. The main integration database was `ezpos_test`. The cross-mode suite created its two fixtures in the same disposable cluster. Repository CI specifies Node 22 and PostgreSQL 16.

| Command | Result |
| --- | --- |
| Backend `npm run db:migrate` | Existing migrations applied to the fresh database |
| Backend `tsc --noEmit` | Compile passed |
| Backend `tsx --test --test-concurrency=2 --test-timeout=60000 --test-force-exit` with finance calculation tests and the ledger, overview, payroll and tools suites | 58 passed, 0 failed, 0 skipped |
| Backend `tsx --test --test-concurrency=3 --test-timeout=60000 --test-force-exit` with auth, RBAC, subscription core, finance hooks, dues, purchase reconciliation and returns, payments, stock transfers, expenses, payroll, registers, online-order ledger, finance reports, forecast jobs and procurement intelligence | 151 passed, 0 failed, 0 skipped |
| Backend `tsx --test --test-concurrency=4 --test-force-exit "src/**/*.test.ts"` | Interrupted while cross-mode was rebuilding its two databases. No final runner totals |
| Backend `tsx --test --test-concurrency=3 --test-timeout=60000 --test-force-exit "src/**/*.test.ts"` | 1,459 passed, 1 failed, 10 cancelled, 1 skipped |
| Backend `tsx --test --test-concurrency=2 --test-timeout=180000 --test-force-exit` with cross-mode and procurement price history | 9 passed, 7 failed, 0 skipped. Both disposable databases migrated with the revised fixture. LAN startup and the procurement search assertion remained unresolved |
| Backend `tsx --test --test-timeout=180000 --test-force-exit src/test/crossMode.integration.test.ts` | 8 passed, 0 failed, 0 skipped after fixing the Windows test launcher |
| Backend `tsx --test --test-concurrency=2 --test-timeout=180000 --test-force-exit src/test/productImport.integration.test.ts src/test/purchasesReceive.integration.test.ts` | 37 passed, 0 failed, 0 skipped on the timeout rerun |
| Backend `tsx --test --test-force-exit src/test/procurementPriceHistory.integration.test.ts` | 8 passed, 0 failed, 0 skipped after the business-date fixture correction |
| Backend `tsx --test --test-force-exit --test-name-pattern="separates posted cash" src/test/financeLedger.integration.test.ts` | 1 passed, 0 failed, 0 skipped |
| POS `npm test -- --maxWorkers=3` | 458 passed, 40 failed, 0 skipped, one additional unhandled error |
| POS `npm test -- --maxWorkers=1 --testTimeout=20000 src/features/finance` | 24 passed, 0 failed, 0 skipped |
| POS `npm test -- --maxWorkers=2 --testTimeout=20000` with 18 failing non-finance files | 87 passed, 5 failed, 0 skipped |
| POS `npm test -- --maxWorkers=1 --testTimeout=20000` on those five remaining files from unchanged HEAD | 27 passed, 3 failed, 0 skipped. The same inventory-intelligence, expense drawer and purchase document assertions failed on HEAD |
| POS `npm test -- --maxWorkers=2 --testTimeout=20000` | Final full run passed all 498 tests across 101 files, with 0 failed and 0 skipped |
| POS `tsc --noEmit -p tsconfig.app.json` | 122 diagnostics. The final comparison reproduced the baseline list, ignoring line and column offsets |
| POS `npm run build` | Production build passed |
| POS `npm run test:e2e -- --config node_modules/phase9-smoke.mjs pos-checkout.spec.ts inventory-health.spec.ts` | 4 passed, 0 failed, 0 skipped against the local API and POS with localhost cookies |
| POS `npm run test:e2e -- --config node_modules/phase9-smoke.mjs investigations.spec.ts products.spec.ts workflows.spec.ts` | 7 passed, 0 failed, 0 skipped, covering investigations, catalog, customer dues, receiving and returns, refunds, cashier RBAC and tenant isolation |
| POS `npm run test:e2e -- --config node_modules/phase9-smoke.mjs saas-journeys.spec.ts` | 15 passed, 0 failed, 0 skipped after setting the website API origin and the disposable E2E database URL |
| POS `npm run test:e2e -- --config node_modules/phase9-finance-browser.mjs phase9-finance-browser.spec.ts` | 1 passed, 0 failed, 0 skipped. The real Finance screens showed unavailable cash before opening and displayed posted cash in Cash Position and Actual Cash Flow afterward |
| Backend `tsx node_modules/phase9-benchmark.mts` | 140 measured responses, with 21 warmup requests across the seven routes and separate reconciliation assertions |

One additional POS retry discovered files in the extracted HEAD copy because it lived below the POS root. Its totals are excluded. The baseline copy was moved out of the POS root after comparison.

The first three-server browser run used 127.0.0.1 for the POS, while the fixture writes a localhost cookie. Its reporter recorded 3 passed, 11 failed and 12 unrun before teardown was interrupted. The localhost three-server wrapper was also interrupted without final totals. In the standalone SaaS runs, the first missed the website API environment variable and recorded 1 failure and 14 unrun. After setting that variable, the next missed the disposable database URL and recorded 3 passed, 1 failed and 11 unrun. The corrected standalone runs covered all 26 repository browser tests, and all 26 passed. The extra Finance browser check also passed.

## Release verdict

Ready for staging verification. Hold production sign-off until the intended release environment passes its checks and a staging tenant reconciles to authorized opening and settlement evidence. All 498 POS tests, all 26 repository browser tests, the Finance browser check and the final LAN topology run passed locally. The failing and cancelled cases from the full backend run passed in their affected suites on rerun. The full backend command retained its reported skip, and the final POS type check reproduced the 122 baseline diagnostics. Forecast metrics above come from synthetic snapshots. Live accuracy requires completed saved forecasts and reconciled actuals from the operating business.

## Rollback

Roll back the backend and POS release together to the prior application revision. Keep the existing Drizzle migration journal, ledger and forecast snapshots. Use the prior application against the already migrated schema after confirming compatibility in staging. If an earlier migration needs rollback, use the verified backup and an approved recovery window. Account for transactions written after the restore point before resuming writes. Validate cash position, one ledger roll-forward and POS checkout after recovery.

## Separate approvals

Bank statement import and reconciliation, approved bank integrations, payment gateway and courier settlement integrations, advanced statistical forecasting, procurement budget optimization, AI Business Assistant integration, and automated financial planning suggestions.
