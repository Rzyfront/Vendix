'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSmoke, parseArgs, TOKEN_RE, MARKETING_TITLE, NEUTRAL_TITLE } = require('./seo-smoke.cjs');

const BASE = 'https://vendix.online';
const NOW = Date.parse('2026-11-03T12:00:00Z');
const SEC = { 'strict-transport-security': 'max-age=1', 'x-content-type-options': 'nosniff', 'referrer-policy': 'x', 'x-frame-options': 'DENY', 'cache-control': 'max-age=0' };
const PAGES = [['/', true], ['/pricing', true], ['/ayuda', false], ['/sectores/talleres-mecanicos', false], ['/legal/terminos', true], ['/legal/privacidad', true], ['/legal/cookies', true], ['/soluciones/software-pos', true], ['/sectores/restaurantes', true], ['/implementacion', true], ['/migracion', true], ['/comparativas/software-pos-colombia', true], ['/herramientas/calculadora-de-margen', true], ['/guias/comandas-restaurantes', true], ['/guias/ventas-mayoristas-al-detal', true], ['/guias/pasar-productos-excel-a-pos', true], ['/guias/preparar-demostracion', true], ['/guias/cierre-de-caja', true], ['/guias/control-de-inventario', true], ['/guias/elegir-software-pos', true], ['/guias/evitar-robos-en-tu-negocio', true], ['/guias/del-cuaderno-al-sistema', true], ['/pqr', false], ['/auth/login', false], ['/auth/register', false]];

function page(p, index) {
  const canon = index ? `<link rel="canonical" href="${BASE}${p}">` : '';
  const robots = index ? 'index, follow' : 'noindex, follow';
  return `<html><head><title>T ${p}</title><meta name="description" content="D ${p}"><meta name="robots" content="${robots}">${canon}</head><body><h1>H</h1><p>${'texto '.repeat(60)}</p></body></html>`;
}
const sitemap = locs => `<urlset>${locs.map(l => `<url><loc>${l}</loc><lastmod>2026-10-01</lastmod></url>`).join('')}</urlset>`;

// Sitio sano. `over` reemplaza entradas: clave "GET url" / "HEAD url" / "url" -> {status, headers, body} o función que lanza.
function site(over = {}) {
  const t = {
    'http://vendix.online/': { status: 301, headers: { location: 'https://vendix.online/' } },
    'https://www.vendix.online/': { status: 301, headers: { location: 'https://vendix.online/' } },
    [BASE + '/precios']: { status: 301, headers: { location: '/pricing' } },
    [BASE + '/guias/no-existe-seo-smoke/']: { status: 301, headers: { location: '/guias/no-existe-seo-smoke' } },
    [BASE + '/robots.txt']: { status: 200, body: `User-agent: *\nDisallow: /api\nSitemap: ${BASE}/sitemap.xml\n` },
    [BASE + '/sitemap.xml']: { status: 200, body: sitemap(PAGES.filter(p => p[1]).map(p => BASE + (p[0] === '/' ? '/' : p[0]))) },
    [BASE + '/llms.txt']: { status: 404 },
  };
  for (const [p, i] of PAGES) t[BASE + p] = { status: 200, headers: { 'content-type': 'text/html', ...SEC }, body: page(p, i) };
  return { ...t, ...over };
}
function fakeFetch(table, log = []) {
  return async (url, o = {}) => {
    log.push((o.method || 'GET') + ' ' + url);
    const e = table[(o.method || 'GET') + ' ' + url] || table[url] || { status: 404, body: 'no' };
    if (typeof e === 'function') return e();
    const body = [204, 304].includes(e.status) || o.method === 'HEAD' ? null : (e.body ?? '');
    return new Response(body, { status: e.status, headers: { ...(e.status === 200 || e.headers ? SEC : {}), ...(e.headers || {}) } });
  };
}
const exec = (table, opts = {}, log) => createSmoke({ base: BASE, fetch: fakeFetch(table, log), now: () => NOW, ...opts }).run();
const find = (r, id) => r.results.find(x => x.id === id);

test('sitio sano: los controles nuevos pasan', async () => {
  const r = await exec(site());
  for (const id of ['www-apex', 'precios-pricing', 'robots-200', 'sitemap-200', 'sitemap-hosts', 'sitemap-tokens']) assert.equal(find(r, id).status, 'OK', id);
});

test('(c) archivo inexistente: 404 pasa y 200 (soft 404) falla', async () => {
  assert.equal(find(await exec(site()), 'archivo-404').status, 'OK');
  const bad = await exec(site({ [BASE + '/no-existe-' + NOW + '.js']: { status: 200, body: '<html>' } }));
  assert.equal(find(bad, 'archivo-404').status, 'FALLA');
  assert.ok(find(bad, 'archivo-404').url.endsWith('/no-existe-' + NOW + '.js'));
});

test('(a) www sin redirigir (200) falla', async () => {
  const r = await exec(site({ 'https://www.vendix.online/': { status: 200, body: 'x' } }));
  assert.equal(find(r, 'www-apex').status, 'FALLA');
});

test('(a) www con 302 o con destino ajeno falla', async () => {
  assert.equal(find(await exec(site({ 'https://www.vendix.online/': { status: 302, headers: { location: BASE + '/' } } })), 'www-apex').status, 'FALLA');
  assert.equal(find(await exec(site({ 'https://www.vendix.online/': { status: 301, headers: { location: 'https://otro.com/' } } })), 'www-apex').status, 'FALLA');
});

test('(a) más de un salto (el apex vuelve a redirigir) falla', async () => {
  const r = await exec(site({ 'HEAD https://vendix.online/': { status: 301, headers: { location: 'https://vendix.online/home' } } }));
  assert.equal(find(r, 'www-apex').status, 'FALLA');
  assert.match(find(r, 'www-apex').observed, /más de un salto/);
});

test('(b) /precios con 200 falla; con 302 falla; con 301 a /pricing pasa', async () => {
  assert.equal(find(await exec(site({ [BASE + '/precios']: { status: 200, body: 'x' } })), 'precios-pricing').status, 'FALLA');
  assert.equal(find(await exec(site({ [BASE + '/precios']: { status: 302, headers: { location: '/pricing' } } })), 'precios-pricing').status, 'FALLA');
  assert.equal(find(await exec(site({ [BASE + '/precios']: { status: 301, headers: { location: BASE + '/pricing' } } })), 'precios-pricing').status, 'OK');
});

test('(d) robots.txt y sitemap.xml con 404 fallan', async () => {
  const r = await exec(site({ [BASE + '/robots.txt']: { status: 404 }, [BASE + '/sitemap.xml']: { status: 404 } }));
  assert.equal(find(r, 'robots-200').status, 'FALLA');
  assert.equal(find(r, 'sitemap-200').status, 'FALLA');
});

test('(d) sitemap con host ajeno falla y no pide esa URL', async () => {
  const log = [];
  const r = await exec(site({ [BASE + '/sitemap.xml']: { status: 200, body: sitemap([BASE + '/', 'https://evil.example/x']) } }), {}, log);
  assert.equal(find(r, 'sitemap-hosts').status, 'FALLA');
  assert.ok(!log.some(l => l.includes('evil.example')));
});

test('(d) sitemap con URL de token falla, no se pide y no se imprime', async () => {
  const tokenUrl = BASE + '/' + 'pedi' + 'do/abc123';
  const log = [];
  const r = await exec(site({ [BASE + '/sitemap.xml']: { status: 200, body: sitemap([BASE + '/', tokenUrl]) } }), {}, log);
  assert.equal(find(r, 'sitemap-tokens').status, 'FALLA');
  assert.ok(!log.some(l => l.includes('abc123')));
  assert.ok(!JSON.stringify(r).includes('abc123'));
});

test('TOKEN_RE reconoce los tres segmentos y no confunde prefijos', () => {
  for (const s of ['pedido', 'order', 'factura']) assert.ok(TOKEN_RE.test('https://x.co/' + s + '/1'));
  assert.ok(!TOKEN_RE.test('https://x.co/pedidos-info'));
});

test('modo report: hay FALLA pero el código de salida es 0', async () => {
  const r = await exec(site({ 'https://www.vendix.online/': { status: 200, body: 'x' } }), { mode: 'report' });
  assert.ok(r.summary.falla > 0);
  assert.equal(r.exitCode, 0);
  assert.equal(find(r, 'www-apex').enforced, false);
});

test('modo enforce: la misma FALLA da código 1', async () => {
  const r = await exec(site({ 'https://www.vendix.online/': { status: 200, body: 'x' } }), { mode: 'enforce' });
  assert.equal(r.exitCode, 1);
});

test('report + enforce de un control concreto: solo ese bloquea', async () => {
  const t = site({ 'https://www.vendix.online/': { status: 200, body: 'x' } });
  assert.equal((await exec(t, { mode: 'report', enforceIds: ['precios-pricing'] })).exitCode, 0);
  assert.equal((await exec(t, { mode: 'report', enforceIds: ['www-apex'] })).exitCode, 1);
});

test('alerta: con SEO_SMOKE_ENFORCE de los controles estables, perder HSTS o el 301 http→https bloquea; las FALLA legacy no', async () => {
  const stable = ['www-apex', 'precios-pricing', 'archivo-404', 'http-https', 'hsts', 'nosniff', 'referrer-policy', 'robots-200', 'sitemap-200', 'sitemap-hosts', 'sitemap-tokens'];
  const sano = await exec(site({}), { mode: 'report', enforceIds: stable });
  assert.equal(sano.exitCode, 0);
  const sinHsts = await exec(site({ [BASE + '/']: { status: 200, headers: { 'content-type': 'text/html', 'strict-transport-security': '' }, body: page('/', true) } }), { mode: 'report', enforceIds: stable });
  assert.equal(find(sinHsts, 'hsts').status, 'FALLA');
  assert.equal(sinHsts.exitCode, 1);
  const sinHttps = await exec(site({ 'http://vendix.online/': { status: 200, body: 'x' } }), { mode: 'report', enforceIds: stable });
  assert.equal(find(sinHttps, 'http-https').status, 'FALLA');
  assert.equal(sinHttps.exitCode, 1);
  const soft404 = await exec(site({ [BASE + '/ruta-que-no-existe-seo-smoke']: { status: 200, headers: { 'content-type': 'text/html' }, body: page('/', true) } }), { mode: 'report', enforceIds: stable });
  assert.ok(soft404.summary.falla > 0);
  assert.equal(soft404.exitCode, 0);
});

test('guía con barra final: debe redirigir a la URL sin barra', async () => {
  assert.equal(find(await exec(site()), 'guia-barra').status, 'OK');
  const shell = await exec(site({ [BASE + '/guias/no-existe-seo-smoke/']: { status: 200, headers: { 'content-type': 'text/html' }, body: page('/', true) } }));
  assert.equal(find(shell, 'guia-barra').status, 'FALLA');
  const otra = await exec(site({ [BASE + '/guias/no-existe-seo-smoke/']: { status: 301, headers: { location: '/' } } }));
  assert.equal(find(otra, 'guia-barra').status, 'FALLA');
});

test('sitio sano en enforce: código 0 y ninguna FALLA', async () => {
  const r = await exec(site(), { mode: 'enforce' });
  assert.equal(r.summary.falla, 0, JSON.stringify(r.results.filter(x => x.status === 'FALLA')));
  assert.equal(r.exitCode, 0);
});

test('un error de red en un control se registra como FALLA y el resto sigue', async () => {
  const r = await exec(site({ 'https://www.vendix.online/': () => { throw new Error('ECONNRESET'); } }));
  assert.ok(r.results.some(x => x.status === 'FALLA' && /ECONNRESET/.test(x.observed)));
  assert.equal(find(r, 'robots-200').status, 'OK');
});

test('JSON: url, status, location, métricas, ok y hash del body', async () => {
  const r = await exec(site());
  const x = find(r, 'robots-200');
  assert.equal(x.url, BASE + '/robots.txt');
  assert.equal(x.httpStatus, 200);
  assert.equal(x.ok, true);
  assert.match(x.bodyHash, /^[0-9a-f]{64}$/);
  assert.equal(typeof x.ms, 'number');
  assert.ok(x.bytes > 0);
  assert.equal(find(r, 'precios-pricing').location, '/pricing');
});

test('en una tienda no se evalúan www-apex ni precios-pricing', async () => {
  const store = 'https://vendix-pit-and-grill-shop.vendix.online';
  const table = { [store + '/robots.txt']: { status: 200, body: 'Sitemap: ' + store + '/sitemap.xml' }, [store + '/sitemap.xml']: { status: 200, body: sitemap([store + '/']) } };
  const r = await createSmoke({ base: store, fetch: fakeFetch(table), now: () => NOW }).run();
  assert.equal(find(r, 'www-apex'), undefined);
  assert.equal(find(r, 'precios-pricing'), undefined);
  assert.equal(find(r, 'sitemap-hosts').status, 'OK');
});

test('parseArgs: default report, flag, env y modo inválido', () => {
  assert.equal(parseArgs([], {}).mode, 'report');
  assert.equal(parseArgs([], { SEO_SMOKE_MODE: 'enforce' }).mode, 'enforce');
  assert.equal(parseArgs(['https://a.co', '--mode', 'report', '--json', 'o.json'], { SEO_SMOKE_MODE: 'enforce' }).mode, 'report');
  assert.equal(parseArgs(['https://a.co'], {}).base, 'https://a.co');
  assert.throws(() => parseArgs(['--mode', 'x'], {}));
});

test('cabeceras: x-frame-options ausente es AVISO (omitida a propósito por Wompi y tiendas embebidas); HSTS ausente sigue siendo FALLA', async () => {
  const r = await exec(site({ [BASE + '/']: { status: 200, headers: { 'content-type': 'text/html', 'x-frame-options': '' }, body: page('/', true) } }));
  const xfo = r.results.find(x => x.check === 'cabecera x-frame-options');
  assert.equal(xfo.status, 'AVISO');
  assert.equal(xfo.observed, 'ausente');
  assert.equal(r.results.find(x => x.check === 'cabecera strict-transport-security').status, 'OK');
  const noHsts = await exec(site({ [BASE + '/']: { status: 200, headers: { 'content-type': 'text/html', 'strict-transport-security': '' }, body: page('/', true) } }));
  assert.equal(noHsts.results.find(x => x.check === 'cabecera strict-transport-security').status, 'FALLA');
});

test('en una tienda se evalúan las rutas de tienda y no las comerciales', async () => {
  const STORE = 'https://tienda-demo.vendix.online';
  const SEC = { 'strict-transport-security': 'max-age=1', 'x-content-type-options': 'nosniff', 'referrer-policy': 'x', 'cache-control': 'max-age=0' };
  const log = [];
  const t = {};
  for (const p of ['/', '/catalog', '/novedades', '/ofertas', '/cart']) t[STORE + p] = { status: 200, headers: { 'content-type': 'text/html', ...SEC }, body: '<html><head><title>T</title></head><body><h1>H</h1></body></html>' };
  t[STORE + '/robots.txt'] = { status: 200, body: 'User-agent: *\nSitemap: ' + STORE + '/sitemap.xml\n' };
  t[STORE + '/sitemap.xml'] = { status: 200, body: '<urlset></urlset>' };
  const r = await createSmoke({ base: STORE, fetch: fakeFetch(t, log), now: () => NOW }).run();
  const pedidas = log.map(l => l.replace(/^(GET|HEAD) /, ''));
  for (const p of ['/pricing', '/ayuda', '/legal/terminos', '/legal/privacidad', '/legal/cookies', '/auth/login']) assert.ok(!pedidas.includes(STORE + p), p + ' no debe pedirse en una tienda');
  for (const p of ['/catalog', '/novedades', '/ofertas']) assert.equal(r.results.find(x => x.check === p + ' responde 200').status, 'OK');
});

// SEO-TECH-15: gate de host cruzado en las tiendas.
function storeSite(STORE, head) {
  const SEC = { 'strict-transport-security': 'max-age=1', 'x-content-type-options': 'nosniff', 'referrer-policy': 'x', 'cache-control': 'max-age=0' };
  const t = {};
  for (const p of ['/', '/catalog', '/novedades', '/ofertas', '/cart', '/checkout', '/account']) t[STORE + p] = { status: 200, headers: { 'content-type': 'text/html', ...SEC }, body: `<html><head>${head(p)}</head><body><h1>H</h1></body></html>` };
  t[STORE + '/robots.txt'] = { status: 200, body: 'User-agent: *\nSitemap: ' + STORE + '/sitemap.xml\n' };
  t[STORE + '/sitemap.xml'] = { status: 200, body: '<urlset></urlset>' };
  return t;
}
const STORE_X = 'https://tienda-demo.vendix.online';
const storeRun = head => createSmoke({ base: STORE_X, fetch: fakeFetch(storeSite(STORE_X, head)), now: () => NOW }).run();
const byId = (r, id) => r.results.filter(x => x.id === id);

test('host cruzado: canonical y og:url del propio host (o relativos) pasan', async () => {
  const r = await storeRun(p => `<title>Tienda ${p}</title><link rel="canonical" href="${STORE_X}${p}"><meta property="og:url" content="${p}">`);
  const g = byId(r, 'tienda-host-cruzado');
  assert.equal(g.length, 7);
  assert.ok(g.every(x => x.status === 'OK'));
  assert.ok(byId(r, 'tienda-marca-vendix').every(x => x.status === 'OK'));
});

test('host cruzado: canonical a vendix.online en una tienda falla', async () => {
  const r = await storeRun(p => `<title>Tienda</title><link rel="canonical" href="https://vendix.online${p}">`);
  const g = byId(r, 'tienda-host-cruzado');
  assert.ok(g.every(x => x.status === 'FALLA'));
  assert.match(g[0].observed, /canonical → vendix\.online/);
});

test('host cruzado: og:url de otra tienda falla aunque el canonical sea propio', async () => {
  const r = await storeRun(p => `<title>Tienda</title><link rel="canonical" href="${STORE_X}${p}"><meta property="og:url" content="https://otra-tienda.vendix.online${p}">`);
  const x = byId(r, 'tienda-host-cruzado').find(y => y.check.startsWith('/catalog '));
  assert.equal(x.status, 'FALLA');
  assert.match(x.observed, /og:url → otra-tienda\.vendix\.online/);
});

test('tienda con la shell neutra: sin canonical ni metadatos de Vendix, pasa', async () => {
  const shell = fs.readFileSync(path.resolve(__dirname, '../../apps/frontend/src/index.html'), 'utf8');
  const r = await storeRun(() => shell.split(/<\/?head>/)[1]);
  for (const id of ['tienda-host-cruzado', 'tienda-marca-vendix']) {
    assert.equal(byId(r, id).length, 7, id);
    assert.ok(byId(r, id).every(x => x.status === 'OK'), id);
  }
});

test('tienda con la copia de marca de Vendix falla y dice qué metadatos trae', async () => {
  const { makeBrandShell } = require('../../apps/frontend/scripts/make-brand-shell.cjs');
  const shell = fs.readFileSync(path.resolve(__dirname, '../../apps/frontend/src/index.html'), 'utf8');
  const g = byId(await storeRun(() => makeBrandShell(shell).split(/<\/?head>/)[1]), 'tienda-marca-vendix');
  assert.equal(g.length, 7);
  assert.ok(g.every(x => x.status === 'FALLA'));
  for (const k of ['title', 'description', 'og:title', 'og:site_name', 'og:image', 'twitter:title', 'twitter:image'])
    assert.ok(g[0].observed.split(/: |, /).includes(k), k);
});

test('tienda: cada metadato de Vendix falla por separado, en cualquier orden de atributos', async () => {
  for (const [key, head] of [
    ['title', `<title>${MARKETING_TITLE}</title>`],
    ['og:title', '<title>T</title><meta content="Vendix — Tu negocio, simplificado" property="og:title">'],
    ['og:site_name', '<title>T</title><meta property="og:site_name" content="Vendix">'],
    ['twitter:image', "<title>T</title><meta name='twitter:image' content='https://vendix.online/og-image.png'>"],
  ]) {
    const g = byId(await storeRun(() => head), 'tienda-marca-vendix');
    assert.ok(g.every(x => x.status === 'FALLA' && x.observed === 'de Vendix: ' + key), key);
  }
});

test('tienda que menciona a Vendix en su propio texto no falla', async () => {
  const r = await storeRun(() => '<title>Repuestos Vendix Pasto</title><meta name="description" content="Tienda creada con Vendix">');
  assert.ok(byId(r, 'tienda-marca-vendix').every(x => x.status === 'OK'));
});

test('vendix.online con la shell de las tiendas falla solo en esa página', async () => {
  const neutral = `<html><head><title>${NEUTRAL_TITLE}</title></head><body></body></html>`;
  const g = byId(await exec(site({ [BASE + '/legal/terminos']: { status: 200, body: neutral } })), 'vendix-titulo-neutro');
  assert.equal(g.length, PAGES.length);
  assert.deepEqual(g.filter(x => x.status === 'FALLA').map(x => x.check.split(' ')[0]), ['/legal/terminos']);
});

test('host cruzado: en vendix.online no se evalúa', async () => {
  const r = await exec(site());
  assert.equal(byId(r, 'tienda-host-cruzado').length, 0);
  assert.equal(byId(r, 'tienda-marca-vendix').length, 0);
});
