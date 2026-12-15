from chapters import topic, section, flow, steps, link, note, figure, start


def quick_start():
    def page(*args, **kwargs):
        return topic('quick-start', *args, **kwargs)

    yield start()
    yield page('Choose a business mode', 'Think about where you take orders today. A warehouse that only ships website orders can operate without a cash register.',
        section('Physical shop only', 'Choose this for counter sales with no connected online checkout. If you also want to sell online, change the mode before creating a connection.'),
        section('Online only', 'Choose this for a web-only shop. Select an active stock source for fulfillment. You do not need to open a counter or a register. Counter operations are unavailable in this mode.'),
        section('Physical + online', 'Choose this if staff sell at the counter and a website accepts orders. A shop and a website can draw from the same stock. Agree which branch fulfills each channel.'),
        steps('In Account > Integrations, check the active business and current mode.',
              'Review the proposed change, affected stores, registers and access. Resolve the blockers shown and confirm only when operations can switch.',
              'Check that the appropriate store setup options are now available. Ask the owner to review your plan and permissions if they are unavailable.'),
        note('Moving back to physical only','Stop online checkout first. Finish outstanding orders and settle open payments. Disconnect stores and review webhook and key access before changing the mode.'))
    yield page('Create a sandbox key', 'The owner or an authorized staff member with storefront.manage on an eligible plan can prepare sample access.',
        steps('Choose I have a developer, then Create sandbox key.',
              'Name the key for this project. Set a browser domain if needed. Choose an expiry date and select Also read and place orders for checkout tests.',
              'Choose Issue sandbox key. Store the one-time secret in a private server configuration.'),
        figure('sandbox.png','Demo form. The order checkbox adds checkout access to the sample key.'),
        note('Keep the PDF shareable','Only send the public guide link through normal chat or email. Arrange private access separately. If the secret is lost, replace the key.'),
        link('Open Account > Integrations','/account/integrations'), terms='API keys sandbox setup')
    yield page('Give your developer a brief', 'Before work begins, write down who owns the store and what a successful test order should look like.',
        section('What to send','Share the developer portal link, business name, intended website domain and a list of products for the first launch. Identify the branch responsible for picking and packing.'),
        section('What to agree','Choose cash on delivery or an approved online payment method. Set delivery areas, fees, discounts, stock buffer and a contact for returns. Decide whether more than one branch may ship an order.'),
        section('What to ask for','Request a demonstration of a sample checkout, a rejected order and a duplicate request. Ask how staff will recognize an order that needs review.'),
        note('Example handover','“Our shop sells shirts at the counter and online. Start with the central branch, hold two units back for walk-ins and offer cash on delivery. Show us how the last shirt disappears online after a sale.”'),
        link('Share the complete developer guide','/documentation/latest/ezpos-complete-guide.pdf'))
    yield page('Check your first order','Use a fresh sandbox key. Each key starts with ten sample notebooks priced at BDT 250 each.',
        flow('10 available','Quote 2','Order 2','8 remaining'),
        steps('Run the sandbox example on the developer portal or ask your developer to use the Postman collection with a sandbox secret.',
              'Use variant 1, quantity 2 and a fictional name. Check for the sandbox marker. The expected quote is BDT 500. Stock should still be ten.',
              'Submit the reviewed order once. Save the reference and returned order ID. Verify pending status and eight units remaining.',
              'Retry the identical submission with its original reference. Expect the same order and eight remaining units.',
              'Reset that sandbox key to remove its sample orders and restore ten units.'),
        note('What this test proves','The cart, quote, order and readback work with sample data. No bank charge, live sale, fulfillment or customer message occurs. Test these separately before launch.'),
        link('Open the sandbox tools','/developers'), terms='postman test BDT notebook')
    yield page('Read the daily checks','Compare the website, the order record and the payment provider before making a manual adjustment.',
        section('Opening the shop','Confirm store status and last successful sync. Check one popular SKU and one low-stock item. Compare online availability with the assigned branch after reservations and buffers.'),
        section('During the day','For a missing purchase, search by the original order reference. Check sync history and failed deliveries. Record the external order number before any retry.'),
        section('Closing the shop','Compare paid orders, returns and refunds with the provider. Check the latest nightly review for each store. An unresolved difference needs a named owner and a follow-up date.'),
        note('If the totals differ','Save the order number, branch, amount, currency and time. Keep payment details private. Avoid issuing a second refund while investigating.'),
        link('Download the launch checklist','/documentation/latest/ezpos-launch-checklist.pdf'), terms='reconciliation refund sync troubleshooting')
