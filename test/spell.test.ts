import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkText, shouldCheck, spellcheckDoc } from '../src/core/spell.ts';
import { parseYaml } from '../src/core/yamlDoc.ts';
import { read, spellChecker } from './helpers.ts';

test('finds misspellings in folded block scalars at the right offsets', () => {
  const text = read('examples/landcover.tif.yml');
  const hits = spellcheckDoc(parseYaml(text), spellChecker());
  const words = hits.map((h) => h.word);
  assert.ok(words.includes('clasification'));
  for (const h of hits) {
    assert.equal(text.slice(h.start, h.end), h.word);
  }
});

test('skips identifiers, URLs, acronyms, paths and domain words', () => {
  const hits = checkText(
    'See https://exmaple.org/foo and data/inptus.tif; DEM and NDVI from field_12 ' +
      'in a GeoTIFF raster with nodata, reprojected to EPSG:4326 (contact a@exmaple.org).',
    spellChecker(),
  );
  assert.deepEqual(hits, []);
});

test('only prose keys are checked', () => {
  const keys = new Set(['title', 'description', 'keywords']);
  assert.ok(shouldCheck(['title'], keys));
  assert.ok(shouldCheck(['keywords', 2], keys));
  assert.ok(shouldCheck(['keywords', 0, 'name'], keys));
  assert.ok(shouldCheck(['data_model', 'fields', 3, 'description'], keys));
  assert.ok(!shouldCheck(['path'], keys));
  assert.ok(!shouldCheck(['data_model', 'fields', 3, 'name'], keys));
  assert.ok(!shouldCheck(['data_model', 'gdal_metadata', 'description'], keys));
});

test('repeated word is located at each occurrence, whole words only', () => {
  const text = 'geometamaker_version: 0.4.1\ndescription: "thers there thers"\n';
  const hits = spellcheckDoc(parseYaml(text), spellChecker());
  assert.deepEqual(hits.map((h) => text.slice(h.start, h.end)), ['thers', 'thers']);
  assert.notEqual(hits[0].start, hits[1].start);
});
