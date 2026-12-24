"""Negative and positive release tests. Run from docs/developer."""
import tempfile
import unittest
import copy
import json
from pathlib import Path
from unittest.mock import patch
from build import generate, release, compare, topics, check_links, fingerprint, input_fingerprint
from model import audit, EVENTS, OPS, EXAMPLES, read, GUIDES, HERE, PUBLIC
from render import render
from chapters import topic, code


class LibraryTests(unittest.TestCase):
    def test_coverage(self):
        audit()
        pages = topics()
        for name in EVENTS:
            self.assertEqual(sum(b[:2] == ('section', name) for p in pages for b in p.blocks), 1)
        for method, path, operation in OPS:
            self.assertEqual(sum(p.terms.startswith(method+' '+path+' ') for p in pages), 1)
        self.assertEqual({p.group for p in pages}, set(GUIDES)-{'complete-guide'})
        check_links(pages)

    def test_drift(self):
        with patch.dict(EXAMPLES, {'other':{}}), self.assertRaisesRegex(ValueError, 'Event drift'):
            audit()
        with patch('model.OPS', OPS[:-1]), self.assertRaisesRegex(ValueError, 'Missing API operation'):
            audit()
        with self.assertRaisesRegex(ValueError, 'Line overflow'):
            render('quick-start',[topic('quick-start','Test','Label',code('X'*150))],'test')

    def test_all_post_examples(self):
        def validate(schema, obj):
            if 'enum' in schema:
                self.assertIn(obj,schema['enum'])
            kind=schema.get('type')
            if kind=='object':
                self.assertTrue(set(schema.get('required',[])) <= set(obj))
                for key, value in obj.items():
                    validate(schema['properties'][key],value)
            elif kind=='array':
                self.assertTrue(schema.get('minItems',0)<=len(obj)<=schema.get('maxItems',999))
                for value in obj:
                    validate(schema['items'],value)
            elif kind=='string':
                self.assertIsInstance(obj,str)
                self.assertTrue(schema.get('minLength',0)<=len(obj)<=schema.get('maxLength',9999))
            elif kind in ('number','integer'):
                self.assertIsInstance(obj,int if kind=='integer' else (int,float))
                self.assertTrue(schema.get('minimum',0)<=obj<=schema.get('maximum',999999999))
        for verb,path,operation in OPS:
            if verb=='POST':
                schema=operation['requestBody']['content']['application/json']['schema']
                validate(schema,schema['example'])

    def test_relocation_is_specific_to_the_reviewed_edition(self):
        record = read(HERE/'relocation-1.0.0.json')
        archived = '6a11e340459215663aa7f077071b7b8dbff1e4e4510df674a68bb483224c323b'
        self.assertEqual(record['archived'], archived)
        self.assertNotEqual(record['relocated'], archived)
        with patch('build.input_fingerprint', return_value=record['relocated']):
            with patch('build.VERSION', '1.0.0'):
                self.assertEqual(fingerprint(), archived)
            with patch('build.VERSION', '1.0.1'):
                self.assertEqual(fingerprint(), record['relocated'])

    def test_relocation_does_not_hide_input_changes(self):
        original = Path.read_bytes
        baseline = input_fingerprint()
        for file in (HERE/'build.py', HERE/'model.py', PUBLIC/'ezpos-storefront.mjs'):
            def modified(path):
                return original(path) + (b' changed' if path == file else b'')
            with self.subTest(file=file), patch.object(Path, 'read_bytes', modified), patch('build.VERSION', '1.0.0'):
                changed = input_fingerprint()
                self.assertNotEqual(changed, baseline)
                self.assertEqual(fingerprint(), changed)

    def test_archive_and_drift(self):
        with tempfile.TemporaryDirectory() as root:
            library=Path(root)/'library'
            stage=Path(root)/'candidate'
            stage.mkdir()
            draft=generate(stage)
            release(draft,stage,library)
            compare(draft,library)
            wrong=copy.deepcopy(draft)
            wrong['source']='changed'
            with self.assertRaisesRegex(ValueError,'Stale documentation'):
                release(wrong,stage,library)
            pointer=library/'manifest.json'
            self.assertEqual(read(pointer)['source'],draft['source'])
            next_draft=dict(draft,version='999.0.0')
            (stage/'manifest.json').write_text(json.dumps(next_draft),encoding='utf-8')
            with patch('build.shutil.copytree',side_effect=OSError('disk full')), self.assertRaises(OSError):
                release(next_draft,stage,library)
            self.assertEqual(read(pointer)['version'],draft['version'])
            release(next_draft,stage,library)
            self.assertEqual(len(read(pointer)['history']),2)
            archive=library/draft['version']/draft['guides'][0]['file']
            self.assertTrue(archive.exists())
            archive.write_bytes(b'broken')
            with self.assertRaisesRegex(ValueError,'Corrupt'):
                compare(next_draft,library)


if __name__=='__main__':
    unittest.main()
