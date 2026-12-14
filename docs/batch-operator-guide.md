# Batch and expiry desk guide

## Receive and label stock

1. In **Receive items**, open **Batches**. Choose the product first. Scan a GS1 label into **Supplier barcode** or enter the batch and expiry. Check the product, printed lot, date and quantity before adding each row. GS1 extraction reads lot and expiry. It does not authenticate a product or validate the selected SKU against the GTIN.
2. Record the manufacturer and manufacturer lot explicitly for cross-branch recalls. Keep separate receipts at their actual costs. Resolve rejected dates with purchasing before accepting stock.
3. In **Reports → Batch & Expiry Tracking**, select the rows, review the selection and choose **Print batch labels** with inventory adjustment access. Keep label sheets under staff control. For exact checkout, verify the printed labels with the intended scanner before enabling the policy.

## Make a sale

- Use FEFO for normal batch items. The business date and minimum sale days determine eligibility. With zero minimum days, a product remains eligible through the printed day unless another restriction applies.
- For exact items, open the batch picker, scan the ezPos label, then confirm the intended row or approved price. Enter ends scanner input. A second scan replaces the selection. It does not add a second unit. A correctly formatted but incorrect code can be rejected at final checkout.
- Reconnect before completing batch or serial sales. If another till took the last units or a hold appeared, refresh and select eligible stock. Never substitute a different physical lot just to complete payment.

## Review stock each day

Open **Inventory Health → Insights → Expiry risk**. Compare expected unsold units, confidence and the last permitted selling day. Missing demand means the estimate is unknown. Start with the largest credible projected loss. Check demand at another branch, review supplier terms or propose a batch price. Review the next receipts before ordering more.

Open a batch in **Reports** for its history. Quarantine only affected units and record evidence. Select individual serials where required. Release or dispose through an authorized approver. Verify the stock movement and the loss entry for a ledger-enabled business. Physical quantities include quarantined stock until it leaves inventory.

## Handle recalls and claims

- Activate a recall against the verified manufacturer lot. Check stock in each branch, open transfers and unlinked historical receipts. Isolate affected goods. A completed follow-up keeps the lot blocked.
- In **Recall follow-up**, inspect linked invoices. Expand **Prepare recall notice**, verify the intended recipient and approved wording, and edit the draft. Copy only to an authorized channel. Draft edits are temporary. Record an actual contact, acknowledgement or failed attempt separately. A walk-in invoice may have no contact details.
- In **Supplier claims**, review the suggested quantity for a recall, expired stock, a quality hold or stock within 30 days of expiry. Confirm the terms with the supplier and enter the agreed deadline. The suggestion uses physical exposure and does not establish eligibility or reserve stock. Follow the normal return process. Check posted credits and unresolved balances under **Recovery and claims**.

## Evaluate an offer

Under **Batch offers and recovery**, review retained sales, margin and refunds. In **Estimate avoided loss**, move the slider to the share you believe would otherwise have expired. Use several values if uncertain. At a regular price of ৳100, an offer of ৳90 and a cost of ৳60, the break-even share is 10%. If everything would have sold anyway, the discount costs ৳10 per unit. If everything would have expired, the estimated net benefit is ৳90 per unit, including ৳60 of avoided write-off. Never add those two amounts together or post this estimate.

[Validation and limitations](batch-stage-l.md) · [Detailed policies and methods](batch-expiry-audit.md)
