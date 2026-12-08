# Commercial POS roadmap

**Baseline** `development` at `326bdebc` · **Status** Proposed · **Market** Bangladesh retail

The first release should let a cashier take a verified card, bKash, or Nagad payment from the live checkout and let finance trace the resulting payout. Build and pilot each payment method independently. Follow with retail fulfillment, integrations, and staff scheduling. Treat restaurant service as a separate product decision.

## Existing foundations

- The [sale payment intent service](../ezPosBackend/src/modules/sales/saleIntents.service.ts) verifies payments against an existing sale's outstanding balance. The [provider registry](../ezPosBackend/src/services/payments/saleProviders.ts) has a working SSLCommerz adapter and placeholders for bKash and Nagad. The live [checkout](../pos/src/features/pos/pages/PosPage.tsx) and [payment modal](../pos/src/features/pos/components/pos/PaymentModal.tsx) are the entry points for new-sale payment.
- Reuse the sale quote, inventory, refund, audit and finance logic. Offline checkout already records cash and customer dues. The hardware bridge and customer display are already separate from payment processing.
- Build on the [online-order shipping screen](../pos/src/features/online-orders/components/ShippingSection.tsx), [WooCommerce routes](../ezPosBackend/src/modules/integrations/integrations.routes.ts), and [attendance screen](../pos/src/features/pos/pages/AttendancePage.tsx) for later phases.

## Phase 1 · Electronic checkout and payout reconciliation

| Release | Work | Exit criteria |
|---|---|---|
| **1A · Checkout foundation and hosted card** | Start one provider-backed tender from the live cart using a server-priced checkout snapshot. Store a recoverable pending checkout and an expiring stock reservation. Use SSLCommerz hosted card checkout where the merchant account permits counter use. Show pending, verified, declined, cancelled, and unresolved outcomes in the cashier UI. | A verified payment creates one sale, payment, stock movement set, and receipt. Duplicate callbacks and simultaneous retries have the same result. A lost browser or network connection can be recovered from the register. |
| **1B · Direct bKash and Nagad** | Add separate merchant adapters. Implement provider-supported initiation, status verification, cancellation and refund flows. Confirm available customer handoffs with each provider. Keep the provider name and reference on receipts and reports. | Each method independently passes sandbox tests and a merchant pilot covering success, customer cancellation, timeout after payment, duplicate notification, and refund. An unsupported refund appears as an explicit exception for finance. |
| **1C · Payout reconciliation** | Start this work during 1A using real, redacted statement samples. Import merchant settlement files and bank or merchant-wallet statements. Match captured payments and refunds to provider batches, then match batch net totals to actual deposits. Show gross amounts, fees, adjustments, refunds, net payout, and unmatched items. Add approvals, audit history, and export. Use provider APIs for imports when available and authorized. | Finance can reconcile a card, bKash and Nagad payout end to end, including a refund and a fee. Duplicate imports and replayed approvals create no duplicate postings. Differences remain visible for review with supporting evidence. |
| **1D · Integrated card terminal** | Pilot one local acquirer and approved reader model. Pair by location and register, send the quoted amount to the reader, and retrieve the processor outcome and reference. Add status recovery, cancellation, refund handling and reconciliation for that terminal. | A physical tap or chip test, a dropped connection, and a terminal refund each resolve to an auditable outcome. The terminal appears in production only for approved merchant accounts and devices. |

### Phase 1 implementation decisions

- **Pilot scope.** Start with one electronic tender per sale in BDT. Add mixed cash and verified electronic tenders after single-tender recovery, cancellation, and refunds pass. Keep manual tender available and label its source separately in reports.
- **Finalize once.** Key checkout and provider attempts by business and merchant account. Use server-to-server verification for provider outcomes and check amount, currency, merchant, and reference against the original attempt. Finalize the sale and payment ledgers transactionally. Recover delayed or missing callbacks through status queries and an exception queue. If a verified capture arrives after stock expires, surface it for fulfillment or refund review.
- **Track capture and payout separately.** Use a provider clearing account for captured funds. Post fees and bank or wallet deposits through the existing finance journal on the agreed accounting basis. Preserve original statement imports and require a reason for manual matching, adjustments, or reversals.
- **Provider prerequisites.** Obtain sandbox credentials, approved production use, definitive callback and status-query rules, refund support, payout timing, and example statements. For Nagad, obtain the current merchant integration guide directly from the provider or an approved partner before implementing the live adapter. For physical card processing, obtain the acquirer's terminal specification and test device. Keep card details, wallet PINs, and OTPs on provider-controlled surfaces.
- **Release gates.** Use merchant-scoped flags and separate cashier, administrator, and finance permissions. Test callback replay, merchant isolation, amount mismatch, partial refund, fee and payout variance, browser restart and expired inventory reservation. Pilot one merchant and location per method. A rollback disables new attempts while status verification, refund recovery, and reconciliation continue for open transactions.

### Phase 1A implementation status

The first slice adds hosted card checkout, server-side validation, callback and register recovery, and atomic sale finalization. Apply migration `0104_pos_card_checkouts` before enabling it. Enable the merchant's existing SSLCommerz provider config and add `"posHostedCard": "true"` to its encrypted credentials alongside the store ID and password. Set `posCheckoutEmail` and `posCheckoutPhone` to merchant-approved fallback contact details for walk-ins. The backend URL must be reachable from SSLCommerz, and the register origin must be in `CORS_ORIGINS`. Leave the merchant in sandbox mode through the end-to-end pilot. To pause new sessions, remove the `posHostedCard` setting and keep the provider credentials active for callbacks and recovery.

This slice checks stock before redirect and again before finalizing. A confirmed payment that cannot be finalized stays in review with its transaction reference. Expiring stock holds and a finance workbench for these exceptions remain open Phase 1A work. Payout matching and clearing-account postings remain in Phase 1C.

## Subsequent phases

| Phase | Scope | Exit criteria |
|---|---|---|
| **2 · Offline card and payment hardening** | Add approved offline card acceptance on supported hardware, with acquirer limits, cashier warnings, replay, and failed-upload review. Extend the payout workbench for disputes and chargebacks where feeds support them. | An outage drill verifies operator messaging, upload recovery, reconciliation, and clear handling of declined or expired offline payments. Acquirer approval gates offline card release. |
| **3 · Store pickup and courier automation** | Add pickup location, ready and collected states, collection verification, timeouts, and restocking. Integrate one local courier for shipment booking, labels, tracking, and delivery or return events. Add counter sale with delivery to a customer and cross-channel return handling. | One pickup and one courier shipment complete end to end. Cancellation, failed delivery, and returns update order, payment, and stock consistently. |
| **4 · Commerce and accounting connectors** | Add Shopify product, stock, and order sync alongside WooCommerce. Pilot one accounting connector, Xero or QuickBooks, based on merchant demand. Reuse payout mappings for sales, fees, refunds and deposits. | A connector can replay missed events and report conflicts. Rerunning a financial export leaves one posting per source event. |
| **5 · Workforce scheduling** | Add location rosters, staff availability, shift publishing, time-off requests, and swaps. Compare scheduled hours with attendance and feed approved hours to payroll. | Managers can publish a roster, approve a change, and reconcile scheduled, worked, and paid hours for one pay period. |
| **6 · Restaurant pilot** | If restaurants enter the product scope, add table and ticket management, menu modifiers, kitchen routing and display, and split bills. | A pilot restaurant completes dine-in and takeaway service including modifications, kitchen updates, split payment, voids, and closeout. |

## Commercial references

- [SSLCommerz API documentation](https://developer.sslcommerz.com/doc/v4/) · [SSLCommerz settlement reports](https://sslcommerz.com/faq/)
- [bKash Tokenized Checkout](https://www.bkash.com/en/page/tokenized_checkout) · [bKash sandbox demo](https://merchantdemo.sandbox.bka.sh/)
- [Square Terminal API](https://developer.squareup.com/reference/square/terminal-api) · [Shopify POS features](https://www.shopify.com/pos/features) · [Lightspeed accounting integration](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534073571611-Setting-up-the-Xero-integration-with-Retail-POS-X-Series) · [Square Shifts](https://squareup.com/us/en/staff/shifts/features)
