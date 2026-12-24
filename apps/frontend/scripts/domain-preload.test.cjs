// El script de index.html que adelanta la configuración del dominio.
// Uso: node --test scripts/domain-preload.test.cjs
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((match) => match[1])
  .find((code) => code.includes('__vendixDomain'));

function open(hostname, pathname = '/', fetch = async () => ({ ok: true, json: async () => ({ data: 1 }) })) {
  const asked = [];
  const window = { location: { hostname, pathname }, fetch: (url) => { asked.push(url); return fetch(url); } };
  vm.runInNewContext(script, { window });
  return { window, asked };
}

test('pide la configuración de la tienda apenas abre', () => {
  assert.deepEqual(open('acme.vendix.online').asked, ['https://api.vendix.online/api/public/domains/resolve/acme.vendix.online']);
  assert.deepEqual(open('www.tienda.example', '/carta').asked, ['https://api.vendix.online/api/public/domains/resolve/tienda.example']);
  assert.deepEqual(open('acme.vendix.com').asked, ['https://api.vendix.com/api/public/domains/resolve/acme.vendix.com']);
});

test('usa la misma dirección que la app en cada entorno', () => {
  for (const [file, host] of [['environment.ts', 'acme.vendix.online'], ['environment.development.ts', 'acme.vendix.com']]) {
    const source = fs.readFileSync(path.join(root, 'src/environments', file), 'utf8');
    const apiUrl = /apiUrl: '([^']+)'/.exec(source)[1];
    assert.equal(open(host).window.__vendixDomain.url, `${apiUrl}/public/domains/resolve/${host}`);
  }
});

test('las páginas comerciales no la piden; el panel y el ingreso sí', () => {
  for (const page of fs.readFileSync(path.join(root, 'prerender-routes.marketing.txt'), 'utf8').split(/\s+/).filter(Boolean)) {
    assert.deepEqual(open('vendix.online', page).asked, [], page);
    assert.deepEqual(open('www.vendix.online', page).asked, [], page);
  }
  for (const page of ['/admin/pos', '/auth/login', '/superadmin/dashboard']) assert.equal(open('vendix.online', page).asked.length, 1, page);
});

test('si falla, entrega null y nunca un error', async () => {
  const broken = open('acme.vendix.online', '/', async () => { throw new Error('red'); });
  assert.equal(await broken.window.__vendixDomain.body, null);
  const missing = open('acme.vendix.online', '/', async () => ({ ok: false }));
  assert.equal(await missing.window.__vendixDomain.body, null);
});

test('va antes de cualquier hoja de estilos', () => {
  assert.ok(html.indexOf('__vendixDomain') < html.indexOf('</head>'));
  assert.doesNotMatch(html.slice(0, html.indexOf('__vendixDomain')), /rel="stylesheet"/);
});
