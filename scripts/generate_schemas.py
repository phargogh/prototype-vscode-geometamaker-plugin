"""Generate JSON Schemas for each released version of geometamaker.

The geometamaker data models are pydantic models, so the most faithful way to
get a schema is to ask pydantic for one.  Installing every release (with GDAL,
pygeoprocessing, etc.) is heavy, so instead we download each sdist from PyPI,
pull out ``models.py`` and import it with the heavy dependencies stubbed out.
None of the stubbed modules are touched at class-definition time, only inside
methods, so this is enough to build the models.

Usage:
    uv run --with 'pydantic>=2.7' --with pyyaml python scripts/generate_schemas.py

Schemas are written to ``schemas/<version>.json`` along with
``schemas/index.json``, which maps every release to the schema it uses.
Releases whose ``models.py`` is byte-identical to an earlier release share a
schema.
"""
import argparse
import hashlib
import importlib.util
import io
import json
import os
import re
import sys
import tarfile
import types
import urllib.request

import pydantic
from pydantic.json_schema import models_json_schema

PYPI_URL = 'https://pypi.org/pypi/geometamaker/json'
HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_OUT = os.path.join(HERE, '..', 'schemas')


def _version_key(v):
    return tuple(int(x) for x in v.split('.'))


def list_releases():
    with urllib.request.urlopen(PYPI_URL) as resp:
        data = json.load(resp)
    releases = {}
    for version, files in data['releases'].items():
        sdists = [f for f in files if f['packagetype'] == 'sdist'
                  and not f.get('yanked')]
        if sdists:
            releases[version] = sdists[0]['url']
    return dict(sorted(releases.items(), key=lambda kv: _version_key(kv[0])))


def fetch_sources(url):
    """Return (models.py source, {type: class name}) for an sdist."""
    with urllib.request.urlopen(url) as resp:
        payload = resp.read()
    models_src = gmm_src = None
    with tarfile.open(fileobj=io.BytesIO(payload), mode='r:gz') as tar:
        for member in tar.getmembers():
            if member.name.endswith('src/geometamaker/models.py'):
                models_src = tar.extractfile(member).read().decode('utf-8')
            elif member.name.endswith('src/geometamaker/geometamaker.py'):
                gmm_src = tar.extractfile(member).read().decode('utf-8')
    if models_src is None or gmm_src is None:
        raise RuntimeError(f'models.py or geometamaker.py not found in {url}')
    return models_src, parse_resource_models(gmm_src)


def parse_resource_models(source):
    # A model class can exist in models.py before it's registered (0.2.x
    # defines CollectionResource but can't load a 'collection' document), so
    # the registry in geometamaker.py is what decides which types are valid.
    m = re.search(r'^RESOURCE_MODELS\s*=\s*\{(.*?)\}', source, re.M | re.S)
    if not m:
        raise RuntimeError('RESOURCE_MODELS not found')
    return dict(re.findall(r"'(\w+)'\s*:\s*models\.(\w+)", m.group(1)))


class _Stub(types.ModuleType):
    """A module where every attribute lookup returns another stub."""

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return _Stub(f'{self.__name__}.{name}')

    def __call__(self, *args, **kwargs):
        return _Stub(f'{self.__name__}()')


def import_models(source, version, workdir):
    for name in list(sys.modules):
        if name == 'geometamaker' or name.startswith('geometamaker.'):
            del sys.modules[name]
    for name in ('fsspec', 'osgeo', 'osgeo.gdal', 'osgeo.osr'):
        sys.modules[name] = _Stub(name)
    sys.modules['osgeo'].gdal = sys.modules['osgeo.gdal']
    sys.modules['osgeo'].osr = sys.modules['osgeo.osr']

    package = types.ModuleType('geometamaker')
    package.__path__ = [workdir]
    package.__version__ = version
    sys.modules['geometamaker'] = package
    sys.modules['geometamaker.utils'] = _Stub('geometamaker.utils')
    package.utils = sys.modules['geometamaker.utils']

    path = os.path.join(workdir, f'models_{version.replace(".", "_")}.py')
    with open(path, 'w', encoding='utf-8') as f:
        f.write(source)
    spec = importlib.util.spec_from_file_location('geometamaker.models', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules['geometamaker.models'] = module
    spec.loader.exec_module(module)
    return module


def _strip_unique_items(node):
    # pydantic emits uniqueItems for ``set`` fields (``keywords``), but pydantic
    # itself silently de-duplicates sets rather than rejecting duplicates.  We
    # drop the constraint so the JSON Schema is no stricter than geometamaker
    # and let the extension warn about duplicates separately.
    if isinstance(node, dict):
        node.pop('uniqueItems', None)
        for v in node.values():
            _strip_unique_items(v)
    elif isinstance(node, list):
        for v in node:
            _strip_unique_items(v)


def build_schema(module, version, releases, resource_classes):
    models = [(getattr(module, cls), 'validation')
              for cls in resource_classes.values()]
    models.append((module.Profile, 'validation'))
    keymap, schema = models_json_schema(
        models, ref_template='#/$defs/{model}')
    _strip_unique_items(schema)
    resources = {}
    for type_name, cls_name in resource_classes.items():
        resources[type_name] = keymap[
            (getattr(module, cls_name), 'validation')]['$ref']
    return {
        '$schema': 'https://json-schema.org/draft/2020-12/schema',
        'geometamakerVersion': version,
        'releases': releases,
        'generatedWith': {'pydantic': pydantic.VERSION},
        'resources': resources,
        'profile': keymap[(module.Profile, 'validation')]['$ref'],
        '$defs': schema['$defs'],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', default=DEFAULT_OUT)
    parser.add_argument('--workdir', default=None,
                        help='where to write extracted models.py files')
    args = parser.parse_args()

    out = os.path.abspath(args.out)
    os.makedirs(out, exist_ok=True)
    workdir = args.workdir or os.path.join(out, '..', '.schema-build')
    os.makedirs(workdir, exist_ok=True)

    releases = list_releases()
    # group releases by identical models.py so we only emit distinct schemas
    groups = {}  # {sha: [versions]}
    sources = {}
    for version, url in releases.items():
        print(f'fetching {version}', file=sys.stderr)
        source, resource_classes = fetch_sources(url)
        digest = hashlib.sha256(
            (source + json.dumps(resource_classes, sort_keys=True)).encode('utf-8')
        ).hexdigest()
        groups.setdefault(digest, []).append(version)
        sources.setdefault(digest, (source, resource_classes))

    index = {'releases': {}, 'schemas': []}
    for digest, versions in groups.items():
        schema_version = versions[0]
        source, resource_classes = sources[digest]
        module = import_models(source, schema_version, workdir)
        schema = build_schema(module, schema_version, versions,
                              resource_classes)
        filename = f'{schema_version}.json'
        with open(os.path.join(out, filename), 'w', encoding='utf-8') as f:
            json.dump(schema, f, indent=2)
            f.write('\n')
        index['schemas'].append(schema_version)
        for v in versions:
            index['releases'][v] = schema_version
        print(f'wrote {filename} for {versions}', file=sys.stderr)

    index['schemas'].sort(key=_version_key)
    with open(os.path.join(out, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump(index, f, indent=2)
        f.write('\n')


if __name__ == '__main__':
    main()
