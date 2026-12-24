"""Public reference inventory and release model. No database or network access."""
import hashlib
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
WEB = ROOT / 'apps' / 'website'
PUBLIC = WEB / 'public'
BACK = ROOT / 'apps' / 'api'


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def require(value, reason):
    if not value:
        raise ValueError(reason)


RELEASE = read(HERE / 'release.json')
GUIDES = RELEASE['guides']
API = read(PUBLIC / 'storefront.openapi.json')
EXAMPLES = read(PUBLIC / 'webhooks/examples.json')
EVENTS = read(PUBLIC / 'webhooks/openapi.json')['webhooks']
OPS = [(verb.upper(), path, op) for path, methods in API['paths'].items()
       for verb, op in methods.items() if verb in ('get', 'post', 'put', 'patch', 'delete')]
OPS.sort(key=lambda row: 0 if '/v2/' in row[1] else 1)


def audit():
    require(RELEASE['language'] == 'en' and len(GUIDES) == 6, 'Check release metadata')
    require(re.fullmatch(r'\d+\.\d+\.\d+', RELEASE['version']), 'Invalid edition')
    routes = (BACK / 'src/modules/storefront/storefront.routes.ts').read_text(encoding='utf-8')
    server = {(method.upper(), re.sub(r':(\w+)', r'{\1}', path)) for method, block in
              re.findall(r'router\.(\w+)\((.*?)\);', routes, re.S)
              for path in re.findall(r'"(/api/v\d+/storefront/[^"]+)"', block)}
    require(server == {(method, path) for method, path, op in OPS}, 'Missing API operation')
    for verb, path, op in OPS:
        require(op['x-scope'] and op['summary'] and op['responses'].get('default'), path)
        if verb == 'POST':
            spec = op['requestBody']['content']['application/json']['schema']
            require(set(spec['required']) <= set(spec['example']), 'Incomplete example ' + path)
    keys = set(EVENTS)
    require(keys == set(EXAMPLES) == set(read(PUBLIC / 'webhooks/asyncapi.json')['channels'])
            == set(read(PUBLIC / 'webhooks/schema.json')['properties']['event']['enum']), 'Event drift')
    for event, example in EXAMPLES.items():
        require(EVENTS[event]['post']['summary'] and example['event'] == event
                and example['test'] is True and example['data'], event)
    print(f'{len(OPS)} operations, {len(EVENTS)} events, {len(GUIDES)} English guides')


if __name__ == '__main__':
    audit()
