# Commercial POS roadmap

**Baseline** `development` at `326bdebc` · **Status** Proposed · **Market** Bangladesh retail

The first release should let a cashier take a verified card or Bangla QR payment from the live checkout and let finance trace the resulting settlement. Build and pilot each payment method independently. Defer direct bKash and Nagad adapters unless a documented online checkout or payment-link need remains after the Bangla QR pilot. Follow with retail fulfillment, integrations, and staff scheduling. Treat restaurant service as a separate product decision.

## Existing foundations

- The [sale payment intent service](../ezPosBackend/src/modules/sales/saleIntents.service.ts) verifies payments against an existing sale's outstanding balance. The [SSLCommerz adapter](../ezPosBackend/src/services/payments/sslcommerzProvider.ts) supports the hosted card and Bangla QR paths. The live [checkout](../pos/src/features/pos/pages/PosPage.tsx) and [payment modal](../pos/src/features/pos/components/pos/PaymentModal.tsx) are the entry points for new-sale payment.
- Reuse the sale quote, inventory, refund, audit and finance logic. Offline checkout already records cash and customer dues. The hardware bridge and customer display are already separate from payment processing.
- Build on the [online-order shipping screen](../pos/src/features/online-orders/components/ShippingSection.tsx), [WooCommerce routes](../ezPosBackend/src/modules/integrations/integrations.routes.ts), and [attendance screen](../pos/src/features/pos/pages/AttendancePage.tsx) for later phases.

## Phase 1 · Electronic checkout and payout reconciliation

| Release | Work | Exit criteria |
|---|---|---|
| **1A · Checkout foundation and hosted card** | Start one provider-backed tender from the live cart using a server-priced checkout snapshot. Store a recoverable pending checkout and an expiring stock reservation. Use SSLCommerz hosted card checkout where the merchant account permits counter use. Show pending, verified, declined, cancelled, and unresolved outcomes in the cashier UI. | A verified payment creates one sale, payment, stock movement set, and receipt. Duplicate callbacks and simultaneous retries have the same result. A lost browser or network connection can be recovered from the register. |
| **1B · Verified Bangla QR** | Generate an amount-bound Bangla QR per cart through the SSLCommerz Invoice API. Display the native QR in the register, verify payment server-to-server, and reuse the stock hold and finance review. Keep manual Bangla QR recording available. | An enabled merchant tests a scan from supported bank and wallet apps, then verifies pending and expired invoices, missed and repeated notifications, and late captures. Finance can find the invoice and payment references. Verify wallet coverage during the pilot before advertising it. |
| **1C · Payout reconciliation** | Import redacted card and Bangla QR settlement data and account statements. Match captured payments and refunds to deposits or payout batches, according to the provider's reports. Show gross amounts, fees, adjustments, refunds, net payout, and unmatched items. Add approvals, audit history, and export. | Finance reconciles a card payment and a Bangla QR payment to their deposits, including a refund and a fee. Duplicate imports and replayed approvals create no duplicate postings. Differences remain visible for review. |
| **1D · Integrated card terminal** | Pilot one local acquirer and approved reader model. Pair by location and register, send the quoted amount to the reader, and retrieve the processor outcome and reference. Add status recovery, cancellation, refund handling and reconciliation for that terminal. | A physical tap or chip test, a dropped connection, and a terminal refund each resolve to an auditable outcome. The terminal appears in production only for approved merchant accounts and devices. |

### Phase 1 implementation decisions

- **Pilot scope.** Start with one electronic tender per sale in BDT. Add mixed cash and verified electronic tenders after single-tender recovery, cancellation, and refunds pass. Keep manual tender available and label its source separately in reports.
- **Finalize once.** Key checkout and provider attempts by business and merchant account. Use server-to-server verification for provider outcomes and check amount, currency, merchant, and reference against the original attempt. Finalize the sale and payment ledgers transactionally. Recover delayed or missing callbacks through status queries and an exception queue. If a verified capture arrives after stock expires, surface it for fulfillment or refund review.
- **Track capture and payout separately.** Use a provider clearing account for captured funds. Post fees and bank or wallet deposits through the existing finance journal on the agreed accounting basis. Preserve original statement imports and require a reason for manual matching, adjustments, or reversals.
- **Provider prerequisites.** Obtain merchant approval for Bangla QR invoice generation, confirm the environment and status responses, and collect redacted settlement samples. For physical card processing, obtain the acquirer's terminal specification and test device. Keep card details, wallet PINs, and OTPs on provider-controlled surfaces.
- **Release gates.** Use merchant-scoped flags and separate cashier, administrator, and finance permissions. Test callback replay, merchant isolation, amount mismatch, partial refund, fee and payout variance, browser restart and expired inventory reservation. Pilot one merchant and location per method. A rollback disables new attempts while status verification, refund recovery, and reconciliation continue for open transactions.

### Phase 1A implementation status

The hosted card flow includes server-side validation, callback and register recovery, atomic sale finalization, and a 15-minute stock hold. Apply migrations `0104_pos_card_checkouts` and `0105_pos_card_stock_holds_and_review` before deploying this flow. Enable the merchant's existing SSLCommerz provider config and add `"posHostedCard": "true"` to its encrypted credentials alongside the store ID and password. Set `posCheckoutEmail` and `posCheckoutPhone` to merchant-approved fallback contact details for walk-ins. The backend URL must be reachable from SSLCommerz, and the register origin must be in `CORS_ORIGINS`. Leave the merchant in sandbox mode through the end-to-end pilot. To pause new sessions, remove the `posHostedCard` setting and keep the provider credentials active for callbacks and recovery.

Holds reserve base quantities at the checkout location, including BOM components. They release on successful sale finalization, verified failure or cancellation, and expiry. Batch and serial allocation still happens when the sale finalizes. A verified capture processed after expiry, or a capture the system cannot turn into a sale, goes to **Finance & Growth → Payment Review**. Staff with `finance.reconcile.manage` can retry from the existing capture or record a full refund already completed in the SSLCommerz merchant portal. Both resolutions are audited. Payout matching and clearing-account postings remain in Phase 1C.

### Phase 1B implementation status

Apply migration `0106_pos_verified_bangla_qr`. For a merchant enabled by SSLCommerz, add its Invoice API reference as `posBanglaQrInvoiceRefer` and set `"posBanglaQrEnabled": "true"` in the encrypted SSLCommerz credentials. Set `posCheckoutEmail` and `posCheckoutPhone` for walk-ins. The verified option supports BDT 10 to 500,000, as documented for the Invoice API. To pause new QR starts while keeping invoice recovery active, turn off `posBanglaQrEnabled` and keep the provider credentials and reference configured.

The register renders the native, amount-bound QR returned by the Invoice API. It polls the invoice while the stock hold is active and can check again after expiry. SSLCommerz notifications and invoice lookup lead to order validation before the sale is finalized. Late or blocked captures use the same finance queue. Merchant activation and the end-to-end payment pilot remain pending. [SSLCommerz Invoice API](https://developer.sslcommerz.com/doc/v4/invoice.html)

### Phase 1C implementation status

Apply migration `0107_sslcommerz_payout_imports`. Open **Finance & Growth → SSLCommerz Payouts** with the `finance.reconcile.manage` permission. Download the two CSV templates from the screen. The first slice accepts normalized BDT CSVs with up to 500 records and 60 KB per file. A merchant export can be copied into these templates. SSLCommerz makes the source settlement reports available in its merchant panel. [SSLCommerz merchant FAQ](https://sslcommerz.com/faq/)

- **Settlement details** · `payout_reference,type,reference,gross_bdt,fee_bdt,currency`. Include all lines for a payout in one file. Use the merchant transaction or bank transaction ID for `payment`, the provider refund reference for `refund`, and a distinct report reference for a standalone `fee`. Enter positive payment and refund amounts. A standalone fee has zero gross and a positive fee. Record each fee once.
- **Merchant deposits** · `payout_reference,deposit_reference,amount_bdt,deposit_date,currency`. Enter the associated payout reference and one positive bank credit per payout. Use `YYYY-MM-DD` dates. Import either file first. Keep references as text to preserve leading zeros.
- **Review** · ezPos matches verified SSLCommerz card and Bangla QR captures and recorded provider refunds by reference and compares gross BDT in poisha. Expected deposit is gross payments less refunds and reported fees. A payout is marked matched when its entries match and its bank deposit equals the expected total. Zero-net settlements are shown separately. Use **Rematch entries** after missing local records become available.
- **Import history** · Source CSVs and audit entries are saved. Re-importing identical data is safe. A conflicting re-import for the same payout is rejected so it cannot silently replace existing evidence. Use the templates to omit cardholder data and any fields the matcher does not require.

The workflow assumes a single bank deposit per payout reference. Native portal export mapping, split deposits, and adjustments remain follow-up work. Imports record evidence for finance review.

Finance staff with `finance.reconcile.manage` can approve a matched payout with a positive bank deposit. Approval freezes matching and can be reopened before posting. Posting also requires `finance.journal.post`, an active Finance ledger, and an active BDT bank account. The journal uses the imported deposit date and respects closed accounting periods.

Migration `0108_sslcommerz_payout_approval_and_ledger` adds the SSLCommerz clearing account (`1048-SSL`) and the payout’s journal link. Verified SSLCommerz captures debit clearing and original-payment refunds credit it. A payout debits the selected bank for the deposit and processing fees (`5080`) for reported fees, then credits clearing for both amounts. If an older capture or refund was booked directly to cash or bank, the payout reclassifies the confirmed original journal line in the same entry. Items without verifiable original journal lines require finance review before posting. The same applies to external refunds recorded without a sale journal.

Approval, reopening, and posting record the acting user in the audit log. A posted payout keeps its journal link after reversal, and retries return that original journal without creating another. Posting updates the ledger and records a deposit already received.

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
- [Bangladesh Bank’s Bangla QR overview](https://www.bb.org.bd/pub/research/sp_research_work/srw-2605.pdf#page=5) · [bKash merchant QR announcement](https://www.bkash.com/page/merchant-qr-announcement)
- [Square Terminal API](https://developer.squareup.com/reference/square/terminal-api) · [Shopify POS features](https://www.shopify.com/pos/features) · [Lightspeed accounting integration](https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534073571611-Setting-up-the-Xero-integration-with-Retail-POS-X-Series) · [Square Shifts](https://squareup.com/us/en/staff/shifts/features)
