"""Operation-specific advice cross-checked against the storefront controllers."""
import json
from chapters import topic, code, section, note, link
from model import OPS, require

UUID = '00000000-0000-4000-8000-000000000001'
# Each example is an excerpt. Additional fields can be present in a live response.
LOOKUP = {
    'products': ('Browse the catalog', 'Start at page 1. Use products at the top level. On a fresh sandbox key the list contains one notebook. Store variant IDs for the cart.',
                 dict(products=[dict(id=1, name='Sample notebook')], page=1, pageSize=20, total=1)),
    'products/{productId}': ('Read product details', 'Use the product ID from the list. Select the exact size or color before checking availability. A product ID is not a line item ID.',
                 dict(id=1, name='Sample notebook', variants=[dict(id=1, sku='DEMO-1', price=250)])),
    'categories': ('List categories', 'Use the returned IDs to filter products. An empty array is valid in the sample catalog.', []),
    'brands': ('List brands', 'Build the brand filter from this list. Offer an unfiltered option if the list is empty.', []),
    'inventory': ('Read sellable inventory', 'Send up to 200 comma-separated variant IDs. Read availability by string ID and check truncated. Refresh before checkout. A missing entry is unknown.',
                  dict(availability={'1':10}, truncated=False)),
    'quote': ('Review a cart', 'Show the buyer the total before submitting an order. A quote holds no stock. Copy its token unchanged and use the reviewed amount within ten minutes.',
              dict(total=500,currency='BDT',reserved=False,quoteToken='SAMPLE_ONLY')),
    'orders': ('Submit an order', 'Use one stable reference per cart submission. Save the returned orderId. A pending order does not prove that payment was received.',
               dict(orderId=1, status='pending', paymentStatus='unpaid', total=500, duplicated=False)),
    'orders/{orderId}': ('Check an order', 'Bind the returned order ID to the buyer session. Read payment and fulfillment separately. Sample orders remain pending until reset.',
                         dict(id=1,status='pending',paymentStatus='unpaid',total=500)),
    'orders/{orderId}/cancel': ('Cancel a pending order', 'Only an unpaid, unfulfilled pending order is eligible. Refresh order status before offering another action.',
                                dict(orderId=1,status='cancelled',duplicated=False)),
    'orders/{orderId}/returns': ('Request a return', 'Use after delivery or pickup. Staff inspect and settle separately. An accepted request creates a review record, not a refund.',
                                 dict(orderId=1,returnRequested=True,duplicated=False)),
    'orders/{orderId}/exchanges': ('Request an exchange', 'Use a dedicated site after payment and delivery or pickup. Use saleItemId for whole original lines. Monitor data.exchanges on the order.',
                                   dict(requestId=UUID,status='requested',duplicated=False)),
    'shipping-options': ('Read delivery options', 'If zones are present, let the customer choose an area. Otherwise display the standard fee. Confirm pricing in the quote.',
                         dict(currency='BDT',zones=[],standard=dict(fee=0,freeFrom=None))),
    'split/quote': ('Plan split delivery', 'Use a dedicated site with multiple branches. Show the shipment breakdown and combined total. Requote if routing changes.',
                    dict(shipments=[dict(locationId=1,total=500)],total=500,reserved=False,quoteToken='SAMPLE_ONLY')),
    'split/orders': ('Reserve split shipments', 'Use a dedicated site. Save the checkoutId and every orderId. For online payment, select one invoice on a replay of the original reservation.',
                     dict(checkoutId=UUID,shipments=[dict(orderId=1,total=500)],total=500)),
    'split/orders/{checkoutId}': ('Read split order status', 'Use the dedicated site and checkout UUID returned by split/orders. Do not ship all invoices based on a single payment.',
                                  dict(checkoutId=UUID, shipments=[dict(orderId=1,paymentStatus='unpaid')]))
}


def describe(s):
    if 'enum' in s:
        return ' | '.join(s['enum'])
    result = s.get('type','object')
    if s.get('format'):
        result = s['format']
    for key, label in [('minimum','min'), ('maximum','max'), ('minLength','min length'),
                       ('maxLength','max length'), ('minItems','min items'), ('maxItems','max items')]:
        if key in s:
            result += f' {label} {s[key]}'
    return result


def pretty(obj, level=0):
    pad = '  '*level
    compact = json.dumps(obj)
    if len(compact)+len(pad) <= 81:
        return compact
    if isinstance(obj, dict):
        rows = []
        for k,v in obj.items():
            value = pretty(v,level+1)
            if len(pad)+len(k)+len(value.splitlines()[0]) > 76 and '\n' not in value:
                value = '\n'+pad+'    '+value
            rows.append(pad+'  '+json.dumps(k)+': '+value)
        return '{\n'+',\n'.join(rows)+'\n'+pad+'}'
    if isinstance(obj,list):
        return '[\n'+',\n'.join(pad+'  '+pretty(v,level+1) for v in obj)+'\n'+pad+']'
    return compact


def operations():
    for verb,path,op in OPS:
        key = path.split('/storefront/')[1]
        title, advice, data = LOOKUP[key]
        legacy = '/v1/' in path
        version = 'v1' if legacy else 'v2'
        sample = not (key.startswith('split/') or key.endswith(('/cancel','/exchanges','/returns')))
        context = 'Sandbox available' if sample else 'Use a configured test store'
        desc = op['x-scope'] + '   /   ' + context + ('   /   Legacy client' if legacy else '')
        url = path.replace('{checkoutId}',UUID).replace('{orderId}','1').replace('{productId}','1')
        if key == 'inventory':
            url += '?variantIds=1'
        headers = [verb+' '+url, 'Authorization: Bearer <server-key>']
        if sample:
            headers.append('X-Ezpos-Environment: sandbox')
        args = []
        for p in op['parameters']:
            args.append(f"{p['in']} {p['name']} ({describe(p['schema'])}, " +
                        ('required)' if p.get('required') else 'optional)'))
            if p['in'] == 'header':
                headers.append(p['name']+': demo-'+version+'-order-0001')
        if verb == 'POST':
            body = op['requestBody']['content']['application/json']['schema']
            headers.extend(['Content-Type: application/json','',pretty(body['example'])])
            args.append('Body requires '+', '.join(body['required'])+'.')
        success = next(k for k in op['responses'] if k.startswith('2'))
        result = dict(success=True, **(data if key == 'products' else dict(data=data)))
        blocks = [code(verb+' '+path), section('When to use it', advice)]
        if args:
            blocks.append(section('Inputs', '. '.join(args)))
        blocks.extend([code('\n'.join(headers)),code('# HTTP '+success+'   /   Example fields\n'+pretty(result))])
        if key in ('orders','split/orders') and not legacy:
            blocks.append(note('Before submitting', 'Replace the placeholder with the matching quote token and total. Retry an interrupted submission with the same reference. For online payments see the payment guide.'))
        elif 'variantIds' in url:
            blocks.append(note('If stock changes','Recheck the affected lines. Only order submission can confirm that a reservation succeeded.'))
        else:
            blocks.append(note('Troubleshooting','Check scope on 403 and the resource on 404. On 409 reload current state before retrying. See the error guide for other responses.'))
        yield topic('api-reference', version+' / '+title,desc,*blocks,terms=verb+' '+path+' '+op['x-scope'])
