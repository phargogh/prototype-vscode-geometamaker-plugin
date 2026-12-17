import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completeness, lintDoc } from '../src/core/lint.ts';
import { parseYaml } from '../src/core/yamlDoc.ts';
import { read } from './helpers.ts';

test('broken_table example triggers the expected checks', () => {
  const pd = parseYaml(read('examples/broken_table.csv.yml'));
  const codes = new Set(lintDoc(pd, '0.4.0').map((p) => p.code));
  for (const c of [
    'bad-email', 'crs-epsg-or-wkt', 'bbox-order', 'bbox-range', 'similar-keyword',
    'bad-doi', 'bad-url', 'duplicate-field', 'unknown-key-field', 'undescribed-fields', 'recommended',
  ]) {
    assert.ok(codes.has(c), `expected ${c}`);
  }
});

test('the epsg-or-wkt check only applies to versions with a CRS model', () => {
  const pd = parseYaml(read('examples/broken_table.csv.yml'));
  assert.ok(!lintDoc(pd, '0.3.2').some((p) => p.code === 'crs-epsg-or-wkt'));
});

test('exact duplicate keywords warn; nodata out of range warns', () => {
  const pd = parseYaml(`geometamaker_version: 0.4.1
type: raster
keywords: [a, a]
data_model:
  bands:
  - index: 1
    gdal_type: Byte
    numpy_type: uint8
    nodata: -9999
`);
  const codes = lintDoc(pd, '0.4.0').map((p) => p.code);
  assert.ok(codes.includes('duplicate-keyword'));
  assert.ok(codes.includes('nodata-range'));
});

test('a good document is clean apart from recommendations', () => {
  const pd = parseYaml(read('examples/landcover.tif.yml'));
  const probs = lintDoc(pd, '0.4.0');
  assert.deepEqual(probs.map((p) => p.code), ['recommended']);
  assert.deepEqual(completeness(pd.data, ['title', 'lineage']), { filled: 1, total: 2, missing: ['lineage'] });
});
