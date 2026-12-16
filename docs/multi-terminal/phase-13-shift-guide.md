# ezPos internal pilot · Shift and receipt recovery

**Training only · 16 December 2026.** Use the assigned test shop, branch, till and account. No live customer payments, real peripherals or merchant installations. **If cash has already changed hands, do not collect again.** A missing response is an unknown result.

## Before taking cash

1. Check the business, branch, cashier, drawer and assigned server. Use the same installation as the previous shift. Stop if a different shop appears, the profile will not open or a previous payment is pending.
2. Open the register while connected. Count and enter the actual opening cash. For the exercise use BDT 0 and one untracked item priced at BDT 100.
3. Check the basket and choose the row for this till. If a feature is missing, keep it off and ask the shift lead. Keep other payment methods and adjustments out of the exercise.

| Till | Complete one sale | Recover after a lost reply |
|---|---|---|
| Windows | Choose **Charge customer**, enter BDT 120 in **Cash Receive**, check BDT 20 change and choose **Confirm Payment** once. | Reopen the original protected profile on the same server. Choose **Retry checkout** on the saved payment. Check the original invoice and amount. Never clear app data or pair a new installation over the old one. |
| Web | Use the existing checkout and the assigned drawer. Confirm the payment once and check the invoice. | Reopen the same browser profile under the original cashier and branch. Retry the saved checkout only. Keep browser storage intact. If storage fails, stop and have the lead inspect the original reference. |
| Connected Android | Use **Open register**, add the item and choose **Get server quote**. Check the amount, enter the tender and select **Confirm cash payment** once. Check **Paid receipt**. | Select **Retry same payment** on the original till. If you cannot recover the receipt, keep the device and the original operation key available for review. |
| Approved Android offline basket | While online, choose **Reserve one offline basket**. Check its key, expiry, items and price under **Offline baskets**. During the outage select **Take cash**, enter the tender and choose **Save offline payment** once. | Reconnect to the original API. Select **Sync now**. Wait for **Confirmed** and the invoice number. **Cash saved · upload pending** means keep the original payment. **Invoice saved · acknowledgement pending** means finish acknowledgement only. |

On a LAN till, keep using the assigned shop server during a cloud outage. If the shop server fails, stop new connected sales. Never switch the same sale to the cloud or a different till. On a mixed branch, leave reserved units alone. An unpaid delivery order stays due until collected.

## Offline limits

Only a named and approved user on the bound Android installation can use the exact pre-reserved basket. Use whole untracked base units, walk-in cash and the reviewed price. No credit, electronic payments, negative stock, manual discounts, overrides or arbitrary offline items. Windows disconnected checkout stays disabled.

- Maximum **BDT 2,000 per basket**, **BDT 10,000 outstanding per device** and **BDT 20,000 per branch**. A shop server reachable during a WAN outage uses its own assigned stock.
- Stop at the earliest of four hours since verification, business midnight, shift end, or expiry of access, approval, allocation or subscription. Stop if the clock moves backwards, storage is unavailable or validity is uncertain.
- An expired or paused allocation can still contain collected cash. Preserve it. Return only baskets known to be unused. See the [approved limits](checkout-ownership.md#approved-disconnected-limits).

## If the invoice is missing

1. Stop work on that payment. Give the shift lead the branch, till, amount, time and original key or invoice through the authorized private channel. Never share passwords, pairing codes, keys that unlock an installation, customer details or a database copy.
2. The lead opens **Settings → Hardware → Receipt and payment recovery** in the correct branch. Inspect the exact reference and compare the counter, invoice, cash and original queue. Missing, ambiguous or stale evidence requires investigation. [Recovery procedure](phase-12-recovery-and-limits.md#find-a-checkout-without-collecting-twice)
3. Use **Record escalation** while unresolved. It writes an audit entry. Contact the responder separately. Support preserves the original profile and pauses the affected new work. The cashier uses the appropriate recovery step above.
4. Recheck the reference after the device confirms. Match one sale, one payment, one stock deduction and the correct cash. The lead uses **Record verified outcome** only on the refreshed final result. If the two sides disagree, leave the incident open.

## Close the shift

Return unused reservations on the original phone, sync and wait for confirmation. Check sales, refunds, delivery dues, reservations, stock, pending work and the oldest pending time with the lead. Count the drawer independently. On Windows or web use **Close register**. On Android use **Close shift**, **Counted cash** and **Confirm closing count**. Never force a blocked close or edit a count to remove a difference.

For this exercise the drawer should contain **BDT 100** after change, with one invoice, zero difference and no pending work. The support exercise also has one unused basket returned on a separate BDT 0 shift.

## Who to contact

| Situation | First responder | Escalation |
|---|---|---|
| Missing receipt, discrepancy or stuck close | Shift lead | Merchant operations and the support incident owner |
| Device, profile, queue or version failure | Support incident owner | Release lead and recovery engineer |
| Duplicate charge, lost accepted sale, wrong business data, unsafe stock replacement or unexplained difference | Stop affected work immediately and notify the shift lead | Release lead freezes expansion. Include payment operations or the security responder as applicable. |

**No field contacts are assigned.** In this isolated exercise the test owner acts as the shift lead and support responder. No alert is sent. Before any merchant use, the release lead must provide named primary and backup responders, a tested private contact channel and an escalation route for each branch. If nobody is reachable, keep affected work paused and preserve the evidence.

[Release controls and support handover](phase-13-handover.md)
