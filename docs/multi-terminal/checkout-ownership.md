# Checkout ownership and outage rules

15 December 2026 · Phase 02 · Engineering decisions for web, Windows and Android

**Keep the existing web release. Hold new installations and native selling.** The following rules define the pilot. They do not activate features, amend merchant settings or approve a migration. [Evidence and release gate](checkout-sync-assessment.md)

## ADR 01 — One checkout, one accepting server

At setup an authorized manager assigns the counter to one cloud origin or one paired shop server and branch. Freeze the destination, business, location, cashier, terminal, original operation ID and exact payload before sending. For a managed branch also pin the server identity and generation. A changed endpoint, signer, generation or scope requires verification at the original authority. Never route a timed-out request to another server. Display **Check original receipt** and preserve the request until reconciled. A network change alone grants no authority.

| Record | Authority and durable evidence | Recovery |
|---|---|---|
| Cart and pending slip | Device owns the draft and unconfirmed request. Web uses IndexedDB. Future installed clients use SQLite. | Persist atomically before printing a clearly pending slip. Bind history to all four scope fields. A failed save means no success slip. |
| Cloud checkout | Cloud PostgreSQL owns the invoice, lines, payments, cash attribution and inventory postings. | Query or retry the same key and payload. A changed payload is a conflict. Reprint the original. |
| Shop checkout | Paired shop PostgreSQL owns the accepted transaction and local receipt, stock deduction, shift and drawer. Capture its event with the sale. | Keep the local invoice and immutable origin UUID. Add the confirmed cloud ID and invoice after verified acknowledgement. Never ring it again or post a second drawer entry. |
| Customer | Cloud owns the canonical record. The original store may create a provisional UUID. | Map local ID to cloud ID only after its own receipt. Hold dependent sales. A similar phone number alone cannot authorize a merge. |
| Consolidated reports | Cloud owns the consolidated view. Shop totals remain authoritative for outstanding local receipts. | Show last successful branch contact, unresolved count and value. Reconcile by origin, never add both copies. |
| Access, prices, grants and subscription | Cloud issues policy. The selected API validates it, stock and final money. | Retain the accepted price and policy evidence. No repricing on retry. A discrepancy goes to manager review. |

The browser currently stores a destination URL and counter scope. This does not prove identity after a server is replaced at the same address. Require a verified generation and a successful recovery drill before expanding that case.

## ADR 02 — Operation and approval matrix

Every write needs active membership, location access, entitlement and the action permission. A manager also needs the underlying permission. For an uncertain result, keep the original request and verify before any retry. The table defines the **new pilot**. Existing web capabilities remain subject to the deployed server policy.

| Action | Destination and permission | Offline or unavailable | Retry, visible result and owner |
|---|---|---|---|
| Stock lookup and reports | Selected API with inventory or report access. Remote owner uses cloud. | Dated cache only. Hide unauthorized data. | Refresh reads. Show branch and last update. Manager verifies stale totals. |
| Untracked cash checkout | Cloud or shop with pos.create_sale, assigned terminal and open shift | Within the limits below only | Replay once per original key until verified. Show pending, local or confirmed invoice. Shift manager compares stock and drawer. |
| Customer creation | Selected API with customer create access | Defer new native records. Retain existing web dependencies. | Retry original UUID. Show waiting for customer. Manager verifies identity. |
| Due or split | Cloud only with credit eligibility, named customer and approvals | “Reconnect for credit or split payment.” | Verify original invoice and customer ledger. Credit manager resolves. Preserve connected web due and existing queued work. |
| Card or QR | Cloud with live provider verification | “Reconnect to verify payment.” | Look up original provider reference. Show verification pending. Payments manager resolves before any second charge. |
| Batch, serial or weighted checkout | Cloud with sale permission, current tracking and quantity checks | “Connect for tracked stock.” | Revalidate original allocation before commitment. Inventory manager isolates disputed items. |
| Void, return or exchange | Cloud with sales.void or sales.return and manager approval | “Connect to review the original receipt.” | Original sale and reversal key. Show reversal receipt or pending review. Manager verifies refund, cash and stock together. |
| Receiving or transfer | Cloud with purchasing or transfer permission and assigned locations | Save draft only. No stock change. | Verify document, lines and operation key. Inventory manager approves differences. |
| Online order, reservation or dispatch | Cloud with channel access | Read-only. Suspend promises on uncertain stock. | Match channel and external order ID. Show on hold. Fulfillment manager contacts buyer. |
| Open, close or adjust drawer | Selected API with register access. Manager approves variances. | No new disconnected native drawer actions. Preserve existing web events. | Retry same shift and movement IDs. Show pending close. Manager compares counted cash to ledger. |
| Resolve upload or replace terminal | Original shop for review with reports.sales.view and pos_terminal.manage. Cloud manager controls pairing. | “Keep this device and contact the manager.” | Retry original event or escalate with audited request ID. Never discard the queue or issue a replacement sale. |

### Approved disconnected limits

**Approved by the product owner on 15 December 2026 for the initial internal pilot only.** These rules apply to Windows and Android devices that cannot reach their assigned API. Disconnected native sales remain disabled until the value and stock budgets below can be enforced atomically. Existing web merchant settings are unchanged. [Phase 03](phase-03-workspaces.md) is authorized. Production rollout remains on hold.

* Permit a named owner, manager or cashier with an explicit grant on a bound terminal. Require a verified session, open shift, valid subscription and exclusive stock. Only whole, untracked base units and cash qualify. No overrides, manual discounts or negative stock.
* Stop at the earliest of 4 hours since verification, business midnight, shift end, access expiry, allocation expiry or subscription expiry. Reject clock rollback, unknown time or unavailable durable storage. The existing store verification ceiling is 24 hours. An online shop server during a WAN outage is distinct from a disconnected device.
* Maximum BDT 2,000 per basket, BDT 10,000 unconfirmed per device and BDT 20,000 per branch. Preassign non-overlapping value and unit budgets centrally. A disconnected device cannot read the branch total. Do not enable disconnected selling until these budgets can be enforced atomically. A restart, logout or expired grant cannot release an outstanding allocation. Other currencies require a separate decision.
* Keep verification, history and recovery available to authorized staff after expiry. Require reauthentication for new work. Device replacement requires a manager to freeze the old device, inventory outstanding keys, reconcile original receipts and release proven unused units before new grants. Missing device or unproven grant stays quarantined.

## ADR 03 — Inventory and channel conflicts

Cloud reserves distinct units for web orders and for each shop. The shop subdivides only its own remaining budget across counters. Deduct browser grants, reservations and outstanding holds before offering units. An upload acknowledgement alone never restores stock. Require the matching stock effect and a verified revision. No last-write-wins for money, serialized inventory or counts.

* **Phone only** — Cloud is the destination. If unreachable, use the approved cash allowance or save a draft. Reconnect to the same account and terminal to verify. Moving to another shop changes no pending destination.
* **Two PCs** — Both use the same paired server. If WAN fails, the shop can accept authorized sales within verified grants. If LAN fails, each PC can use only its own disconnected allocation. Never switch one PC to cloud for the same transaction.
* **Online only** — Cloud owns all reservations. Without verified availability, stop selling the affected item and keep existing orders on hold. No local fulfillment or auto-cancellation. With a later physical branch, reserve its stock before enabling that counter.

If a count disagrees, freeze the affected quantity. The inventory manager compares movement IDs, reservations, pending receipts and physical count. The fulfillment manager records buyer contact through the original channel and offers a delay, replacement or approved refund. Record the decision and correction separately. Resume only after both ledgers agree.

## ADR 04 — Precision, compatibility and change control

Use base units with entered unit, conversion and price snapshots. Whole items must convert exactly. Where already supported, keep weight to three decimals. BDT uses two decimals. Preserve server roundMoney and existing discount, tax and refund allocation order. Reconcile to the invoice down to one poisha. Store UTC instants and the branch business date using its configured IANA zone, for example Asia/Dhaka. Do not derive the business day from the replay date.

Compatibility baseline is the recorded web build, IndexedDB v4, bootstrap v2, event v1 and stock-catalog-v1. Keep legacy reads and lookup-only recovery. Unsupported versions must preserve work and request an upgrade. No automatic fallback to the old sender. Windows and Android have no approved production version.

No schema changes are required here. For future client storage, server identity or grant changes, engineering must submit the field list, compatibility window, backfill, rollback and isolated restore results. The owner approves before applying migrations. QA must prove restart, same-address replacement, split tender replay, close reconciliation and rollback with pending receipts. Release one internal branch first, then separate device cohorts after three matching closes including an outage. Stop on lost sales, duplicate payment, scope leakage, unexplained variance or stock resurrection.
