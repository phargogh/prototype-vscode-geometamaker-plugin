"""Validate the example and fixture documents with the real pydantic models.

For every bundled schema version, load that release's ``models.py`` (the same
way ``generate_schemas.py`` does) and try to build the resource model from
each YAML document, exactly as ``geometamaker.validate`` does.  The results go
to ``test/fixtures/pydantic_expected.json`` and the extension's test suite
checks that its own validation agrees.

Usage:
    uv run --with 'pydantic>=2.7' --with pyyaml python scripts/crosscheck.py
"""
import glob
import json
import os
import sys
import tempfile

import pydantic
import yaml

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import generate_schemas  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
PROFILE_FILENAME = 'geometamaker_profile.yml'


def main():
    with open(os.path.join(ROOT, 'schemas', 'index.json')) as f:
        index = json.load(f)
    releases = generate_schemas.list_releases()
    docs = sorted(
        glob.glob(os.path.join(ROOT, 'examples', '*.yml'))
        + glob.glob(os.path.join(ROOT, 'test', 'fixtures', '*.yml')))

    results = {}
    with tempfile.TemporaryDirectory() as workdir:
        for schema_key in index['schemas']:
            source, resource_classes = generate_schemas.fetch_sources(
                releases[schema_key])
            models = generate_schemas.import_models(source, schema_key, workdir)
            classes = {k: getattr(models, v)
                       for k, v in resource_classes.items()}
            for doc_path in docs:
                rel = os.path.relpath(doc_path, ROOT).replace(os.sep, '/')
                with open(doc_path, encoding='utf-8') as f:
                    data = yaml.safe_load(f)
                if os.path.basename(doc_path) == PROFILE_FILENAME:
                    cls = models.Profile
                else:
                    cls = classes.get(data.get('type'))
                entry = results.setdefault(rel, {})
                if cls is None:
                    entry[schema_key] = {'valid': False, 'errors': [['type']]}
                    continue
                try:
                    cls(**data)
                    entry[schema_key] = {'valid': True, 'errors': []}
                except pydantic.ValidationError as e:
                    entry[schema_key] = {
                        'valid': False,
                        'errors': sorted({tuple(str(x) for x in err['loc'])
                                          for err in e.errors()}),
                    }
                print(f'{schema_key} {rel}: '
                      f'{"valid" if entry[schema_key]["valid"] else "INVALID"}',
                      file=sys.stderr)

    out = os.path.join(ROOT, 'test', 'fixtures', 'pydantic_expected.json')
    with open(out, 'w', encoding='utf-8') as f:
        json.dump({'pydantic': pydantic.VERSION, 'results': results}, f,
                  indent=2, default=list)
        f.write('\n')


if __name__ == '__main__':
    main()
