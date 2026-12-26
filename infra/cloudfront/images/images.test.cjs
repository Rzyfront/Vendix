// Fija que el dominio de imágenes solo alcance `public/img/*`. No usa AWS.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { merge, SID } = require('./merge-bucket-policy.cjs');

const read = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8'));
const fill = (value) => JSON.parse(JSON.stringify(value)
  .replaceAll('__BUCKET__', 'demo-bucket')
  .replaceAll('__DISTRIBUTION_ARN__', 'arn:aws:cloudfront::123456789012:distribution/EDEMO'));

test('la distribución solo lee dentro de /public y solo permite ver', () => {
  const { Origins, DefaultCacheBehavior } = read('distribution.template.json');
  assert.equal(Origins.Items.length, 1);
  assert.equal(Origins.Items[0].OriginPath, '/public');
  assert.deepEqual(DefaultCacheBehavior.AllowedMethods.Items, ['GET', 'HEAD']);
  assert.equal(DefaultCacheBehavior.ViewerProtocolPolicy, 'redirect-to-https');
});

test('el enlace de un comprobante no llega a su archivo', () => {
  const { OriginPath } = read('distribution.template.json').Origins.Items[0];
  const allowed = fill(read('bucket-statement.template.json')).Resource.replace('arn:aws:s3:::demo-bucket/', '').replace('*', '');
  const objectOf = (url) => (OriginPath + new URL(url, 'https://img.example.com').pathname).slice(1);
  assert.ok(objectOf('/img/huella/480.webp').startsWith(allowed));
  for (const url of ['/organizations/a-1/stores/b-2/receipts/1.webp', '/img/../../organizations/a-1/receipts/1.webp', '/../organizations/x.webp']) {
    assert.ok(!objectOf(url).startsWith(allowed), url);
  }
});

test('el permiso conserva los existentes, no se duplica y se puede quitar', () => {
  const existing = { Version: '2012-10-17', Statement: [{ Sid: 'Otro', Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: '*' }] };
  const statement = fill(read('bucket-statement.template.json'));
  const once = merge(existing, statement);
  assert.deepEqual(once.Statement.map((s) => s.Sid), ['Otro', SID]);
  assert.deepEqual(merge(once, statement), once);
  assert.deepEqual(merge(once), existing);
  assert.equal(merge({}, statement).Statement.length, 1);
});

test('rechaza un permiso más amplio o sin completar', () => {
  const statement = fill(read('bucket-statement.template.json'));
  assert.throws(() => merge({}, read('bucket-statement.template.json')));
  assert.throws(() => merge({}, { ...statement, Resource: 'arn:aws:s3:::demo-bucket/*' }));
  assert.throws(() => merge({}, { ...statement, Principal: '*' }));
  assert.throws(() => merge({}, { ...statement, Condition: undefined }));
});
