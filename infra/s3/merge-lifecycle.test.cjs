// Uso: node --test infra/s3/merge-lifecycle.test.cjs
'use strict';
const assert = require('node:assert');
const test = require('node:test');
const { merge } = require('./merge-lifecycle.cjs');
const rule = require('./tmp-bulk-images-rule.json');

const other = { ID: 'otra', Status: 'Enabled', Filter: { Prefix: 'logs/' }, Expiration: { Days: 30 } };

test('agrega la regla sin tocar las que ya existen, y repetir no la duplica', () => {
  const once = merge('add', { Rules: [other] }, rule);
  assert.deepEqual(once, { Rules: [other, rule] });
  assert.deepEqual(merge('add', once, rule), once);
  assert.deepEqual(merge('add', {}, rule), { Rules: [rule] });
});

test('la quita y deja las demás', () => {
  assert.deepEqual(merge('remove', { Rules: [other, rule] }, rule), { Rules: [other] });
});

test('rechaza una regla que alcance otras carpetas', () => {
  for (const Filter of [undefined, {}, { Prefix: '' }, { Prefix: 'tmp/' }, { Prefix: 'organizations/x/' }]) {
    assert.throws(() => merge('add', {}, { ...rule, Filter }), /carpeta de tmp/);
  }
});
