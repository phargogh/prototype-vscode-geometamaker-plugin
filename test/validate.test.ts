import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintDoc } from '../src/core/lint.ts';
import { validateDoc } from '../src/core/validate.ts';
import { parseYaml } from '../src/core/yamlDoc.ts';
import { read } from './helpers.ts';

const expected = JSON.parse(read('test/fixtures/pydantic_expected.json'));

// The crosscheck fixture was produced by running the real pydantic models
// from each geometamaker release (scripts/crosscheck.py).  Our validation is
// "invalid" if it reports any error-severity problem, including the mirrored
// model validator from lint.
for (const [file, bySchema] of Object.entries<any>(expected.results)) {
  for (const [schemaKey, result] of Object.entries<any>(bySchema)) {
    test(`agrees with pydantic: ${file} @ ${schemaKey}`, () => {
      const pd = parseYaml(read(file));
      const isProfileFile = file.endsWith('geometamaker_profile.yml');
      const problems = [
        ...validateDoc(pd, schemaKey, { isProfileFile }),
        ...lintDoc(pd, schemaKey, undefined, { isProfileFile }),
      ].filter((p) => p.severity === 'error');
      assert.equal(
        problems.length === 0,
        result.valid,
        `pydantic says ${result.valid ? 'valid' : `invalid at ${JSON.stringify(result.errors)}`}, ` +
          `we found: ${problems.map((p) => p.message).join('; ') || 'nothing'}`,
      );
    });
  }
}

test('extra property points at the key and suggests nothing by itself', () => {
  const text = read('examples/broken_table.csv.yml');
  const pd = parseYaml(text);
  const p = validateDoc(pd, '0.4.0').find((x) => x.code === 'extra-property');
  assert.ok(p);
  assert.equal(text.slice(p.range.start, p.range.end), 'descripton');
});

test('Optional[Model] given a string collapses to one message', () => {
  const pd = parseYaml(read('test/fixtures/vector_0.3.3.yml'));
  const crs = validateDoc(pd, '0.4.0').filter((p) => p.path.join('.') === 'spatial.crs');
  assert.equal(crs.length, 1);
  assert.match(crs[0].message, /CoordinateReferenceSystem object or null, got string/);
});

test('numeric string for an int is a warning (pydantic coerces it)', () => {
  const pd = parseYaml(read('examples/broken_table.csv.yml'));
  const p = validateDoc(pd, '0.4.0').find((x) => x.path.join('.') === 'bytes');
  assert.equal(p?.severity, 'warning');
});

test('unknown resource type', () => {
  const pd = parseYaml('geometamaker_version: 0.2.0\ntype: collection\n');
  const [p] = validateDoc(pd, '0.2.0');
  assert.equal(p.code, 'unknown-type');
});

test('YAML syntax errors are reported by the parser', () => {
  const pd = parseYaml('geometamaker_version: 0.4.1\ntitle: [unclosed\n');
  assert.ok(pd.syntaxErrors.length > 0);
});
