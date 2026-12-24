"""Build an isolated candidate or validate the complete checked-in edition."""
import argparse
import json
import os
import shutil
import tempfile
from pathlib import Path
from commerce import api
from events import hooks
from merchant import quick_start
from model import API, EXAMPLES, GUIDES, HERE, PUBLIC, RELEASE, ROOT, BACK, WEB, audit, digest, read, require
from render import render, validate
from stores import woo, checklist

LIBRARY = PUBLIC / 'documentation'
VERSION = RELEASE['version']


def topics():
    return [*quick_start(), *api(), *hooks(), *woo(), *checklist()]


def input_fingerprint():
    files = [*(p for p in HERE.glob('*.py') if p.name not in ('test_library.py','inspect_pages.py')), HERE/'release.json', HERE/'checkout.mjs', *HERE.glob('images/*.png'),
             PUBLIC/'storefront.openapi.json', *PUBLIC.glob('webhooks/*.*'),
             PUBLIC/'ezpos-storefront.mjs', PUBLIC/'ezpos-sandbox.postman_collection.json',
             BACK/'src/modules/webhooks/catalog.ts', BACK/'src/modules/storefront/storefront.routes.ts']
    pairs = []
    for path in sorted(files, key=Path.as_posix):
        data = path.read_bytes()
        if path.suffix != '.png':
            data = data.replace(b'\r\n',b'\n')
        pairs.append(path.relative_to(ROOT).as_posix()+' '+digest(data))
    return digest('\n'.join(pairs).encode())


def fingerprint():
    """Keep the printed source ID only for the exact reviewed 1.0.0 relocation."""
    revision = input_fingerprint()
    if VERSION == '1.0.0':
        relocation = read(HERE/'relocation-1.0.0.json')
        if revision == relocation['relocated']:
            return relocation['archived']
    return revision


def check_links(chapters):
    paths = {'/developers','/developers/webhooks','/account/integrations','/account/webhooks'}
    latest = {'/documentation/latest/ezpos-'+slug+'.pdf' for slug in GUIDES}
    for page in chapters:
        for block in page.blocks:
            if block[0] != 'link':
                continue
            path, _, anchor = block[2].partition('#')
            require(path in paths or path in latest or (PUBLIC/path[1:]).is_file(), path)
            if path in paths:
                folder = WEB/'src/app'/path[1:]
                require((folder/'page.tsx').exists(), path)
                if anchor:
                    require(any(f'id="{anchor}"' in f.read_text(encoding='utf8') for f in folder.glob('*.tsx')), anchor)


def write(path, data):
    path.write_bytes((json.dumps(data, indent=2, ensure_ascii=True)+'\n').encode())


def generate(directory):
    audit()
    chapters = topics()
    check_links(chapters)
    revision = fingerprint()
    require(RELEASE['origin'].startswith('https://') and '/' not in RELEASE['origin'][8:]
            and '@' not in RELEASE['origin'], 'Use a public website origin')
    guides = []
    for slug in GUIDES:
        raw, meta, entries = render(slug, chapters, revision)
        (directory/meta['file']).write_bytes(raw)
        if slug == 'complete-guide':
            index = entries
        guides.append(meta)
        print(meta['file'],meta['pages'],'pages',meta['bytes'],'bytes')
    manifest = dict(version=VERSION, date=RELEASE['date'], language='en', source=revision,
                    api=API['info']['version'], events=len(EXAMPLES), operations=len(API['paths']),
                    changes=RELEASE['changes'], guides=guides, index=index)
    write(directory/'manifest.json',manifest)
    return manifest


def review_sources():
    """Surface behavior changes whose implications need author review."""
    groups = {
        'orders': ['modules/storefront/*.ts', 'middleware/storefront.ts', 'modules/commerce/websitePricing.ts'],
        'sync': ['modules/integrations/*.ts', 'modules/integrations/adapters/woocommerce/*.ts'],
        'access': ['modules/businesses/channel*.ts','modules/businesses/checkoutAccess.ts','rbac/permissions.ts'],
        'notifications': ['modules/webhooks/*.ts'],
    }
    revisions = {}
    for name, patterns in groups.items():
        files = sorted({p for pattern in patterns for p in (BACK/'src').glob(pattern)
                        if not p.name.endswith('.test.ts')}, key=Path.as_posix)
        require(files, 'Missing source group '+name)
        revisions[name] = digest('\n'.join(f.relative_to(BACK).as_posix()+'\n'+
                                           f.read_text(encoding='utf8') for f in files).encode())
    return revisions


def history_entry(manifest):
    return {k:manifest[k] for k in ['version','date','changes']}


def compare(candidate, library):
    current = read(library/'manifest.json')
    require(current['history'][0] == history_entry(candidate), 'Latest pointer is stale')
    for record in current['history']:
        folder = library/record['version']
        manifest = read(folder/'manifest.json')
        require(record == history_entry(manifest), 'Archive metadata drift')
        for guide in manifest['guides']:
            raw = (folder/guide['file']).read_bytes()
            require(digest(raw) == guide['sha256'] and len(raw) == guide['bytes'], 'Corrupt '+guide['file'])
            if manifest['version'] == VERSION:
                entries = [entry for entry in current['index']
                           if guide['slug']=='complete-guide' or entry['group']==guide['slug']]
                offset = entries[0]['page'] - (guide['pages']-len(entries)+1)
                validate(raw, guide, [dict(entry,page=entry['page']-offset) for entry in entries])
    # Independently verify the generated content. Compression can differ across operating systems.
    manifest = read(library/VERSION/'manifest.json')
    require(current == dict(manifest,history=current['history']), 'Stale public manifest')
    def stable(data):
        return dict(data,guides=[{k:v for k,v in g.items() if k not in ('bytes','sha256')}
                                 for g in data['guides']])
    require(stable(candidate) == stable(manifest), 'Stale documentation. Review sources and prepare a new edition.')


def release(candidate, directory, library):
    """Publish to the local checkout only. Archives are append-only."""
    version = candidate['version']
    previous = library/'manifest.json'
    records = []
    if previous.exists():
        current = read(previous)
        for record in current['history']:
            archive = library/record['version']
            for guide in read(archive/'manifest.json')['guides']:
                require(digest((archive/guide['file']).read_bytes())==guide['sha256'], 'Damaged archive')
        records = current['history']
        if current['version'] == version:
            compare(candidate,library)
            return
        require(tuple(map(int,version.split('.'))) > tuple(map(int,current['version'].split('.'))),
                'Use a newer version')
        require(candidate['date'] >= current['date'], 'Release date moved backwards')
    require(read(directory/'manifest.json')==candidate, 'Inconsistent candidate manifest')
    for guide in candidate['guides']:
        raw = (directory/guide['file']).read_bytes()
        require(len(raw)==guide['bytes'] and digest(raw)==guide['sha256'], 'Invalid candidate bytes')
    library.mkdir(parents=True,exist_ok=True)
    require(not (library/version).exists(), 'Archive already exists')
    with tempfile.TemporaryDirectory(dir=library.parent) as stage:
        tmp = Path(stage)
        shutil.copytree(directory,tmp/version)
        write(tmp/'manifest.json',dict(candidate,history=[history_entry(candidate), *records]))
        os.rename(tmp/version,library/version)
        os.replace(tmp/'manifest.json',previous)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument('--check', action='store_true', help='Compare with archived release')
    actions.add_argument('--release', action='store_true', help='Create local immutable website files')
    actions.add_argument('--review', action='store_true', help='Print reviewed source fingerprints')
    args = parser.parse_args()
    behavior = review_sources()
    if args.review:
        print(json.dumps(behavior,indent=2))
        return
    output = ROOT/'output/pdf'
    output.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        directory = Path(tmp)
        candidate = generate(directory)
        if args.release or args.check:
            for group, revision in behavior.items():
                require(RELEASE.get('reviewed',{}).get(group)==revision,
                        f'Review {group} behavior. Compare build.py --review with release.json.')
        if args.check:
            compare(candidate,LIBRARY)
        elif args.release:
            release(candidate,directory,LIBRARY)
            compare(candidate,LIBRARY)
        else:
            output.mkdir(parents=True,exist_ok=True)
            for f in directory.iterdir():
                os.replace(f,output/f.name)


if __name__ == '__main__':
    main()
