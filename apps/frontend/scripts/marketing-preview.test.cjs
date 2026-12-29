'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { marketingObjectKey, PRERENDERED, GUIDE_RE } = require('./marketing-host-selector.cjs');
const root = path.resolve(__dirname, '..');
// SEO-TECH-04 (resto): guías publicadas, leídas de su única fuente (PUBLISHED_SECTOR_GUIDES).
const guidesCfg = fs.readFileSync(path.join(root, 'src/app/public/landing/guides/sector-guides.config.ts'), 'utf8');
const PUBLISHED_GUIDES = [...(guidesCfg.match(/PUBLISHED_SECTOR_GUIDES: readonly string\[\] = \[([^\]]*)\]/) || [, ''])[1].matchAll(/'([^']+)'/g)].map((m) => '/guias/' + m[1]);
test('core root GET and HEAD select a separate object (same key as infra/cloudfront/spa-rewrite.js)', () => {
  for (const host of ['vendix.online', 'www.vendix.online', 'VENDIX.ONLINE'])
    for (const method of ['GET', 'HEAD']) assert.equal(marketingObjectKey(host, '/', method), '/marketing/index.html');
});
test('SEO-TECH-02: /pricing and the 4 commercial pages select their prerendered object only on vendix.online', () => {
  for (const [uri, key] of Object.entries(PRERENDERED)) {
    assert.equal(key, '/marketing' + uri + '/index.html');
    for (const method of ['GET', 'HEAD']) assert.equal(marketingObjectKey('vendix.online', uri, method), key);
    assert.equal(marketingObjectKey('vendix.online', uri, 'POST'), null);
    for (const host of ['tienda.vendix.online', 'mesura.beauty']) assert.equal(marketingObjectKey(host, uri), null);
    assert.equal(marketingObjectKey('vendix.online', uri + '/'), null);
  }
  // La CloudFront Function usa la misma lista (infra/cloudfront/spa-rewrite.js).
  const fn = fs.readFileSync(path.join(root, '../../infra/cloudfront/spa-rewrite.js'), 'utf8');
  const keys = [...(fn.match(/var MARKETING_PRERENDERED = \{([^}]*)\}/) || [, ''])[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(keys.sort(), Object.keys(PRERENDERED).sort());
  // Y el build comercial prerenderiza exactamente esas rutas más la portada.
  const routes = fs.readFileSync(path.join(root, 'prerender-routes.marketing.txt'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  assert.ok(PUBLISHED_GUIDES.length >= 1, 'hay guías publicadas');
  assert.deepEqual(routes.sort(), ['/', ...Object.keys(PRERENDERED), ...PUBLISHED_GUIDES].sort());
  // Y el router del prerender (MARKETING_PRERENDERED_PATHS) usa las mismas rutas. El deploy y el check
  // leen prerender-routes.marketing.txt directamente.
  const routesSrc = fs.readFileSync(path.join(root, 'src/app/routes/public/vendix_landing.public.routes.ts'), 'utf8');
  const block = (routesSrc.match(/MARKETING_PRERENDERED_PATHS: readonly string\[\] = \[([\s\S]*?)\n\];/) || [, ''])[1];
  const paths = [...block.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => '/' + m[1]);
  assert.deepEqual(paths.sort(), Object.keys(PRERENDERED).sort());
  assert.match(block, /\.\.\.PUBLISHED_SECTOR_GUIDES\.map\(\(key\) => `guias\/\$\{key\}`\)/, 'las guías salen de PUBLISHED_SECTOR_GUIDES');
});

test('SEO-TECH-02: the prerendered pages exist in production (switches on)', () => {
  // Las páginas de sector, /soluciones, /migracion e /implementacion solo existen con su interruptor.
  // Si alguien lo apaga, el prerender y CloudFront no pueden seguir sirviéndolas: hay que quitarlas antes
  // de prerender-routes.marketing.txt, spa-rewrite.js (MARKETING_PRERENDERED), marketing-host-selector.cjs
  // y MARKETING_PRERENDERED_PATHS. Esta prueba falla para que no se olvide.
  const env = fs.readFileSync(path.join(root, 'src/environments/environment.ts'), 'utf8');
  for (const flag of ['sectorPagesEnabled', 'implementationPageEnabled', 'comparisonPageEnabled', 'marginCalculatorEnabled']) {
    assert.match(env, new RegExp(`${flag}:\\s*true`), `${flag} is on while its pages are prerendered`);
  }
});
test('SEO-TECH-04: las guías publicadas (y cualquier slug válido) eligen su objeto prerenderizado solo en vendix.online', () => {
  for (const uri of [...PUBLISHED_GUIDES, '/guias/no-existe']) {
    assert.ok(GUIDE_RE.test(uri), uri);
    for (const method of ['GET', 'HEAD']) assert.equal(marketingObjectKey('vendix.online', uri, method), '/marketing' + uri + '/index.html');
    assert.equal(marketingObjectKey('vendix.online', uri, 'POST'), null);
    for (const host of ['tienda.vendix.online', 'mesura.beauty']) assert.equal(marketingObjectKey(host, uri), null);
  }
  for (const uri of ['/guias', '/guias/', '/guias/cierre-de-caja/', '/guias/a/b', '/guias/Cierre_De_Caja', '/guias/x?y'])
    assert.equal(marketingObjectKey('vendix.online', uri), null, uri);
  // La función de CloudFront usa la misma expresión.
  const fn = fs.readFileSync(path.join(root, '../../infra/cloudfront/spa-rewrite.js'), 'utf8');
  assert.ok(fn.includes('var GUIDE_RE = ' + String(GUIDE_RE) + ';') && fn.includes('GUIDE_RE.test(uri)'), 'spa-rewrite.js usa la misma regla de guías');
});
test('tenants, custom domains, ports and misleading suffixes fail closed', () => {
  for (const host of ['', null, 'tienda.vendix.online', 'vendix.online.evil.test', 'evilvendix.online', 'roma.example', 'vendix.online:443', 'vendix.online.', ' vendix.online'])
    assert.equal(marketingObjectKey(host, '/'), null);
});
test('auth, admin, assets, encoded and unknown paths preserve existing routing', () => {
  for (const uri of ['/auth/login', '/admin', '/super-admin', '/api', '/index.html', '/guias', '/legal/terminos', '//', '/%2f', '/?utm_source=test', null])
    assert.equal(marketingObjectKey('vendix.online', uri), null);
  assert.equal(marketingObjectKey('vendix.online', '/', 'POST'), null);
});
test('alternating hosts never shares marketing and tenant keys', () => {
  for (let i = 0; i < 100; i++) {
    assert.equal(marketingObjectKey('vendix.online', '/'), '/marketing/index.html');
    assert.equal(marketingObjectKey('tenant.vendix.online', '/'), null);
  }
});
test('production keeps its neutral server entry and preview is opt-in', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'angular.json'), 'utf8'));
  const build = config.projects.vendix.architect.build;
  assert.equal(build.configurations.production.server, 'src/main.server.ts');
  assert.equal(build.configurations['marketing-preview'].server, 'src/main.marketing-preview.server.ts');
  assert.notEqual(build.configurations['marketing-preview'].outputPath, build.configurations.production.outputPath);
  const html = fs.readFileSync(path.join(root, 'src/index.marketing-preview.html'), 'utf8');
  assert.match(html, /<meta name="robots" content="index, follow"/);
  assert.doesNotMatch(html, /noindex/);
  assert.match(html, /<link rel="canonical" href="https:\/\/vendix\.online\/"/);
  // SEO-TECH-11: el HTML comercial se hidrata; main.ts elige el arranque comercial por este marcador.
  assert.match(html, /<app-root data-marketing-prerender>/);
  assert.doesNotMatch(html, /ngSkipHydration/);
  const neutralSrc = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
  assert.doesNotMatch(neutralSrc, /data-marketing-prerender/, 'el index.html compartido nunca elige el arranque comercial');
  assert.doesNotMatch(html, /vendix-prerender-hidden/);
  // SEO-TECH-11: la fuente de la landing se pide desde el head con la misma URL del @import del componente.
  const scss = fs.readFileSync(path.join(root, 'src/app/public/landing/vendix-landing/vendix-landing.component.scss'), 'utf8');
  const fontUrl = (scss.match(/@import url\('([^']+)'\)/) || [])[1];
  assert.ok(fontUrl, 'vendix-landing.component.scss importa su fuente');
  const headLinks = html.split('</head>')[0];
  assert.ok(headLinks.includes('<link rel="stylesheet" href="' + fontUrl + '"'), 'el head pide la misma fuente que el componente');
  assert.match(headLinks, /<link rel="preconnect" href="https:\/\/fonts\.gstatic\.com" crossorigin/);
});

const ts = require('typescript');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(root, 'src/marketing-preview-plans.ts'), 'utf8');
const transpiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const sandbox = { exports: {}, AbortSignal, fetch: globalThis.fetch };
vm.runInNewContext(transpiled, sandbox);
const loadPlans = sandbox.exports.loadMarketingPreviewPlans;
test('plans resolve before bootstrap, with timeout and no credentials', async () => {
  let observed;
  const payload = { success: true, data: [{ id: 1, name: 'Public plan', price: 69900 }] };
  const result = await loadPlans('https://public.example/api', async (url, options) => {
    observed = { url, options };
    return { ok: true, json: async () => payload };
  });
  assert.equal(result, payload);
  assert.equal(observed.url, 'https://public.example/api/public/plans');
  assert.equal(observed.options.headers.Accept, 'application/json');
  assert.ok(observed.options.signal);
  assert.equal(observed.options.credentials, undefined);
});
test('network, HTTP, JSON and empty or malformed plans reject instead of serializing fallback', async () => {
  for (const payload of [null, {}, {success: false, data: [{}]}, {success: true, data: []}, {success: true, data: [null]}, {success: true, data: ['injected']}]) {
    await assert.rejects(loadPlans('https://public.example/api', async () => ({ ok: true, json: async () => payload })));
  }
  await assert.rejects(loadPlans('https://public.example/api', async () => ({ ok: false })));
  await assert.rejects(loadPlans('https://public.example/api', async () => { throw new Error('timeout'); }));
  await assert.rejects(loadPlans('https://public.example/api', async () => ({ ok: true, json: async () => { throw new Error('invalid JSON'); } })));
});
