# Phase 07 — Shared checkout on the web POS

15 December 2026 · Web and shared core · Development rehearsal

This phase covers the existing browser register. [Stock and money rules](phase-06-stock-and-money.md), [ownership](checkout-ownership.md) and the approved internal pilot limits are unchanged. No database migration, native client or production activation is included.

## Rollout and fallback

Set `window.ezposConfig.checkoutMode` in the served [config.js](../../apps/web-pos/public/config.js) and reload the register. Runtime configuration takes precedence over the build variable `VITE_CHECKOUT_MODE`. Preserve any existing API URL and shop settings.

| Mode | New checkout behavior |
|---|---|
| `compare` (default) | Prepare both requests in memory with the same key. Send the legacy request once. A mismatch emits a warning without cart or approval data. |
| `shared` | Use the shared mapper and workflow for direct checkout. |
| `legacy` | Use the web mapper and direct submission path. Continue reading both supported saved formats. |

All modes use the same preflight checks, API validation and durable storage protections. The [shared preparation functions](../../packages/pos-core/src/checkout/prepare.ts) handle quote freshness, margin approval, tender restrictions, package conversion, attribution and request mapping. The [workflow](../../packages/pos-core/src/checkout/workflow.ts) receives session, quote, operation storage, grant reservation, transport, receipt presentation, drawer and status services. The [web adapter](../../apps/web-pos/src/features/pos/checkout/browser.ts) supplies those services. React Hook Form, dialogs, keyboard actions, provider redirects and device integration stay in the web POS. The API still calculates the final sale.

To roll back new checkout processing, select `legacy` on the current build. Keep the version-aware reader and the original API destination. Finish pending work with the saved references. Preserve the browser profile, IndexedDB, grants, payment references and original receipts. A browser reload cannot recover data if the profile itself has been erased.

## Recovery procedure

* A direct sale or hosted checkout saves its original request, version, kind, server destination and cart in one IndexedDB transaction. The register scope binds cashier, business, location and terminal. An unversioned direct request with matching destination and register can still be read. Unknown versions are held for a compatible reader.
* If the sale result is unknown, reopen the original register and choose **Retry checkout**. This reuses the recorded request. It does not recalculate the price or reopen the cash drawer. A successful reply must identify the sale and invoice. Only a confirmed server receipt opens the final receipt dialog.
* A hosted payment retains its checkout ID independently of the address bar. Check the original status first. If the server has no checkout yet, resumption requires an explicit action and uses the same request. Verified exceptions remain in Payment Review.
* For offline cash, the register checks readiness, eligible goods, expiry and available base units before opening payment. It rechecks grants at commit. One transaction updates the grant buckets and revision, adds the queued sale and clears its draft. The customer receives the existing provisional offline slip.
* Open **Synchronization status** to distinguish pending, awaiting confirmation, accepted, applied with review and rejected operations. A version 1 sale needs its own operation ID, sale ID and invoice number before it closes. Review conflicts against that invoice. An older unassigned sale still needs a manager to match its full reference, amount and original register before manual retry.
* [Tab coordination](../../apps/web-pos/src/features/pos/offline/sender.ts) uses Web Locks when available and an IndexedDB lease otherwise. The lease lasts 60 seconds, renews every 15 seconds and is checked at send and acknowledgement. A closed or suspended tab can delay takeover. Server idempotency still protects a request that reached the API before interruption.

## Verification

The rehearsal used a separate local PostgreSQL instance and built API and POS processes. The [checkout browser tests](../../apps/web-pos/e2e/pos-checkout.spec.ts) compare actual requests and receipt totals across all three modes. They also cover storage failure, interruption before delivery, a lost reply after commit and switching to legacy mode during recovery. The cashier-switch test verifies both identities with the API. The second cashier sees an empty cart without a retry button and the owner can finish the original request.

The [bound register test](../../apps/web-pos/e2e/core-pos-load.spec.ts) denies a three-unit cart against two granted units before payment. It interrupts each grant bucket, header, outbox and draft write, retries, closes the tab, reconnects and races another tab. The expected result is one upload, one BDT 100 cash sale, nine units left from ten, and a final invoice still visible in history after another reload.

| Check | Result |
|---|---|
| Shared package and boundary checks | 13 passed in the workspace and in the isolated copy. |
| Web tests | 667 passed across 131 files, including ten comparisons across sale types. |
| Browser | 43 passed with shared checkout enabled by default for the test build. Individual parity and rollback cases explicitly select their mode. One additional competing-cart test passed across two API processes. |
| Build checks | POS typecheck, production browser build and Git whitespace checks passed. Vite reported large chunks and existing dependency bundling warnings. |

The card test simulates a lost start and a pending provider lookup. Reopening without the URL marker still finds the original payment. The [queue tests](../../apps/web-pos/e2e/queue-recovery.spec.ts) cover register scope changes and the IndexedDB fallback with Web Locks disabled.

## Release decision

Phase 07 acceptance passed in isolation. Keep the normal web configuration in comparison mode. No live payment provider, physical drawer, printer, multi-site network or Docker build was exercised in this phase. No production rollout or change to native pilot availability was made.
