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
  '/comparativas/software-pos-colombia': '/marketing/comparativas/software-pos-colombia/index.html',
  '/herramientas/calculadora-de-margen': '/marketing/herramientas/calculadora-de-margen/index.html',
};
// SEO-TECH-04 (resto): las guías publicadas, por prefijo. Una guía que no existe apunta a un
// objeto que no está en S3 y responde 404 (antes daba 200 con la shell).
const GUIDE_RE = /^\/guias\/[a-z0-9-]+$/;

function marketingObjectKey(host, uri, method = 'GET') {
  if (typeof host !== 'string' || typeof uri !== 'string') return null;
  if (!['GET', 'HEAD'].includes(method)) return null;
  if (!['vendix.online', 'www.vendix.online'].includes(host.toLowerCase())) return null;
  if (uri === '/') return '/marketing/index.html';
  if (Object.prototype.hasOwnProperty.call(PRERENDERED, uri)) return PRERENDERED[uri];
  return GUIDE_RE.test(uri) ? '/marketing' + uri + '/index.html' : null;
}

module.exports = { marketingObjectKey, PRERENDERED, GUIDE_RE };
