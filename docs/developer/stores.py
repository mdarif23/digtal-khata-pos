from chapters import topic, section, steps, flow, link, note, figure


def woo():
    def page(*args, **kwargs):
        return topic('woocommerce', *args, **kwargs)

    yield page('Prepare the shop','Use the WooCommerce connector when WordPress runs the checkout. Start with a disposable shop and a test business. Keep an export of the existing store catalog.',
        flow('Prepare','Connect','Match SKUs','Test order'),
        section('In ezPos','Select the business, choose an online-capable mode and confirm an available connection slot. Check your permissions and identify the active stock and fulfillment branch.'),
        section('In WordPress','Confirm WooCommerce is active. Check the public HTTPS shop address, currency and order settings. Make sure the store can send notifications to the ezPos backend. Keep checkout closed to customers during the test.'),
        steps('Open WooCommerce > Settings > Advanced > REST API.',
              'Create a dedicated read/write key for this shop under the appropriate user. Give it a recognizable description.',
              'Keep the consumer key and consumer secret private. Use them only in the connection form.'),
        note('Avoid duplicate intake','The connection manages its WooCommerce order webhooks. Do not create a second order importer or forward every sale through the custom website API.'),
        link('Open Account > Integrations','/account/integrations'), terms='WordPress REST API keys prerequisites')
    yield page('Connect WooCommerce','Choose WooCommerce & websites in Account > Integrations. Open Connect WooCommerce for the correct business.',
        steps('Enter a recognizable store name and the HTTPS shop URL. Use the shop root rather than its WordPress admin URL.',
              'Enter the consumer key and secret. Choose the stock and fulfillment location. Confirm the business and branch once more.',
              'Select Verify and connect. Review the proposed connection before confirming.'),
        figure('woocommerce.png','Demo connection form. Use a separate key and a specific stock source for each shop.'),
        note('After connecting','Check the connection status and order webhook registration. Product publishing needs approval. Customer sharing starts off. Resolve any setup errors before exporting.'),
        terms='connect WooCommerce location consumer key consumer secret')
    yield page('Decide which system updates what','Agree who owns each field. Exporting data can replace values maintained by another plugin or employee.',
        section('Products and prices  /  ezPos to WooCommerce','Publish approved active products from ezPos and update mapped prices. Inspect existing items first. Keep store-specific content changes separate from fields you expect ezPos to maintain.'),
        section('Variants and images  /  outbound catalog','Check each sellable option by SKU and variation ID. A product image URL can accompany a new export. Check the resulting image in WooCommerce. Existing galleries and plugin fields need separate verification.'),
        section('Stock  /  ezPos to WooCommerce','The selected source supplies online availability. Sync stock can replace matched quantities. Check holds and buffer rules before comparing against physical counts.'),
        section('Orders  /  WooCommerce to ezPos','A supported order notification imports the order for processing. Review changes against the original order. A status label alone does not verify a payment.'),
        section('Customer sharing and payouts','Check sharing settings before enabling contact synchronization. Compare the original payment and refund history separately. Never assume that a stock update sends funds to the buyer.'),
        terms='sync direction customers images prices WooCommerce')
    yield page('Match products and variations','Begin with one simple item and one product with variations. Do not publish a whole catalog to find out whether two records match.',
        steps('Compare the ezPos product, its variant SKU, the WooCommerce product ID and variation ID. Resolve missing or duplicate SKUs first.',
              'For a shirt, give sizes S and M different SKUs. Confirm price and stock for each variation independently. Do not treat the parent product as a sellable size.',
              'Review catalog and stock settings. Approve the intended selection. Choose Publish products & prices and review the confirmation.',
              'Check the published items, their variants, prices and images in WooCommerce. If a request times out, inspect the target before retrying.',
              'Choose Sync stock after validating the mapping. Confirm that only intended quantities changed.'),
        note('Existing catalog','Two equal display names do not prove a match. If one SKU points to the wrong item, stop the export and review the mapping before opening checkout.'),
        link('Review store settings','/account/integrations'), terms='SKU variation sync products mapping')
    yield page('Test a WooCommerce order','Use fictional customer details and a test payment method. Keep the original WooCommerce order number for every comparison.',
        flow('Order','Reservation','Stock export','Compare'),
        steps('Record starting availability for the exact variation. Place an order for two units in the test shop.',
              'Find the corresponding order in ezPos. Match the WooCommerce order number, branch, line quantity, currency and total.',
              'Inspect the reservation and the next stock export. With seven units, no buffer and no other holds, expect five available.',
              'For an eligible unpaid pending test order, cancel it and confirm that its reservation releases. Recheck the next export.',
              'Test a completed purchase and a partial offline refund separately. Compare invoice and refund totals. Record which steps required staff.'),
        note('Duplicate notifications','If the shop sends the same order again, look for the original order and reservation. Stop and investigate a second sale before continuing.'),
        terms='import cancel refund order webhook')
    yield page('Investigate a mismatch','Use sync activity to find the affected store and record. Check the last successful operation before retrying a batch.',
        section('An order is missing','Check that the site is connected. In WooCommerce > Settings > Advanced > Webhooks review active topics and the destination. Check whether the order was eligible and whether the receipt is pending or failed.'),
        section('Stock differs','Check branch, variation ID, SKU, active holds, buffer and the latest successful export. Resolve the source quantity before requesting stock sync. Avoid overwriting a valid reservation manually.'),
        section('Someone edited an order','Compare original and updated variation IDs, quantities, currency and total. An edited order can be flagged while the existing reservation stays in place. Correct unintended changes at the source, then reconcile.'),
        section('A refund is unclear','Check the original provider transaction, offline payout record and WooCommerce refund. Ask the owner to settle differences before sending another refund.'),
        note('Nightly review','Review unresolved exceptions and last run time. A successful background run is evidence of a comparison, not proof that every external transaction has settled.'),
        terms='failed sync troubleshooting reconciliation nightly review')
    yield page('Disconnect or replace a key','A store disconnection stops synchronization. It does not close the WooCommerce checkout for you.',
        steps('Pause website checkout and capture open order references, unpaid shipments, pending returns and unresolved refunds.',
              'Complete or assign responsibility for every outstanding transaction. Save the last sync state and branch assignment.',
              'Disconnect the store in ezPos. Review the old WooCommerce webhook registrations and revoke the dedicated key in WordPress.',
              'For a replacement connection, create a new dedicated key. Reconnect the correct store and source. Verify mapping before publishing anything.',
              'Check for a single active order intake, place a controlled test order and reconcile the gap before reopening checkout.'),
        note('Compatibility','Verify your own hosting, caching, payment and custom checkout plugins. The local reference exercise used WordPress 7.2 and WooCommerce 11.3.2 with SQLite. Public HTTPS transport and gateway settlement need separate checks.'),
        link('Review launch requirements','/documentation/latest/ezpos-launch-checklist.pdf'),terms='disconnect reconnect restore rotation')


def checklist():
    def page(*args, **kwargs):
        return topic('launch-checklist', *args, **kwargs)

    yield page('Agree who can launch','Record the business, site, planned launch window and the people allowed to stop checkout. Use a separate copy for each store.',
        section('Merchant owner','Confirm plan eligibility, business mode, tax, customer consent, returns policy and responsibility for support. Choose the stock source and an escalation contact.'),
        section('Developer','Identify the release, the server configuration owner, the test environment and the recovery procedure. Verify all external callbacks in an authorized environment.'),
        section('Store operations','Nominate the person monitoring orders, fulfillment, stock and late payments. Assign an owner for discrepancies at the end of the first shift.'),
        note('Record the decision','Store _________________________   Lead ___________________   Date ______________   Decision ____________________'),
        link('Review integrations','/account/integrations'))
    yield page('Check catalog and checkout','Keep a record of expected and observed results. Mark any failed item for investigation before enabling public checkout.',
        steps('Confirm the correct mode, website, source branch and catalog selection. Check a hidden item, a sold-out item and two variants.',
              'Match tax, delivery, coupon and free-shipping totals against a quote. Confirm an expired or changed quote prompts another review.',
              'Verify order submission and readback with a sandbox key. Repeat a submission and check that only one order exists.',
              'In a test business, compete for the last available unit from the counter and website. Confirm that one sale wins.',
              'Test the split shipment breakdown and record each order ID. Cancel one eligible shipment and verify only its reservation is released.'),
        note('Stop condition','Do not open checkout while a test can charge the wrong amount, duplicate a sale or sell more than the available quantity.'))
    yield page('Check payments and returns','Test each payment method offered to buyers using a provider-approved test environment.',
        steps('Verify return and callback addresses. Check the order remains pending until the server confirms payment.',
              'Test cancellation, delayed confirmation and duplicate callbacks. Match each reference and amount against the provider.',
              'Verify each prepaid shipment separately. Check what happens if a different shipment expires.',
              'Complete a delivery, request a return and inspect the staff workflow. Reconcile the payout to the original payment.',
              'Test an exchange, including a rejected request and damaged goods. Confirm the item is not automatically offered for resale.'),
        note('Record evidence','Use sanitized order references and amounts. Keep customer information and gateway credentials out of the handover document.'))
    yield page('Check notifications and recovery','Before launch, prove that staff can recover from a missed notification and a connector failure.',
        steps('Confirm all active endpoints and subscriptions. Send a signed test and ensure no business action is performed.',
              'Demonstrate a receiver outage in an isolated environment. Recover delivery and confirm one business action for one event ID.',
              'Review WooCommerce sync state and unresolved order differences where applicable. Verify the latest nightly review ran.',
              'Check alerts and independent job monitoring. Test the escalation route and identify who can pause each integration.',
              'Confirm recent backups and a tested restore procedure. Keep a record of changes that would need reconciling after recovery.'),
        link('Review the webhook dashboard','/account/webhooks'))
    yield page('Open checkout carefully','Start with a limited catalog and one location where possible. Schedule the launch while support staff can observe it.',
        flow('Review','Enable','Observe','Reconcile'),
        steps('Record the last test order and opening inventory. Remove test destinations from the live configuration.',
              'Confirm the approved keys and payment account belong to this merchant and store. Verify the intended live environment.',
              'Enable the agreed checkout path. Monitor the first authorized purchase through reservation and fulfillment.',
              'Confirm inventory, customer notification and payment. Compare the first shift with the store and payment provider.',
              'Check the next scheduled reconciliation and assign owners for all differences.'),
        note('Stop and recover','For duplicate charges, missing paid orders or overselling, pause new checkout. Preserve order IDs and payments. Reconcile before reopening.'))
    yield page('Record the launch outcome','Keep this worksheet with the merchant. Use order references without private customer details.',
        section('Store and window','Business _____________________    Website ___________________     Branch _____________________    Release ___________________'),
        section('Operational checks','Catalog ______________________    Stock _____________________     Orders ______________________    Delivery ___________________'),
        section('Financial checks','Payments ____________________    Refunds ___________________     Reconciliation _______________    Reviewer __________________'),
        section('Recovery contacts','Owner _______________________    Support ___________________     Review time ________________    Next check ________________'),
        note('Final decision','Ready / Hold / Roll back                  Signed ___________________         Outstanding actions ________________________________________'),
        link('Read the latest developer documentation','/developers'))
