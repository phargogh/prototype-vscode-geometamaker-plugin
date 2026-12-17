import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveSetting, resolveVersionString, schemaKeys } from '../src/core/versions.ts';

test('exact releases map to their schema group', () => {
  assert.equal(resolveVersionString('0.1.2')?.schemaKey, '0.1.1');
  assert.equal(resolveVersionString('0.3.3')?.schemaKey, '0.3.2');
  assert.equal(resolveVersionString('0.4.1')?.schemaKey, '0.4.0');
});

test('dev builds use the base version', () => {
  assert.equal(resolveVersionString('0.1.2.post2+g8f5982e')?.schemaKey, '0.1.1');
  assert.equal(resolveVersionString('0.3.4.dev3+gabc')?.schemaKey, '0.3.2');
});

test('newer than anything bundled uses the latest schema', () => {
  const r = resolveVersionString('9.0.0');
  assert.equal(r?.schemaKey, schemaKeys().at(-1));
  assert.match(r!.reason, /newer/);
});

test('unparseable versions are rejected', () => {
  assert.equal(resolveVersionString('banana'), undefined);
});

test('settings', () => {
  assert.equal(resolveSetting('auto', '0.2.1').schemaKey, '0.2.0');
  assert.equal(resolveSetting('auto', undefined).schemaKey, schemaKeys().at(-1));
  assert.equal(resolveSetting('latest', '0.1.0').schemaKey, schemaKeys().at(-1));
  assert.equal(resolveSetting('0.3.1', '0.1.0').schemaKey, '0.3.0');
  assert.equal(resolveSetting('installed', '0.1.0', '0.2.0').schemaKey, '0.2.0');
});
