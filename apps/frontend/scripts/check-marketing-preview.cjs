'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'dist/marketing-preview/browser/index.html'), 'utf8');
assert.match(html, /<h1[\s>]/i, 'Preview must contain an H1 in initial HTML');
assert.match(html, /<app-vendix-landing[\s>]/i, 'Reuse the real landing component');
assert.match(html, /<meta name="robots" content="index, follow"/, 'Marketing HTML is indexable (SEO-TECH-02)');
assert.doesNotMatch(html, /noindex/, 'Marketing HTML must not carry noindex');
assert.match(html, /<link rel="canonical" href="https:\/\/vendix\.online\/"/, 'Marketing HTML declares its canonical');
assert.match(html, /property="og:title"/, 'Marketing HTML carries Open Graph');
assert.equal((html.match(/<h1[\s>]/gi) || []).length, 1, 'Exactly one H1 in initial HTML');
// SEO-TECH-11: el navegador hidrata este HTML con el arranque comercial (mismo árbol que el prerender).
assert.doesNotMatch(html, /ngSkipHydration/i, 'Marketing HTML hydrates: no ngSkipHydration');
assert.match(html, /<app-root[^>]*\bdata-marketing-prerender\b/i, 'Marketing HTML carries the commercial-entry marker');
assert.match(html, /\bngh="/, 'Marketing HTML carries hydration annotations');
const ngState = html.match(/<script[^>]*id="ng-state"[^>]*>([\s\S]*?)<\/script>/i);
assert.ok(ngState && ngState[1].includes('vendix.marketing.plans'), 'Plans travel in ng-state (TransferState) for the first client render');
assert.doesNotMatch(html, /<app-sector-guides[\s>]/i, 'Guides stay unpublished');
// Consulta de marca «vendix»: Organization + sameAs en el HTML servido, sin esperar al JS.
const jsonLd = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
assert.equal(jsonLd.length, 1, 'Marketing HTML carries exactly one JSON-LD block');
assert.match(jsonLd[0][0], /id="vendix-jsonld"/, 'JSON-LD keeps the id the browser upserts');
const graph = JSON.parse(jsonLd[0][1])['@graph'];
const org = graph.find((n) => n['@type'] === 'Organization');
assert.ok(org && org.name === 'Vendix' && org['@id'] === 'https://vendix.online/#organization', 'JSON-LD declares the Vendix Organization');
assert.ok(Array.isArray(org.sameAs) && org.sameAs.length > 0, 'Organization lists its official profiles (sameAs)');
assert.ok(graph.some((n) => n['@type'] === 'WebSite' && n.name === 'Vendix'), 'JSON-LD declares the WebSite name');
const links = html.match(/<a\b[^>]*href=/gi) || [];
assert.ok(links.length >= 3, 'Initial HTML needs navigable links');
// SEO-TECH-02: /pricing y las 4 páginas comerciales también salen prerenderizadas, cada una
// con su H1, su canonical, index y OG. CloudFront las sirve desde marketing/<ruta>/index.html.
// Una sola lista: la del prerender (las demás copias las compara marketing-preview.test.cjs).
const PAGES = fs.readFileSync(path.join(root, 'prerender-routes.marketing.txt'), 'utf8')
  .split('\n').map((l) => l.trim()).filter((l) => l && l !== '/').map((l) => l.replace(/^\//, ''));
assert.ok(PAGES.length >= 1, 'prerender-routes.marketing.txt lists the commercial pages');
// Planes con los que se prerenderizó (ng-state de la portada): /pricing debe ofrecer uno por plan con ciclo y precio.
const unescapeNgState = (t) => t.replace(/&a;/g, '&').replace(/&l;/g, '<').replace(/&g;/g, '>').replace(/&s;/g, "'").replace(/&q;/g, '"');
const statePlans = (() => {
  const st = html.match(/<script[^>]*id="ng-state"[^>]*>([\s\S]*?)<\/script>/i);
  if (!st) return [];
  let state;
  try { state = JSON.parse(st[1]); } catch { state = JSON.parse(unescapeNgState(st[1])); }
  const data = state['vendix.marketing.plans'];
  return data && Array.isArray(data.data) ? data.data : [];
})();
const CYCLES = ['monthly', 'quarterly', 'semiannual', 'lifetime', 'annual', 'yearly'];
const expectedOffers = statePlans.filter((p) => CYCLES.includes(p.billing_cycle) && Number.isFinite(Number(p.base_price)) && !!p.currency).length;
assert.ok(expectedOffers >= 1, 'The prerendered plans include at least one priced plan');
const homeTitle = (html.match(/<title>([^<]*)<\/title>/i) || [])[1];
for (const page of PAGES) {
  const file = path.join(root, 'dist/marketing-preview/browser', page, 'index.html');
  assert.ok(fs.existsSync(file), `/${page} is prerendered`);
  const doc = fs.readFileSync(file, 'utf8');
  assert.equal((doc.match(/<h1[\s>]/gi) || []).length, 1, `/${page}: exactly one H1`);
  assert.match(doc, new RegExp(`<link rel="canonical" href="https://vendix\\.online/${page.replace(/\//g, '\\/')}"`), `/${page}: own canonical`);
  assert.match(doc, /<meta name="robots" content="index, follow"/, `/${page}: indexable`);
  assert.doesNotMatch(doc, /noindex/, `/${page}: no noindex`);
  assert.match(doc, new RegExp(`property="og:url" content="https://vendix\\.online/${page.replace(/\//g, '\\/')}"`), `/${page}: own og:url`);
  const title = (doc.match(/<title>([^<]*)<\/title>/i) || [])[1];
  assert.ok(title && title !== homeTitle, `/${page}: own title`);
  assert.ok((doc.match(/<a\b[^>]*href=/gi) || []).length >= 3, `/${page}: navigable links`);
  assert.doesNotMatch(doc, /<app-vendix-landing[\s>]/i, `/${page}: renders its own page, not the home`);
  if (page.startsWith('guias/')) {
    const blocks = [...doc.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.equal(blocks.length, 1, `/${page}: exactly one JSON-LD block`);
    const article = JSON.parse(blocks[0][1]);
    assert.equal(article['@type'], 'Article', `/${page}: JSON-LD is an Article`);
    assert.equal(article.url, `https://vendix.online/${page}`, `/${page}: JSON-LD describes this guide`);
    assert.equal(article.image, 'https://vendix.online/og-image.png', `/${page}: JSON-LD carries the brand image`);
    for (const role of ['author', 'publisher'])
      assert.ok(article[role]['@id'] === org['@id'] && article[role].name === org.name, `/${page}: ${role} is the Organization of the home`);
  }
  if (page === 'pricing') {
    const offers = doc.match(/<script[^>]*id="vendix-pricing-offers"[^>]*>([\s\S]*?)<\/script>/i);
    assert.ok(offers, '/pricing carries the offers JSON-LD in the served HTML');
    const ld = JSON.parse(offers[1]);
    assert.equal(ld.offers.length, expectedOffers, `/pricing JSON-LD lists one Offer per priced plan (${expectedOffers})`);
    assert.ok(ld.offers.every((o) => o['@type'] === 'Offer' && o.price && o.priceCurrency), '/pricing offers carry price and currency');
  }
}
const neutral = fs.readFileSync(path.join(root, 'dist/vendix/browser/index.html'), 'utf8');
assert.doesNotMatch(neutral, /<app-vendix-landing[\s>]/i, 'Shared production root must remain neutral');
assert.doesNotMatch(neutral, /application\/ld\+json/i, 'Shared shell (also served to tenants) carries no Vendix JSON-LD');
assert.doesNotMatch(neutral, /data-marketing-prerender/i, 'Shared shell never selects the commercial entry');
// SEO-TECH-04 (resto): la shell compartida es neutra (la reciben todas las tiendas): ni título ni OG de Vendix.
assert.match(neutral, /<title>Tienda en línea<\/title>/, 'Shared shell has a neutral title');
assert.doesNotMatch(neutral, /<meta[^>]+(property="og:|name="twitter:|name="description")/i, 'Shared shell carries no description, Open Graph or Twitter');
const guidePages = PAGES.filter((p) => p.startsWith('guias/'));
assert.ok(guidePages.length >= 1, 'Published guides are prerendered (SEO-TECH-04)');
console.log('Marketing HTML (home + ' + PAGES.length + ' pages, ' + guidePages.length + ' guides) is indexable; home is hydratable (marker, ngh, plans in ng-state) with one H1, canonical, OG, Vendix JSON-LD and links; shared shell remains neutral.');
