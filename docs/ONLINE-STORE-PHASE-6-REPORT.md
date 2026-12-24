# Phase 6 · Local fulfillment, customer updates and courier reconciliation

13 December 2026 · Local implementation and controlled verification

[Implementation plan](ONLINE-STORE-IMPLEMENTATION-PLAN.md) · [Phase 0 audit](ONLINE-STORE-PHASE-0-REPORT.md) · [Selected runner output](ONLINE-STORE-PHASE-6-TESTS.txt)

## Decision

The tested workflows can proceed to a staging pilot. Live provider acceptance and automated partial delivery remain open. Phase 7 has not started.

## Phase 0 findings and changes

| Finding | Change | Boundary |
| --- | --- | --- |
| P0-13, delivery coverage | Checkout and the backend rank matching zones. The transaction rechecks the address, price, stock, charge and selected branch. | Address suggestions come from the merchant’s configured coverage. There is no national street registry or geocoding. |
| AUD-08, pickup | Store settings expose selectable branches, opening time, cutoff, simultaneous reservation capacity, preparation time and expiry. The shopper selects the branch. | Daily windows use Asia/Dhaka. No holiday calendar, appointments or split-branch fulfillment. |
| Delivery and finance | Reused reservations, explicit location changes, manual shipment, Steadfast booking, payouts, original-tender refund, exchanges and order history. Added manual statement review, rider evidence, inspection, retry and service updates. | Manual statement review is evidence and reconciliation only. The existing payment and finance workflows own postings. |
| P0-14, offline counter delivery | The online fulfillment regression includes counter delivery and reserved-stock protection. | A disconnected device rehearsal remains outside this hosted checkout run. |

## Merchant operating guide

### 1. Local delivery

In Online Store → Settings → Delivery, configure comma-separated coverage, a dispatch location, base fee, free threshold, remote fee and estimated calendar days. Use Dhaka for the district, Outside Dhaka for other districts, or * for general fallback. A specific rule such as Dhaka/Savar beats a broad Dhaka zone.

Order of precedence is district/area, area, upazila or thana, district, Outside Dhaka, then wildcard. The lower zone ID wins a tie. The browser suggests the winning zone. The backend rejects a cheaper mismatched selection. The base fee becomes free at the threshold and the remote fee stays payable. This is a policy choice. Dates are estimates in Bangladesh time. District and detailed address are required for delivery. Division, thana, area and landmark are additional fields. Bangla digits, country prefixes, spacing and punctuation normalize to a domestic mobile number for checkout and tracking.

### 2. Pickup and routing

Enable pickup and cash at pickup. Select participating stores in the order policy. An empty branch list preserves the previous default store without an enforced window. Capacity counts unexpired pending pickups for that storefront and location. A locked location row serializes the final availability check.

Discovery considers configured locations without adding their stock together. Checkout re-evaluates all items at one location. A price change requires a new review. An authorized operator can move an unpaid, unfulfilled shipment using the existing location panel. A destination needs the full stock reservation. The system transfers the holds, clears the previous assignee and records the change. Pickup stays at the customer-selected location. The existing pickup code, proof of payment, expiry job and no-show queue remain in use.

### 3. Dispatch and exceptions

Use POS → Orders & Delivery → Dispatch and courier statements. Select ready parcels from the displayed page. Each Steadfast booking uses the existing protected single-parcel call. Only failures remain selected. Review any uncertain booking by invoice before retrying.

For a hosted delivery, order details now accept a rider name or reference, collection evidence and a reattempt after a failed manual shipment. Rider assignment is an audited timeline record. There is no rider app, driver GPS, proof image upload or automatic dispatch. Pickup proof continues to use the code and staff collection workflow.

After failure or delivery, inspection takes a received and damaged count per sale line plus fee and evidence. Damaged cannot exceed received, and received cannot exceed ordered. Inspection records an observation, leaving physical inventory, disposition approval, exchange and refund accounting to existing POS actions. Repeated inspections are independent observations. Automatic partial delivery remains disabled until delivered quantities, money and returns can be reconciled cumulatively across attempts.

### 4. Parcel and statement review

The owner can import up to 500 manual courier rows per JSON array. Use the invoice number and the manual shipment’s courier name. Amounts are in taka. The example below is synthetic.

```json
[{"provider":"Manual","reference":"ST-60","invoice":"INV-1","collected":50000,"charges":3000,"returned":0,"paid":40000,"evidence":"Bank deposit reference"}]
```

| Evidence field | Tested amount |
| --- | ---: |
| Customer collection | ৳50,000 |
| Courier charges | ৳3,000 |
| Courier-reported returns | ৳0 |
| Paid out | ৳40,000 |
| **Outstanding before later refund** | **৳7,000** |

The test placed the order, assigned a rider, packed, shipped, failed, retried, recorded evidence, collected COD and reviewed the statement. Reimport left one payment and the same balance. A conflicting replay was rejected. The test then inspected the parcel and verified a full refund appeared in the review.

Only matched rows contribute to statement totals. A different reference for the same matched invoice enters the duplicate queue. Unknown invoices are unmatched. Incorrect totals, payment mismatches and unsuitable shipment states are disputed. Queues and evidence can be exported as JSON. Importing an identical row reports a duplicate without creating another financial record.

Customer payments and refunds are live POS figures. The statement’s reported returns and payout remain historical evidence. A later refund does not silently rewrite a previous statement. The manual review currently assumes a single matched statement per invoice. Corrections and subsequent installments require finance review. It does not post deposits to the bank ledger. Existing Steadfast settlement imports, reversals, COD refund follow-up and SSLCommerz matching remain separate finance screens linked from the dispatch panel.

### 5. Customer communications

Choose English or Bangla and SMS, email or WhatsApp under the order policy. Channels default off. Service updates use the existing transactional consent checks, daily caps, communications providers and retry sweep. Marketing permission is independent. Missing addresses and provider setup failures are recorded.

Migration 0219 creates transactional notice records for confirmation, pickup readiness and collection, shipment, delivery, failed attempt, cancellation, gateway outcomes, payment records and refunds. A distinct refund or reattempt can start a new occurrence. A unique communication key protects against duplicate queueing when workers overlap. Order details show status and retry count without exposing message bodies. Local queue deduplication cannot guarantee exactly-once delivery by an external network.

## Provider decisions

| Provider | Decision and evidence |
| --- | --- |
| Steadfast | Retained the existing integration. Controlled tests covered booking, uncertain recovery, handoff, webhooks, returns, CSV and Excel payouts, COD and reversals. No live parcel was booked. |
| Pathao | No merchant demand volume, contract or test access was established. Keep manual shipment and require booking, tracking and cancellation tests before enabling an adapter. |
| REDX | No verified account or test statement was available. Require controlled COD, fee, return and reconciliation tests before enabling an adapter. |
| Paperfly | No verified merchant access or return test was available. Require controlled serviceability, delivery evidence, status and payout validation before enabling an adapter. |
| SSLCommerz | The [provider’s channel list](https://sslcommerz.com/pricing/) includes Visa, Mastercard, bKash and Nagad. The [developer reference](https://developer.sslcommerz.com/docs.html) describes gateway verification. The local backend had no configured merchant ID or password. Actual merchant channel availability is unverified. Tests used the mock gateway. |
| Service messaging | Bangla confirmation reached the console provider. Missing recipient, no provider and disabled channels were checked. No external customer messages were sent. |

No new external provider, direct wallet adapter, delivery advance or split-payment option was enabled. The plan conditions these on provider access and proof of the full collection, cancellation and refund lifecycle.

## Test evidence

| Test group | Passed | Failed |
| --- | ---: | ---: |
| Backend, 11 integration suites | 132 | 0 |
| Additional backend notification scenario in the final 36-case storefront run | 1 | 0 |
| Website Vitest | 47 | 0 |
| Shopper storefront Vitest | 18 | 0 |
| POS online order and permission tests | 23 | 0 |
| **Distinct automated cases** | **221** | **0** |

The 36-case rerun includes 35 overlapping cases. Both Chromium workflows passed separately. Backend, merchant site, storefront and POS application TypeScript checks passed. The whitespace check passed. The isolated PostgreSQL process was stopped after testing.

- Tested invalid branch ownership, missing stock, closed hours, concurrent capacity, pickup replay at a different branch and an explicit transfer to a second stocked location. The stock and capacity assertions for open hours use a 00:00–23:59 test window and skip its final minute.
- Tested regional and specific coverage, local digits, landmark retention, optional pickup and the non-waived remote surcharge. Browser checks exercised branch policy saving, SMS language selection and mobile checkout with a pickup-to-delivery switch.
- Tested repeated delivery failure, manual reattempt, invalid and valid inspection counts, one charge record, the ৳7,000 calculation, disputed and unmatched amounts, duplicate references and the subsequent refund. POS component tests exercised booking retries and queue filtering.
- Tested repeated mock verification, concurrent message sweeps, pickup readiness, cancellation, refund, missing provider and no recipient. The integration tests also exercised existing Steadfast imports, webhooks, returns and remittance reversals. The bulk-booking UI used mocked calls while the existing booking workflow used a controlled courier fixture.
- Non-blocking runner warnings included Node test storage, a PostgreSQL driver warning about concurrent queries on one client, and the storefront Vitest configuration loader. The shopper script creates an ignored Next.js build fixture.

The browser scripts ran in Chromium against fixture responses. The shopper script used an isolated Next.js server with compiled Tailwind styles. The merchant script used localhost port 3001. The SQL tests used isolated PostgreSQL with mock payment and console communication settings. No production build, live provider acceptance or load benchmark is claimed.

During browser testing, Settings crashed because a hook ran only after the store loaded. Moving it before the loading return fixed the crash. A transfer test initially expected an error for an identical replay. The existing service intentionally treats that replay as success. The revised test verifies the destination, a single timeline event and rejection of a conflicting stale request.

## Data and rollout

Applied [migration 0219](../apps/api/drizzle/0219_storefront_operations.sql) through the existing runner after confirming it was the sole pending migration on localhost port 5432. The journal now has 220 entries. All 57 sales, their aggregate value, 34 products, zero storefronts, payment count and communication count were unchanged. No historical notices or statement rows were created. The merchant database contained no populated store, so the end-to-end evidence comes from test tenants.

Before public launch, rehearse one real branch transfer, one actual customer-approved service message per enabled channel, one provider sandbox payment and refund, and one courier statement with bank evidence. Keep direct wallets, partial delivery automation and advances disabled during this pilot.

## Implementation references

[Checkout and routing](../apps/api/src/modules/storefronts/sellability.ts) · [Order transaction](../apps/api/src/modules/commerce/orders.service.ts) · [Parcel evidence and reconciliation](../apps/api/src/modules/commerce/parcelReview.ts) · [Service messages](../apps/api/src/modules/commerce/storefrontNotices.ts) · [Merchant policy](../apps/website/src/components/account/store-order-policy.tsx) · [Shopper checkout](../apps/storefront/src/components/checkout-form.tsx) · [POS dispatch](../apps/web-pos/src/features/online-orders/components/DispatchDesk.tsx) · [Integration tests](../apps/api/src/test/storefrontPlatform.integration.test.ts) · [Merchant Chromium checks](../apps/web-pos/store-editor-smoke.mjs) · [Shopper Chromium checks](../apps/web-pos/store-shopper-smoke.mjs)
