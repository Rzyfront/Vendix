'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeBrandShell, TITLE } = require('./make-brand-shell.cjs');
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
  assert.match(brand, /name="twitter:card"/);
  assert.match(brand, /<meta name="robots" content="index, follow"/);
  assert.doesNotMatch(brand, /<meta[^>]+noindex|<link[^>]+rel="canonical"|property="og:url"|Comienza gratis/);
  const strip = (h) => h.replace(/<title>[^<]*<\/title>/, '').replace(/\n\s*<meta (name="description"|property="og:|name="twitter:)[^>]*>/g, '');
  assert.equal(strip(brand), strip(neutral));
});

test('falla si la entrada no es la shell neutra', () => {
  assert.throws(() => makeBrandShell(neutral.replace('index, follow', 'noindex, follow')), /noindex/);
  assert.throws(() => makeBrandShell(neutral.replace('</title>', '</title><meta property="og:title" content="x" />')), /neutra/);
  assert.throws(() => makeBrandShell(neutral.replace(/<meta\s+name="robots"[^>]*>/, '')), /robots/);
});
