// SEO-TECH-03: vigila que STORE_SEGMENTS de spa-rewrite.js cubra todas las rutas de Angular que
// sirven las tiendas (subdominios y dominios propios). Si alguien agrega una ruta de primer nivel
// y no la suma a la lista, esta prueba falla: con STORE_UNKNOWN_404 encendido esa ruta daría 404.
// Sin dependencias: `node infra/cloudfront/store-routes-drift.test.cjs`.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const src = read('infra/cloudfront/spa-rewrite.js');
const listMatch = src.match(/var STORE_SEGMENTS = \{([\s\S]*?)\};/);
assert.ok(listMatch, 'no se encontró STORE_SEGMENTS en spa-rewrite.js');
const allowed = new Set([...listMatch[1].matchAll(/'([^']+)'\s*:/g)].map((m) => m[1]));

const firstSegment = (p) => p.replace(/^\/+/, '').split('/')[0];
const isRoutable = (seg) => seg !== '' && seg !== '**' && !seg.startsWith(':');

// 1) Rutas públicas de tienda: todas cuelgan de path '' (layout), así que cada path es de primer nivel.
const PUBLIC_STORE_FILES = [
  'store_ecommerce', 'store_landing', 'store_home', 'store_booking',
  'store_product_page', 'store_service_page', 'org_landing', 'default',
].map((n) => `apps/frontend/src/app/routes/public/${n}.public.routes.ts`);

// 2) Rutas privadas: solo cuentan las de primer nivel (4 espacios de sangría en el arreglo exportado).
const PRIVATE_FILES = [
  'store_admin', 'org_admin', 'super_admin', 'api_partner', 'store_delivery', 'ecommerce',
].map((n) => `apps/frontend/src/app/routes/private/${n}.routes.ts`);

// 3) Rutas que monta el RouteManager en cualquier host y las páginas de precios de org_landing.
const EXTRA_FILES = ['apps/frontend/src/app/public/pricing/pricing.routes.ts'];

const found = new Map(); // segmento → archivo
const add = (seg, file) => { if (isRoutable(seg) && !found.has(seg)) found.set(seg, file); };

for (const file of [...PUBLIC_STORE_FILES, ...EXTRA_FILES]) {
  for (const m of read(file).matchAll(/path:\s*'([^']*)'/g)) add(firstSegment(m[1]), file);
}
for (const file of PRIVATE_FILES) {
  for (const m of read(file).matchAll(/^ {4}path:\s*'([^']*)'/gm)) add(firstSegment(m[1]), file);
}
const routeManager = read('apps/frontend/src/app/core/services/route-manager.service.ts');
assert.ok(/path:\s*'auth'/.test(routeManager), "el RouteManager ya no monta 'auth': revisar la prueba");
add('auth', 'route-manager.service.ts');
const bridge = read('apps/frontend/src/app/public/whatsapp-signup-bridge/whatsapp-signup-bridge.routes.ts');
const bridgePath = read('apps/frontend/src/app/private/modules/store/integrations/channels/whatsapp-signup-bridge.ts')
  .match(/WHATSAPP_SIGNUP_BRIDGE_PATH\s*=\s*'([^']+)'/);
assert.ok(/WHATSAPP_SIGNUP_BRIDGE_PATH/.test(bridge) && bridgePath, 'no se encontró la ruta del puente de WhatsApp');
add(firstSegment(bridgePath[1]), 'whatsapp-signup-bridge');

const missing = [...found].filter(([seg]) => !allowed.has(seg));
assert.deepStrictEqual(
  missing,
  [],
  'Rutas de Angular que faltan en STORE_SEGMENTS (infra/cloudfront/spa-rewrite.js):\n' +
    missing.map(([seg, file]) => `  - ${seg}  (${file})`).join('\n'),
);
console.log(`ok ${found.size} segmentos de Angular cubiertos por STORE_SEGMENTS (${allowed.size} en la lista)`);
