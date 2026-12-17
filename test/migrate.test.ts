import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applicableMigrations, migrateText } from '../src/core/migrate.ts';
import { validateDoc } from '../src/core/validate.ts';
import { parseYaml } from '../src/core/yamlDoc.ts';
import { read } from './helpers.ts';

for (const file of ['test/fixtures/vector_0.3.3.yml', 'test/fixtures/vector_0.1.2.yml']) {
  test(`migrating ${file} to 0.4 produces a valid document`, () => {
    const text = read(file);
    const migs = applicableMigrations(parseYaml(text).data, '0.4.0');
    assert.ok(migs.length > 0);
    const out = migrateText(text, migs.map((m) => m.id), '0.4.1');
    const pd = parseYaml(out);
    assert.deepEqual(validateDoc(pd, '0.4.0').map((p) => p.message), []);
    const data = pd.data as any;
    assert.deepEqual(data.spatial.crs, { epsg: 3116, wkt: '', units: 'metre' });
    assert.equal(data.data_model.layers[0].n_features, 1);
    assert.equal(data.geometamaker_version, '0.4.1');
    // PyYAML-style unindented sequences
    assert.match(out, /^sources:\n- /m);
  });
}

test('no migrations for a current document', () => {
  assert.deepEqual(applicableMigrations(parseYaml(read('examples/landcover.tif.yml')).data, '0.4.0'), []);
});
