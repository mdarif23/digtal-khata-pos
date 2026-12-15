from chapters import topic, section, steps, flow, code, link, note
from model import EXAMPLES, EVENTS
from reference import pretty


ACTIONS = {
    'order':'Refresh the invoice and its fulfillment state. Do not create another sale.',
    'inventory':'Refresh affected stock before publishing a quantity. Do not subtract twice.',
    'product':'Refresh the affected product and variants in your catalog cache.',
    'customer':'Refresh the authorized customer record. Keep private fields out of logs.',
    'payment':'Recheck payment status against the invoice before releasing goods.',
    'refund':'Compare the provider payout with the refund record before another attempt.',
    'return':'Open the return for inspection. Keep settlement separate from the request.',
    'exchange':'Refresh the exchange review and replacement order before offering another action.',
    'fulfillment':'Refresh the package list. Confirm line quantities against the order.',
    'shipment':'Refresh tracking and display the latest delivery state for this package.',
    'integration':'Check the connector and its most recent activity in Account > Integrations.'
}


def hooks():
    def page(*args, **kwargs):
        return topic('webhooks',*args,**kwargs)

    yield page('Set up a receiver','An endpoint receives notifications about changes. Use the separate WooCommerce connector for ordinary WooCommerce order and inventory sync.',
        flow('Add URL','Send sample','Confirm','Activate'),
        steps('Choose Account > Webhooks. Add the HTTPS receiver address. Select the narrowest appropriate business, store or branch and only the events needed.',
              'Choose test for samples only. A live endpoint also starts with a test. Save the one-time secret on the receiver server. Never use a Storefront API key as a webhook secret.',
              'Use a persistent inbox outside the public directory. The single-instance Node example uses Node 22.13 or newer, EZPOS_SECRET and a private SQLite file at EZPOS_DB.',
              'Send a signed sample, check the confirmation and activate the live endpoint only when the test passes. Check the first real event in history.'),
        note('Keep tests separate','A sample has test set to true. Verify and acknowledge it without changing stock, accounting or orders. Sending a sample does not prove a live business change occurred.'),
        link('Open Account > Webhooks','/account/webhooks'),link('Try the event explorer','/developers/webhooks'),terms='setup test activation')
    yield page('Verify and confirm delivery','Use the exact request body bytes. Parsing and re-serializing JSON before checking the signature can change the signed content.',
        section('Check the signature','Reject timestamps outside five minutes. Use the exact X-Ezpos-Sent-At string, a period and the original bytes. Compare the expected header in constant time before parsing.'),
        code('''# Signature formula, lowercase hexadecimal
payload = sentAt + "." + rawBody
X-Ezpos-Signature-V2 = "v2=" + HMAC_SHA256_HEX(secret, payload)
# Signed sample confirmation
X-Ezpos-Confirmation = HMAC_SHA256_HEX(secret, attemptId)'''),
        section('Respond to a signed sample','Use the exact X-Ezpos-Attempt-Id header as attemptId. Return HTTP 204 with the confirmation header and no business actions. The legacy signature covers only the body. Use V2 for new receivers.'),
        section('Rotate without losing events','Stage the replacement. Verify X-Ezpos-Signature-Next first using the staged key and confirm the test with it. After promotion, verify V2 with the new secret. The previous signature is available during overlap.'),
        note('Retire the previous secret','Update EZPOS_SECRET, remove EZPOS_NEXT and retire the old key after confirming deliveries. The Node example handles overlap. Adapt other receivers before rotating.'),
        link('Read the signature instructions','/developers/webhooks#signatures'),terms='signature rotation HMAC 401 confirmation')
    yield page('Read an event','This is the same signed-sample shape used by the online explorer. Actual event fields can differ by source and lifecycle stage.',
        code(pretty(EXAMPLES['inventory.updated'])),
        section('Identity and scope','Use id with merchant scope for deduplication. version identifies the envelope. siteId and source describe the origin when present. A business event can have no site. Check test and environment before doing work.'),
        section('Data and ordering','Read event to select the handler. Use data to identify affected records. resourceVersion may be absent or null. If you cannot order two changes reliably, refresh the source record.'),
        link('Download the JSON event schema','/webhooks/schema.json'),link('Download all sample envelopes','/webhooks/examples.json'),terms='payload schema envelope resourceVersion')
    yield page('Process once and recover','A timeout can cause a repeat delivery even after the original request reached your server. Treat an event ID and an attempt ID as different identifiers.',
        steps('Verify the request, then save a live event durably once per merchant and event ID. Acknowledge accepted duplicates without performing the same work twice.',
              'Respond with 2xx within ten seconds of durable acceptance. If the inbox cannot store the event, return 503. Process business updates in a separate worker.',
              'Four retries become eligible after 30, 60, 120 and 240 seconds. A 429 or 503 can request a longer delay up to one hour. A scheduled attempt may start later.',
              'Review the failed attempt, fix the receiver and replay from history. A replay retains the event ID. If your inbox already accepted it, retry your local worker instead.'),
        section('Missed changes','Compare the store and invoice history with accepted event IDs. Check store scope and paused periods. A replay can only recover an event that was recorded. Reconcile any other difference against the original transaction.'),
        note('Example','Two notices arrive for the same paid order. Save each distinct event ID and use the current invoice status for fulfillment. Ensure a single shipment decision per invoice.'),
        link('Review retries online','/developers/webhooks#retries'),terms='retry 503 429 replay failed deduplicate')
    yield page('Diagnose a delivery','Start with the destination, event name, timestamp, attempt status and response code. Share sanitized identifiers with support.',
        section('Pending verification or 401','Check the clock, raw body handling and matching key. Verify that the sample response contains the confirmation for this attempt. Send a fresh sample.'),
        section('403, 404 or redirect','Check the exact HTTPS route, certificate and proxy configuration. Set the final destination directly. Redirects are refused.'),
        section('429, timeout or 5xx','Check inbox capacity and receiver latency. Move slow work after acceptance. Review the next retry before replaying. Pause a failing destination while repairing it and verify recovery before resuming.'),
        section('A store appears silent','Check the selected business, store, branch and event list. Review mode and site status. Archiving retires a destination. Save needed audit information before archival.'),
        note('Stock looks stale','Check branch assignment and the published catalog. If a product or branch leaves the site, a queued update can be cancelled. Refresh the current eligible catalog.'),
        link('Open troubleshooting','/developers/webhooks#troubleshooting'),terms='403 404 429 500 archived pending errors')
    yield page('Download receiver examples','The files below contain source code. Save them with the indicated extensions. Read each file before connecting a live endpoint.',
        section('JavaScript and TypeScript projects','Run the Node receiver with a persistent inbox. For Express, register the raw-body handler before JSON parsing. For Next.js, use a server route and storage that survives requests.'),
        link('Node receiver / node.mjs','/webhooks/node.mjs.txt'),
        link('Express receiver / express.mjs','/webhooks/express.mjs.txt'),
        link('Next.js receiver / next.mjs','/webhooks/next.mjs.txt'),
        link('SQLite inbox worker / worker.mjs','/webhooks/worker.mjs.txt'),
        section('PHP and Python projects','The standalone PHP and Python examples illustrate single-key verification. Configure persistent storage and test confirmation before processing live deliveries.'),
        link('PHP receiver / receiver.php','/webhooks/receiver.php.txt'),
        link('Laravel receiver / laravel.php','/webhooks/laravel.php.txt'),
        link('Python receiver / receiver.py','/webhooks/receiver.py.txt'),
        section('Machine-readable definitions','The following reference lists sample data objects inside the common envelope. Use the full examples and schemas when building a consumer.'),
        link('AsyncAPI event definitions','/webhooks/asyncapi.json'),link('OpenAPI webhook definitions','/webhooks/openapi.json'))
    families = {}
    for name in EVENTS:
        families.setdefault(name.split('.')[0],[]).append(name)
    for family, names in families.items():
        for n in range(0,len(names),2):
            blocks = []
            pair = names[n:n+2]
            for key in pair:
                item = EXAMPLES[key]
                scope = 'Business' if item['siteId'] is None else 'Store'
                blocks += [section(key, EVENTS[key]['post']['summary']+'. '+scope+' scope.'),
                           code('# Sample data object\n'+pretty(item['data']))]
            blocks += [note('Receiver action',ACTIONS[family]),
                       link('Check the full event envelope','/developers/webhooks')]
            yield page(f'{family.capitalize()} events / {n//2+1:02}',
                       'Use the event name exactly as shown. The sample marker means no business action should run.',
                       *blocks, terms=' '.join(pair+[EVENTS[x]['post']['summary'] for x in pair]))
