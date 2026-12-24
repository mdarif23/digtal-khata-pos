# Phase 4 Report — Customer Interest & Notifications
# Product Demand Tracker

Branch: `feature/demand-tracker`
Date: 2026-11-28
Status: **IMPLEMENTED AND TESTED** — 5 new integration tests replicate the notify flow through the REAL comms stack (console provider, consent, message log); full backend suite green; FE build + tsc clean. **No schema changes** (migration 0099 already carried `interest_status` + `notification_sent_at`).

---

## 1. What this phase delivers

When a requested product actually arrives, the owner can tell everyone who asked for it — through the **existing comms stack**, not a second system. Customers marked "wants to buy" / "notify when available" get one "your product has arrived" message; opted-out customers are never messaged; anonymous walk-ins with a typed phone number get included; already-notified requests are skipped automatically; and with no provider configured nothing crashes — it degrades to a clearly-reported failure that stays retryable.

Interest is no longer frozen at recording time: the drawer lets staff update a request's interest as the customer comes back or changes their mind, with the demand's confirmed-interest metric recomputing atomically.

## 2. Backend

| Endpoint | Permission | Purpose |
|---|---|---|
| `PATCH /api/product-demands/:id/requests/:requestId` | `demand.manage` | Update a request's interest status (+ optional contact correction); recomputes `confirmed_interest_count` in the same tx; audited `demand.request.interest_changed` |
| `POST /api/product-demands/:id/notify-customers` | `demand.notify.manage` | `{channel: sms\|whatsapp\|email}` → notify all candidates (`interested\|wants_notification`, not yet notified). Guard: demand must be `available` (400 otherwise). Returns per-recipient outcomes |

**Comms reuse (only two touch points, both additive):**
- `templateKeySchema` gains `product_arrived`; `DEFAULT_TEMPLATES` gains the transactional body ("Good news! The product you asked for — {{productName}} — is now in stock…"). Businesses can override it via the existing template management.
- Everything else is inherited from `queueAndSend`: consent (`transactional_opt_out` respected; anonymous sends pass since there is no customer record to check), per-customer daily cap, provider selection, `comm_messages` log, retry sweep.

**Per-request rules (the dedup design):**
- `sent` → `notification_sent_at` marked (never re-selected — notify-once per request).
- `skipped: transactional_opted_out` → also marked (a permanent refusal must not re-appear).
- `skipped: daily_cap_reached` / `failed` (incl. `no_provider_configured`) → unmarked, retryable by a later run.
- `skipped: no_contact_for_channel` → unmarked, reported.
- Recipients: linked customer's phone (SMS/WhatsApp) or email, else the typed contact on the request row (anonymous fallback). Audit `demand.customers.notified` with counts.

## 3. Frontend (`apps/web-pos/src/features/demand-tracker/`)

- Drawer: **Notify customers** button (`demand.notify.manage`, only when status is `available` and there is confirmed interest) → `DemandNotifyDialog` with channel picker and a per-recipient outcome list (sent / skipped — reason in plain English / failed — retryable note).
- Drawer request rows: **Notified** chip with timestamp when `notificationSentAt` is set; staff (`demand.manage`) get an inline interest-status dropdown per request.
- Hooks: `usePatchDemandRequest`, `useNotifyDemandCustomers` (invalidate feature root).

## 4. Testing (API-flow rule satisfied)

**`src/test/demandTrackerPhase4.integration.test.ts` — 5/5 passing** through the real HTTP app, using the REAL comms stack:

1. Interest PATCH: none → `wants_notification` (metric 1) → `no_longer_interested` (metric 0); `purchased` rejected (derived, never stored); foreign request 404.
2. Notify before the product is available → 400.
3. **Happy path with a console SMS provider**: 4 interested candidates → normal customer SENT (recipient = customer phone), anonymous-with-typed-phone SENT, opted-out SKIPPED `transactional_opted_out` + marked, no-contact SKIPPED + unmarked; `comm_messages` rows are `transactional`/`product_arrived`/`sent` with the product name rendered and correct entity ids; second notify call re-selects only the unmarked no-contact row (sent 0).
4. **No-provider degradation**: outcome `failed` / `no_provider_configured`, request left unmarked and retryable.
5. Detail carries per-request notified markers (3 marked of 6).

Phases 1–3 suites still green (15/15, 8/8, 7/7). Full backend suite: **1194 tests, 0 failures**. Frontend: `vite build` ✓, `tsc --noEmit` clean.

## 5. Notes

1. **"Reserved" interest state intentionally omitted** — the master prompt allows it only if the business workflow supports reservations; ezPos `inventory_reservations` are online-channel holds, not counter reservations. Noted as a future option.
2. Anonymous (no customer record) sends are `transactional` with `customerId: null` — the comms consent check passes them through by design (O3-002 fails closed for marketing only). The typed phone on the request row is the contact trail.
3. One test-side fix during the flow run: the no-provider probe initially had no contact details at all (skipped `no_contact` before reaching the provider) — now carries a phone; the messages-log assertion now selects `body`.

## 6. How to try it (your walkthrough)

1. Record requests with "Notify when available" (F9 dialog interest field), or flip a request's interest later from the drawer dropdown.
2. Create the product + PO + receive (phase 3 flow) — demand goes **Available**.
3. Drawer → **Notify customers** → pick SMS → send. The outcome list shows exactly who was messaged, who was skipped (opted out / no number) and why. Requests show a **Notified** chip.
4. Configure a real SMS provider under **Messages** settings (`generic_http` works with Bangladeshi gateways) — until then the console provider logs messages without sending.
5. Send again → already-notified customers are not messaged twice.

## 7. Next phase

**Phase 5 — Analytics**: most-requested products/categories/brands, demand by location and week/month, the demand funnel, demand-to-sales conversion, and ACTUAL profitability for demand-introduced products via `sale_items.cost_at_sale` (reconciles with Finance P&L by construction).
