// Pruebas locales de la CloudFront Function, sin AWS: `node infra/cloudfront/spa-rewrite.test.cjs`.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = fs.readFileSync(path.join(__dirname, 'spa-rewrite.js'), 'utf8');
const handler = new Function(`${src}; return handler;`)();
const event = (uri, host, querystring = {}, method = 'GET') => ({
  request: { method, uri, querystring, headers: host ? { host: { value: host } } : {}, cookies: {} },
});
const result = (out) => (out.statusCode ? `${out.statusCode} ${out.headers.location.value}` : out.uri);

const cases = [
  ['/precios', 'vendix.online', {}, '301 https://vendix.online/pricing'],
  ['/precios/', 'vendix.online', {}, '301 https://vendix.online/pricing'],
  ['/precios', 'vendix.online', { utm_source: { value: 'x' } }, '301 https://vendix.online/pricing?utm_source=x'],
  ['/pricing', 'www.vendix.online', { a: { value: '1', multiValue: [{ value: '1' }, { value: '2' }] } }, '301 https://vendix.online/pricing?a=1&a=2'],
  ['/main-ABC.js', 'www.vendix.online', {}, '301 https://vendix.online/main-ABC.js'],
  // SEO-TECH-03 encendido en tiendas: /precios no es ruta de la tienda → 404 real.
  ['/precios', 'tienda-demo.vendix.online', {}, '/precios'],
  ['/precios', 'midominio.com', {}, '/precios'],
  ['/legal/privacidad', 'vendix.online', {}, '/marketing/shell.html'],
  ['/catalog/aceite-1.5l', 'tienda-demo.vendix.online', {}, '/index.html'],
  ['/main-ABC.js', 'vendix.online', {}, '/main-ABC.js'],
  ['/no-existe.js', 'vendix.online', {}, '/no-existe.js'],
  ['/.well-known/apple-app-site-association', 'www.vendix.online', {}, '/.well-known/apple-app-site-association'],
  ['/legal/privacidad', null, {}, '/index.html'],
  // www de dominio propio de tienda → apex (el backend solo conoce el apex; en www la tienda sale en blanco).
  ['/', 'www.mesura.beauty', {}, '301 https://mesura.beauty/'],
  ['/productos/labial-rojo', 'WWW.Mesura.Beauty', { utm_source: { value: 'ig' } }, '301 https://mesura.beauty/productos/labial-rojo?utm_source=ig'],
  ['/main-ABC.js', 'www.gorrerolicor.online', {}, '301 https://gorrerolicor.online/main-ABC.js'],
  ['/.well-known/acme-challenge/x', 'www.mesura.beauty', {}, '/.well-known/acme-challenge/x'],
  ['/', 'mesura.beauty', {}, '/index.html'],
  ['/', 'tienda.mesura.beauty', {}, '/index.html'],
  // Subdominios de vendix.online no se tocan (solo www.vendix.online, arriba).
  ['/', 'www.tienda.vendix.online', {}, '/index.html'],
  ['/', 'www.', {}, '/index.html'],
  // SEO-TECH-03: en vendix.online las rutas desconocidas no se reescriben (S3 da 404 con index.html de cuerpo).
  ['/ruta-que-no-existe-seo-smoke', 'vendix.online', {}, '/ruta-que-no-existe-seo-smoke'],
  ['/blog', 'vendix.online', {}, '/blog'],
  ['/pricingx', 'vendix.online', {}, '/pricingx'],
  ['/administrador', 'vendix.online', {}, '/administrador'],
  // SEO-TECH-02 (16-dic): /pricing y las 4 páginas comerciales también salen prerenderizadas (la query no cambia la URI).
  ['/pricing', 'vendix.online', { utm_source: { value: 'ig' } }, '/marketing/pricing/index.html'],
  ['/soluciones/software-pos', 'vendix.online', {}, '/marketing/soluciones/software-pos/index.html'],
  ['/sectores/restaurantes', 'vendix.online', {}, '/marketing/sectores/restaurantes/index.html'],
  ['/implementacion', 'vendix.online', {}, '/marketing/implementacion/index.html'],
  ['/migracion', 'vendix.online', {}, '/marketing/migracion/index.html'],
  // Solo en vendix.online: las tiendas y los dominios propios siguen con la shell neutra.
  ['/pricing', 'tienda-demo.vendix.online', {}, '/index.html'],
  // SEO-TECH-03: en tiendas, /sectores/restaurantes ya no es ruta conocida: 404 real, no la comercial.
  ['/sectores/restaurantes', 'mesura.beauty', {}, '/sectores/restaurantes'],
  // SEO-TECH-02: la portada comercial se sirve prerenderizada, también con UTM (la query no cambia la URI).
  ['/', 'vendix.online', {}, '/marketing/index.html'],
  ['/', 'vendix.online', { utm_source: { value: 'ig' } }, '/marketing/index.html'],
  ['/', 'VENDIX.ONLINE', {}, '/marketing/index.html'],
  ['/index.html', 'vendix.online', {}, '/index.html'],
  ['/ayuda', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  // SEO-OPS-33: piloto de talleres sin indexar; en una tienda no existe.
  ['/sectores/talleres-mecanicos', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/sectores/talleres-mecanicos', 'tienda-demo.vendix.online', {}, '/sectores/talleres-mecanicos'],
  ['/pqr/consultar/T-123', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/pqr/gracias/T-123', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/legal/cookies', 'vendix.online', {}, '/marketing/shell.html'],
  // SEO-TECH-04 (resto): las guías publicadas y la comparativa salen prerenderizadas; una guía
  // inexistente apunta a un objeto que no existe (S3 da 404). /guias y las tiendas no cambian; con barra
  // final, una página con HTML propio redirige (301) a su URL sin barra, y la guía inexistente acaba en 404.
  ['/guias/cierre-de-caja', 'vendix.online', {}, '/marketing/guias/cierre-de-caja/index.html'],
  ['/guias/no-existe', 'vendix.online', {}, '/marketing/guias/no-existe/index.html'],
  ['/comparativas/software-pos-colombia', 'vendix.online', {}, '/marketing/comparativas/software-pos-colombia/index.html'],
  ['/herramientas/calculadora-de-margen', 'vendix.online', {}, '/marketing/herramientas/calculadora-de-margen/index.html'],
  ['/herramientas/calculadora-de-margen/', 'vendix.online', {}, '301 https://vendix.online/herramientas/calculadora-de-margen'],
  ['/herramientas/calculadora-de-margen', 'tienda-demo.vendix.online', {}, '/herramientas/calculadora-de-margen'],
  ['/guias', 'vendix.online', {}, '/marketing/shell.html'],
  ['/guias/cierre-de-caja/', 'vendix.online', {}, '301 https://vendix.online/guias/cierre-de-caja'],
  ['/guias/no-existe/', 'vendix.online', {}, '301 https://vendix.online/guias/no-existe'],
  ['/guias/cierre-de-caja/', 'vendix.online', { utm_source: { value: 'gbp' } }, '301 https://vendix.online/guias/cierre-de-caja?utm_source=gbp'],
  ['/comparativas/software-pos-colombia/', 'vendix.online', {}, '301 https://vendix.online/comparativas/software-pos-colombia'],
  ['/pricing/', 'vendix.online', {}, '301 https://vendix.online/pricing'],
  ['/guias/', 'vendix.online', {}, '/marketing/shell.html'],
  ['/guias/a/b/', 'vendix.online', {}, '/marketing/shell.html'],
  ['/guias/cierre-de-caja/', 'tienda-demo.vendix.online', {}, '/guias/cierre-de-caja/'],
  ['/guias/a/b', 'vendix.online', {}, '/marketing/shell.html'],
  ['/guias/Cierre_De_Caja', 'vendix.online', {}, '/marketing/shell.html'],
  ['/guias/cierre-de-caja', 'tienda-demo.vendix.online', {}, '/guias/cierre-de-caja'],
  ['/auth/login', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/auth/verify-email', 'vendix.online', { token: { value: 'x' } }, '/marketing/shell-noindex.html'],
  ['/admin/dashboard', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/super-admin/dashboard', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/superadmin/dashboard', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/repartos/pool', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/onboarding', 'vendix.online', {}, '/marketing/shell-noindex.html'],
  ['/reset-password', 'vendix.online', { token: { value: 'x' } }, '/marketing/shell-noindex.html'],
  // Puente del signup de WhatsApp: ruta de la app (200, no 404) y sin indexar.
  ['/integraciones/whatsapp/conectar', 'vendix.online', { origin: { value: 'https://mitienda.com' }, nonce: { value: 'n' } }, '/marketing/shell-noindex.html'],
  // SEO-TECH-04 arriba: ayuda, PQR, auth y paneles reciben la shell con noindex en el HTML.
  // Los prefijos de tienda siguen reescribiéndose en cualquier host (enlaces con token).
  ['/pedido/0b6f5c1e', 'vendix.online', {}, '/index.html'],
  // En tiendas, con SEO-TECH-03 encendido, la ruta desconocida tampoco se reescribe (404 real).
  ['/ruta-que-no-existe-seo-smoke', 'tienda-demo.vendix.online', {}, '/ruta-que-no-existe-seo-smoke'],
  ['/ruta-que-no-existe-seo-smoke', 'mesura.beauty', {}, '/ruta-que-no-existe-seo-smoke'],
];

for (const [uri, host, qs, expected] of cases) {
  assert.strictEqual(result(handler(event(uri, host, qs))), expected, `${host}${uri}`);
}
console.log(`ok ${cases.length} casos`);

// SEO-TECH-02: solo GET/HEAD reciben el HTML comercial; otro método sigue con la shell neutra.
assert.strictEqual(result(handler(event('/', 'vendix.online', {}, 'HEAD'))), '/marketing/index.html');
assert.strictEqual(result(handler(event('/', 'vendix.online', {}, 'POST'))), '/index.html');
// Las tiendas nunca reciben la landing de Vendix.
for (const host of ['tienda-demo.vendix.online', 'mesura.beauty', 'vendix.online.evil.test']) {
  assert.notStrictEqual(result(handler(event('/', host))), '/marketing/index.html');
}
console.log('ok SEO-TECH-02 portada comercial');

// SEO-TECH-04: noindex en el HTML servido. Tiendas (subdominio y dominio propio): las rutas privadas
// o con token reciben /noindex/index.html; las indexables siguen con la shell normal.
const STORE_HOSTS = ['tienda-demo.vendix.online', 'mesura.beauty'];
const storeNoindex = ['/cart', '/cart/', '/checkout', '/account', '/account/orders/42', '/wishlist', '/pedido/0b6f5c1e', '/order/0b6f5c1e',
  '/factura/abc', '/preconsulta/abc', '/pagar/abc', '/fidelidad', '/fidelidad/abc', '/seguimiento-servicio/AbC_d-123', '/pre-registro/abc', '/calificar-estadia/abc',
  '/hotel/reserva/7', '/flujos/abc', '/flujos/seguimiento/abc', '/firmar/abc', '/estacion/abc', '/fila', '/fila/volver', '/book/12',
  '/pqr', '/pqr/consultar/T-1', '/reset-password', '/auth/login', '/admin/settings/general/venta', '/super-admin', '/repartos/pool', '/onboarding'];
const storeIndexable = ['/', '/catalog', '/catalog/aceite-1.5l', '/productos/labial-rojo', '/products/x', '/producto/x', '/novedades', '/new',
  '/ofertas', '/sale', '/cartas', '/hotel', '/cartera', '/accounting-tips', '/checkoutx', '/pqrs-info'];
for (const host of STORE_HOSTS) {
  for (const uri of storeNoindex) assert.strictEqual(result(handler(event(uri, host))), '/noindex/index.html', `${host}${uri} noindex`);
  for (const uri of storeIndexable) assert.notStrictEqual(result(handler(event(uri, host))), '/noindex/index.html', `${host}${uri} indexable`);
}
// En vendix.online las páginas comerciales indexables no reciben noindex; los archivos nunca.
for (const uri of ['/', '/pricing', '/legal/terminos', '/legal/privacidad', '/legal/cookies', '/soluciones/software-pos', '/sectores/restaurantes', '/implementacion', '/migracion', '/comparativas/software-pos-colombia', '/guias/cierre-de-caja', '/ayudax', '/authors'])
  assert.doesNotMatch(result(handler(event(uri, 'vendix.online'))), /noindex/, `vendix.online${uri}`);
for (const [uri, host] of [['/auth/app.js', 'vendix.online'], ['/cart/logo.png', 'mesura.beauty'], ['/.well-known/x', 'mesura.beauty']])
  assert.doesNotMatch(result(handler(event(uri, host))), /noindex/, `${host}${uri} archivo`);
// Solo GET/HEAD; un POST sigue con la shell de siempre. www sigue redirigiendo antes.
assert.strictEqual(result(handler(event('/auth/login', 'vendix.online', {}, 'HEAD'))), '/marketing/shell-noindex.html');
assert.strictEqual(result(handler(event('/auth/login', 'vendix.online', {}, 'POST'))), '/index.html');
assert.strictEqual(result(handler(event('/pricing', 'vendix.online', {}, 'HEAD'))), '/marketing/pricing/index.html');
assert.notStrictEqual(result(handler(event('/pricing', 'vendix.online', {}, 'POST'))), '/marketing/pricing/index.html');
assert.strictEqual(result(handler(event('/guias/cierre-de-caja', 'vendix.online', {}, 'HEAD'))), '/marketing/guias/cierre-de-caja/index.html');
assert.notStrictEqual(result(handler(event('/guias/cierre-de-caja', 'vendix.online', {}, 'POST'))), '/marketing/guias/cierre-de-caja/index.html');
assert.strictEqual(result(handler(event('/cart', 'www.mesura.beauty'))), '301 https://mesura.beauty/cart');
console.log('ok SEO-TECH-04 noindex en el HTML servido');

// La marca Vendix en la vista previa es solo de vendix.online: ninguna tienda recibe una shell de marca,
// y ninguna página de la app en vendix.online se queda con la neutra («Tienda en línea»).
for (const host of [...STORE_HOSTS, 'www.tienda.vendix.online', 'vendix.online.evil.test'])
  for (const uri of [...storeNoindex, ...storeIndexable, '/legal/terminos', '/pricing', '/guias/cierre-de-caja', '/ayuda'])
    assert.doesNotMatch(result(handler(event(uri, host))), /^\/marketing\//, `${host}${uri} sin marca Vendix`);
for (const uri of ['/legal/terminos', '/legal/privacidad', '/legal/cookies', '/ayuda', '/ayuda/', '/pqr', '/pqr/consultar', '/auth/login', '/auth/register',
  '/onboarding', '/admin/dashboard', '/repartos/pool', '/guias/', '/guias/a/b/'])
  for (const method of ['GET', 'HEAD'])
    assert.match(result(handler(event(uri, 'vendix.online', {}, method))), /^\/marketing\/shell(-noindex)?\.html$/, `vendix.online${uri} con marca`);
console.log('ok marca Vendix en las páginas de vendix.online sin HTML propio');

// QUI-1332: el archivo de versión y la shell con la que se compara pasan sin cambios en todos los hosts;
// si no, las apps abiertas recibirían HTML (o la portada comercial) y nunca sabrían de una versión nueva.
for (const host of ['vendix.online', ...STORE_HOSTS]) {
  assert.strictEqual(result(handler(event('/app-version.json', host))), '/app-version.json', `${host} versión`);
  assert.strictEqual(result(handler(event('/index.html', host))), '/index.html', `${host} shell`);
}
console.log('ok QUI-1332 app-version.json');

// CloudFront Functions acepta como máximo 10 KB de código.
assert.ok(Buffer.byteLength(src) <= 10240, `spa-rewrite.js pesa ${Buffer.byteLength(src)} bytes (máximo 10240)`);
console.log(`ok tamaño ${Buffer.byteLength(src)} / 10240 bytes`);

// SEO-TECH-03 en tiendas: encendido (decisión de Rafa); una ruta desconocida no se reescribe (arriba).
// Encendido: la ruta desconocida no se reescribe (S3 → 404 con index.html de cuerpo) y las de la app sí.
assert.ok(/var STORE_UNKNOWN_404 = (true|false);/.test(src), 'STORE_UNKNOWN_404 debe ser true o false literal');
const handlerOn = new Function(`${src.replace(/var STORE_UNKNOWN_404 = (true|false);/, 'var STORE_UNKNOWN_404 = true;')}; return handler;`)();
const on = (uri, host) => result(handlerOn(event(uri, host)));
for (const host of STORE_HOSTS) {
  for (const uri of ['/ruta-que-no-existe-seo-smoke', '/blog', '/catalogo', '/productosx', '/wp-admin', '/administrador'])
    assert.strictEqual(on(uri, host), uri, `${host}${uri} encendido: 404`);
  for (const uri of ['/', '/catalog', '/catalog/aceite-1.5l', '/productos/labial-rojo', '/products/x', '/producto/x', '/novedades', '/new',
    '/ofertas', '/sale', '/cartas', '/hotel', '/pricing', '/legal/privacidad'])
    assert.strictEqual(on(uri, host), '/index.html', `${host}${uri} encendido: app`);
  for (const uri of storeNoindex) assert.strictEqual(on(uri, host), '/noindex/index.html', `${host}${uri} encendido: noindex`);
  // Archivos: nunca se tocan.
  assert.strictEqual(on('/main-ABC.js', host), '/main-ABC.js');
}
// vendix.online no cambia con el interruptor.
assert.strictEqual(on('/ruta-que-no-existe-seo-smoke', 'vendix.online'), '/ruta-que-no-existe-seo-smoke');
assert.strictEqual(on('/', 'vendix.online'), '/marketing/index.html');
assert.strictEqual(on('/pricing', 'vendix.online'), '/marketing/pricing/index.html');
console.log('ok SEO-TECH-03 rutas desconocidas en tiendas (interruptor)');
