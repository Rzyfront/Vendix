'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeBrandShell, TITLE } = require('./make-brand-shell.cjs');
const { makeNoindexShell } = require('./make-noindex-shell.cjs');
const root = path.resolve(__dirname, '..');
const neutral = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('la shell compartida es neutra: sin marca de Vendix en título, descripción, OG ni Twitter', () => {
  assert.match(neutral, /<title>Tienda en línea<\/title>/);
  assert.doesNotMatch(neutral, /<meta[^>]+(property=["']og:|name=["']twitter:|name=["']description["'])/i);
  assert.doesNotMatch(neutral, /Tu negocio, simplificado|Comienza gratis/);
  assert.equal((neutral.match(/<meta\s+name="robots"/g) || []).length, 1);
});

test('la copia de marca agrega título, descripción, OG y Twitter de Vendix y nada más', () => {
  const brand = makeBrandShell(neutral);
  assert.match(brand, new RegExp('<title>' + TITLE + '</title>'));
  assert.match(brand, /property="og:title" content="Vendix — Tu negocio, simplificado"/);
  for (const key of ['twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt'])
    assert.equal(brand.split(`name="${key}"`).length, 2, key);
  assert.match(brand, /<meta name="robots" content="index, follow"/);
  assert.doesNotMatch(brand, /<meta[^>]+noindex|<link[^>]+rel="canonical"|property="og:url"|Comienza gratis/);
  const strip = (h) => h.replace(/<title>[^<]*<\/title>/, '').replace(/\n\s*<meta (name="description"|property="og:|name="twitter:)[^>]*>/g, '');
  assert.equal(strip(brand), strip(neutral));
});

test('la copia de marca noindex solo cambia la meta robots (ayuda, PQR, registro, ingreso y paneles)', () => {
  const brand = makeBrandShell(neutral);
  const noindex = makeNoindexShell(brand);
  assert.match(noindex, /<meta name="robots" content="noindex, follow"/);
  assert.match(noindex, /property="og:title" content="Vendix — Tu negocio, simplificado"/);
  assert.equal(noindex.replace('noindex, follow', 'index, follow'), brand);
});

test('el deploy sube las dos copias de marca donde las busca la función de CloudFront', () => {
  const repo = path.resolve(root, '../..');
  const fn = fs.readFileSync(path.join(repo, 'infra/cloudfront/spa-rewrite.js'), 'utf8');
  const deploy = fs.readFileSync(path.join(repo, '.github/workflows/deploy-s3.yml'), 'utf8');
  for (const [name, file] of [['BRAND_OBJECT', 'index.html'], ['BRAND_NOINDEX_OBJECT', 'noindex.html']]) {
    const key = (fn.match(new RegExp(`var ${name} = '([^']+)'`)) || [])[1];
    assert.ok(key, name);
    const upload = deploy.indexOf(`aws s3 cp apps/frontend/dist/brand-shell/${file} \\\n            s3://\${{ env.S3_BUCKET }}${key} `);
    assert.ok(upload > 0, `deploy-s3.yml sube ${key}`);
    assert.ok(upload < deploy.indexOf('apply-spa-rewrite.sh publish'), `${key} sube antes de publicar la función`);
  }
});

test('falla si la entrada no es la shell neutra', () => {
  assert.throws(() => makeBrandShell(neutral.replace('index, follow', 'noindex, follow')), /noindex/);
  assert.throws(() => makeBrandShell(neutral.replace('</title>', '</title><meta property="og:title" content="x" />')), /neutra/);
  assert.throws(() => makeBrandShell(neutral.replace(/<meta\s+name="robots"[^>]*>/, '')), /robots/);
});
