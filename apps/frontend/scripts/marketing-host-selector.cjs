'use strict';

// Reference selector for the marketing object key. SEO-TECH-02: the same rule
// lives in infra/cloudfront/spa-rewrite.js (MARKETING_ROOT_OBJECT), which is the
// one attached to CloudFront. Keep both in sync.
// SEO-TECH-02 (16-dic-2026): páginas comerciales prerenderizadas además de la portada.
const PRERENDERED = {
  '/pricing': '/marketing/pricing/index.html',
  '/soluciones/software-pos': '/marketing/soluciones/software-pos/index.html',
  '/sectores/restaurantes': '/marketing/sectores/restaurantes/index.html',
  '/implementacion': '/marketing/implementacion/index.html',
  '/migracion': '/marketing/migracion/index.html',
};

function marketingObjectKey(host, uri, method = 'GET') {
  if (typeof host !== 'string' || typeof uri !== 'string') return null;
  if (!['GET', 'HEAD'].includes(method)) return null;
  if (!['vendix.online', 'www.vendix.online'].includes(host.toLowerCase())) return null;
  if (uri === '/') return '/marketing/index.html';
  return Object.prototype.hasOwnProperty.call(PRERENDERED, uri) ? PRERENDERED[uri] : null;
}

module.exports = { marketingObjectKey, PRERENDERED };
