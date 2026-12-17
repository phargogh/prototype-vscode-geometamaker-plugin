import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completionContext } from '../src/core/completionContext.ts';
import { enumValuesAt, fieldDoc, propertiesAt } from '../src/core/schemaNav.ts';

const doc = `geometamaker_version: 0.4.1
type: raster
spatial:
  bounding_box:
    xmin: 0
  
data_model:
  bands:
  - index: 1
    raster_attribute_table:
      table_type: Th
`;

test('key position on a blank indented line', () => {
  const ctx = completionContext(doc, 5, 2);
  assert.deepEqual(ctx?.path, ['spatial']);
  assert.equal(ctx?.mode, 'key');
  assert.deepEqual(ctx?.existingKeys, ['bounding_box']);
  const props = propertiesAt('0.4.0', 'raster', false, ctx!.path).map((p) => p.name);
  assert.deepEqual(props, ['bounding_box', 'crs']);
});

test('value position with enum values', () => {
  const ctx = completionContext(doc, 10, 20);
  assert.equal(ctx?.mode, 'value');
  assert.deepEqual(ctx?.path, ['data_model', 'bands', 0, 'raster_attribute_table', 'table_type']);
  assert.deepEqual(enumValuesAt('0.4.0', 'raster', false, ctx!.path), ['Thematic', 'Athematic', 'Unknown']);
});

test('field docs carry version availability and borrowed descriptions', () => {
  const d = fieldDoc('0.1.1', 'raster', false, ['data_model', 'bands', 0, 'raster_attribute_table']);
  assert.ok(d);
  assert.deepEqual(d.missingIn, ['0.1.0', '0.1.1–0.1.2', '0.2.0–0.2.1']);
  const title = fieldDoc('0.1.1', 'raster', false, ['title']);
  // 0.1.x has no attribute docstrings; borrowed from a newer release.
  assert.equal(title?.description, 'The title of the resource.');
});
