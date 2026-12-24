# Business Assistant phases 5–8

## Phase 5 · Reports, simulations and help

Use `Build a report on sales by location last month` and select the locations in the composer. Report requests accept supported metrics, predefined periods and date ranges. Evidence carries the source, scope, dates, metric version, currency and report basis. The report card shows totals and rows, with comparisons plotted where the evidence supports them.

CSV and Excel exports read the saved chat turn again and check chat ownership, the exports entitlement, location access, report permissions and detail permissions. CSV uses the shared spreadsheet formula guard. Excel writes explicit text cells for report labels and amounts. To access a source module's own exports, open its linked report.

For a consolidated simulation, select Business-wide scope and ask `What happens if sales decrease by 20%?`. The assistant opens Financial Scenarios with the change filled in. The existing Finance service calculates baseline and hypothetical cash using its own assumptions. Product help uses a versioned, permission-gated catalog. Contextual Ask AI links on supported POS pages fill the composer for review before submission.

## Phase 6 · Business reviews

Business reviews offer yesterday, last week, last month and custom periods. Review cards label the periods and retain the source's own metric definition. Clearance and cash forecast are marked as snapshots. Bangla mode localizes discussion and notifications, while report field labels follow the POS labels.

Each user can opt in to in-app delivery, choose a scope, configure the local delivery time, and set a percentage drop alert against the previous comparable sales day. The scheduler checks current membership, subscription, permissions and assigned locations. Delivery is deduplicated per recipient, cadence and business-local date. The notification stores the report period and scope so a later click still opens the same review. The notification itself contains no financial amounts. The report is generated on demand with the same authorization checks, without consuming mock-provider quota.

## Phase 7 · Draft proposals

The Draft proposals dialog supports purchase, transfer, price change and customer or supplier communication proposals. It previews one variant per stock or price proposal and one recipient per message. The authenticated user supplies quantities, prices and editable message text. The server validates referenced records and relevant location and domain permissions. It uses existing transfer route policy and reads current stock, variant prices and supplier minimums where applicable.

The ten-minute preview binds the normalized payload and evidence to its actor, business and request ID. Confirmation rechecks current data, rejects changed or expired previews, serializes duplicate submissions and records a single audit event. A confirmed item is stored in the Assistant drafts list for review. Operational posting, sending, inventory reservation and price application remain in their existing POS workflows. Audit records retain the proposal ID and kind, with message text confined to the proposal record.

## Phase 8 · Release and verification notes

- The runtime provider is `mock` with model `deterministic-v1`. Mock usage counts serialized input and output bytes. Those units are specific to the mock and should not be used to price a live model.
- Assistant access requires `AI_ASSISTANT_MOCK_ENABLED=1`, full subscription access, the `aiAssistant` plan capability, and `ai.assistant.use`. Existing report, domain, location and export checks still apply. The shipped environment example keeps the mock disabled by default. A future hosted provider needs its own data handling, cost and failure review.
- Migrations `0204_ai_briefing_preferences.sql` and `0205_ai_action_proposals.sql` add per-user preferences and assistant-owned proposal records. Existing assistant installs also depend on `0202_ai_usage_requests.sql` and `0203_ai_conversations.sql`. Use the standard backend migration runner for an approved environment.
- Scheduled delivery uses the existing jobs switch and interval. A due notification can arrive on the next sweep. A missed calendar day is not delivered retroactively. Expired unconfirmed previews are removed by the scheduler after a one-day grace period. Confirmed proposals follow the database's normal tenant and user lifecycle. Recent drafts display the latest twenty authorized records.
- Assistant evidence exports are CSV and Excel. Free-form SQL, arbitrary report dimensions, unsupported simulations, and financial estimates without source evidence have no execution path. Product help is limited to the documented catalog.
- Relevant implementation is under `ezPosBackend/src/modules/aiAssistant`, `ezPosBackend/src/jobs/scheduler.ts`, the existing notifications service, and `apps/web-pos/src/features/ai-assistant`. Backend approval and data parity tests use the existing local integration fixtures. Browser verification is in `apps/web-pos/e2e/assistant.spec.ts`.

### Evaluation

The deterministic evaluation exercises 18 supported and unsupported intent fixtures, including English and Bangla, permission-filtered tool selection, prompt injection, and protected spreadsheet cells. The final backend regression run sampled 180 requests to the local mock planner and recorded 0.148 ms median, 0.576 ms p95, a mean of 10,691 mock usage units, and zero provider charges. The measurement covers intent planning and serialization, excluding report queries, transport, the browser and the scheduler.

All 144 tests in the focused backend regression run passed. The run covered assistant policy, financial report parity, tenant and branch isolation, notifications, pricing, inventory, stock transfers, and subscriptions. The broader backend unit run also exited successfully with database integration disabled. Both TypeScript checks, all 500 POS tests, and all three assistant Playwright scenarios passed. The browser scenarios covered desktop and mobile chat, historical access revocation, contextual help, report downloads, reviews, and draft confirmation.

### API changes

| Phase | Route | Authorization beyond assistant access |
| --- | --- | --- |
| 5 | `GET /api/ai/conversations/:id/turns/:turnId/export.csv` or `export.xlsx` | Chat ownership, exports entitlement and current evidence permissions |
| 6 | `GET` and `PUT /api/ai/briefing-preferences` | Current user only. Enabling delivery requires sales reporting and authorized scope. |
| 6 | `POST /api/ai/reviews` | Scope and report permissions checked per result |
| 7 | `GET /api/ai/drafts` | Draft ownership, applicable domain permissions and location access |
| 7 | `POST /api/ai/drafts/preview` | Domain permissions and current source records |
| 7 | `POST /api/ai/drafts/:id/confirm` | Actor and exact preview binding, expiry, permissions and source revalidation |
