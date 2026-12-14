# Stage L validation and readiness

**12 December 2026 · Local acceptance only.** No deployment, production migrations, supplier submissions or customer messages. This assessment updates earlier stage snapshots in the [architecture, migration and API audit](batch-expiry-audit.md). See also the [operator guide](batch-operator-guide.md).

## Requirements review

| Original phases | Result | Evidence and boundaries |
| --- | --- | --- |
| 1–3 lifecycle, policy and receiving | Implemented for linked stock | Separate receipt layers, manufacturer identity, local dates and validation. Historical provenance and GTIN-to-product matching require independent checks. |
| 4–5 allocation and POS | Verified locally | FEFO, exact selection, serial custody, competing sales, replay conflicts and returns. New tracked checkouts require connectivity. |
| 6–7 forecasting and scoring | Implemented with evidence limits | Shared branch demand, stockout filtering, confidence and risk. Sparse history can suppress forecasts. The audit gives formulas and thresholds. |
| 8 markdowns | Implemented with scenario estimates | Explicit batch selection, floors, manager approval, no stacking, prorated refunds and estimated avoided loss. No learned price elasticity or causal attribution. |
| 9 balancing | Partial | Planning and transfer simulation reuse the existing flows. No independent automated redistribution. |
| 10–12 holds, recall and disposal | Verified for linked lots | Quantity and serial cases, branch and transfer restrictions, linked invoices, manual follow-up, disposal and accounting. Drafts do not send, identify unknown buyers or prove delivery. |
| 13–15 suppliers, purchasing and alerts | Partial | Shelf-life evidence, eligibility-aware planning, review suggestions, recorded deadlines and scheduled alerts. Contracts and outbound delivery remain outside the tests. |
| 16–20 report, calendar, history and accessibility | Partial | Desktop and 390 px mobile evidence, filters, export, keyboard scan and scenario controls. No formal accessibility certification or complete assistive technology matrix. |
| 21–23 architecture, isolation and performance | Verified for tested paths | Additive migrations through 0212, branch scoping, permissions and local performance. Proposed pricing tiers were not imposed. Production workload remains unverified. |
| 24–26 testing, roadmap and handoff | Local evidence delivered | Selected regression suites, browser checks, reconciliation, runbook and captures. Physical device and live rollout checks remain open. |

## Regression and security

- Backend compilation, POS type checking, the Vite build and Git whitespace checks passed. Vite flagged minified chunks above 500 kB. Measure download and startup costs on target terminals before rollout.
- 225 backend tests passed in 18 suites with no skips. Coverage included inventory, demand, pricing, replay, transfers, location restrictions, notifications, commerce, purchasing, landed cost, counts, backup and synchronization. POS passed 85 tests in 11 files. These are targeted suites.
- The separate stress run passed 21 tests overlapping the backend run. With `STRESS_BATCH=1`, 20 rounds each submitted 12 simultaneous one-unit sales for a fresh six-unit layer. Each round produced six sales and six HTTP 409 responses. All 120 consumed units reconciled to the layers and stock returned to the starting balance after every round. The two local runs measured median 273–348 ms, p95 458–573 ms and maximum 697–833 ms across both successful and rejected requests. This is short burst contention on loopback. Stage K measured 1,707 ms p95 for a 100,000-layer report.
- Edge passed the serial sale, return and disposal workflow and the dated receipt through sale, report, quarantine, claim, offer and recall workflow. The latter exercised keyboard GS1 input, expired-layer exclusion, malformed and repeated exact scans, a single charged unit, print-time Code 128 SVG and cleanup, the claim defaults, editable recall notice and keyboard scenario slider. The browser intercepted print without opening a printer. Server tests cover mismatched label codes and rejected offline replay.
- Route review confirmed tenant and location filters. Tests include cashier denials for recovery and recall closure and a wrong-branch review lookup. Claim review requires purchase view and return access. Recall review requires unrestricted assigned scope, approval, customer and sales access. The UI exposes the business-wide action to wildcard users. Cost, profit and sales permissions control offer financial results. The simulator only uses figures supplied by the authorized offer response. No scan code proves physical possession. This review covers application controls and is not an external security assessment.

## Reconciliation

[Read-only PostgreSQL query](batch-reconciliation.sql) takes one business ID as parameter $1. The final isolated snapshot included all 98 synthetic businesses with a recorded disposal or allocated supplier return, including repeated fixtures. There were zero exceptions in each check.

| Check | Observations |
| --- | --- |
| Physical stock and holds | 528 layers, tracked variant and location totals matched physical quantities. Open holds stayed within remaining units. |
| Journal equality | 390 entries with at least two lines and equal total debits and credits. |
| Disposal | 32 ledger-active events each matched one carrying-cost posting to accounts 5070 and 1050. Four additional events belonged to businesses without ledger activation and had no posting. |
| Supplier credits | 84 allocated returns matched the return totals and supplier ledger credits. |

These checks do not establish the opening inventory valuation, completeness of legacy allocations, or accuracy of unrelated accounts. Investigate differences on a restored business copy before rollout. Do not repair them by overwriting on-hand balances.

## Decisions and evidence

The claim suggestion prioritizes a recall, then expired stock, then the held portion, then expiry within 30 days. It suppresses suggestions with an outstanding claim. Only authorized users with supplier-linked receipts can submit. A manager still verifies terms and quantity.

For retained net sales R, profit P, reduction D and assumed expiry fraction f, estimated write-off avoided is (R − P) × f. Incremental benefit is R − (R + D) × (1 − f). Break-even is D / (R + D) when the denominator is positive. The initial share is zero. This assumes the remaining units sell at regular price with no salvage for expired units. No estimate changes accounting.

| View | Before | After |
| --- | --- | --- |
| Desktop | [Original](batch-evidence/before-desktop.png) | [Current](batch-evidence/after-desktop.png) |
| Mobile | [Original](batch-evidence/before-mobile.png) | [Current](batch-evidence/after-mobile.png) |

[Forecast](batch-evidence/expiry-risk-example.png) · [Mobile hold](batch-evidence/batch-quality-mobile.png) · [Recall draft](batch-evidence/recall-draft.png) · [Avoided loss](batch-evidence/batch-recovery.png)

## Release decision

Keep deployment on hold. Before a future approved rollout, rehearse migrations 0208 through 0212 on a restored copy, verify branch timezones, assigned roles, ledger activation, receipt provenance and reconciliation. Test actual label stock, print scaling, quiet zones, scanner suffix and repeated and damaged labels before enforcing exact checkout. Test network loss on a real terminal. Rehearse a compatible rollback that preserves active blocks and review records. Use the audit rollout sequence for a controlled pilot and monitor lock waits, conflicts and ledger exceptions. No Stage L migration is required.
