// CloudFront Function (viewer-request) para el comportamiento por defecto (*)
// de la distribución del frontend (origen S3 en modo sitio web).
//
// Problema: S3 website responde 404 (con index.html como cuerpo) en las rutas
// de Angular como /legal/privacidad. Los usuarios no lo notan, pero Meta,
// Google y cualquier robot ven un 404.
//
// Solución: pedir /index.html (existe y responde 200) cuando:
//  1. la ruta empieza por un prefijo público de Angular cuyo último segmento
//     es un slug o token (puede traer punto en datos viejos, p. ej. un slug
//     "aceite-1.5l"); o
//  2. el último segmento NO tiene extensión de archivo.
// Las rutas con extensión (.js, .css, .png, ...) fuera de esos prefijos pasan
// sin cambios, así un archivo que falte sigue dando 404. /.well-known/ nunca
// se reescribe.
//
// Como corre en viewer-request (antes de la caché), todas las rutas
// reescritas comparten la entrada de caché de /index.html.
// Redirecciones 301 (la función corre en las dos distribuciones: vendix.online
// y la de dominios propios de las tiendas):
//  - www.vendix.online → vendix.online (decisión del 22-oct: apex sin www).
//  - alias de páginas comerciales → URL canónica (SEO-TECH-14), solo en vendix.online.
//  - www.<dominio propio> → <dominio propio>: el backend solo registra el apex,
//    así que en www la tienda no resuelve y sale en blanco. Los subdominios de
//    vendix.online (www.tienda.vendix.online) no se tocan.
// El path y la query se conservan.
var MARKETING_HOST = 'vendix.online';
var MARKETING_ORIGIN = 'https://vendix.online';
var MARKETING_ALIASES = {
  '/precios': '/pricing',
  '/precios/': '/pricing'
};

function queryString(qs) {
  var parts = [];
  for (var key in qs) {
    var entry = qs[key];
    var values = entry.multiValue ? entry.multiValue : [entry];
    for (var i = 0; i < values.length; i++) {
      var value = values[i].value;
      parts.push(value === '' ? key : key + '=' + value);
    }
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function endsWith(value, suffix) {
  return value.length >= suffix.length && value.substring(value.length - suffix.length) === suffix;
}

function redirect(location) {
  return {
    statusCode: 301,
    statusDescription: 'Moved Permanently',
    headers: {
      location: { value: location },
      'cache-control': { value: 'max-age=3600' }
    }
  };
}

// SEO-TECH-03 (aprobado por Adel el 5-nov): en vendix.online, una ruta sin
// extensión que no es de la app NO se reescribe a /index.html. S3 responde 404
// con index.html como cuerpo (documento de error), así que el visitante ve la
// página «no encontrada» de Angular y los buscadores reciben un 404 real en vez
// de un soft 404. Al crear una página comercial nueva hay que agregarla aquí
// (y a scripts/seo/seo-smoke.cjs), o responderá 404.
var MARKETING_PAGES = {
  '/': true,
  '/index.html': true,
  '/pricing': true,
  '/ayuda': true,
  '/pqr': true,
  '/legal/terminos': true,
  '/legal/privacidad': true,
  '/legal/cookies': true,
  // Páginas comerciales aprobadas el 2026-11-17 (SEO-OPS-15, 17, 19 y 20).
  '/soluciones/software-pos': true,
  '/sectores/restaurantes': true,
  '/implementacion': true,
  '/migracion': true,
  // Comparativa aprobada el 2026-12-03 (SEO-OPS-30).
  '/comparativas/software-pos-colombia': true,
  '/herramientas/calculadora-de-margen': true
};

// SEO-TECH-02 (aprobado por Adel el 10-nov): la portada de vendix.online se
// sirve con su HTML comercial prerenderizado (texto, H1, enlaces, canonical y
// OG en la respuesta HTTP). El objeto lo sube deploy-s3.yml desde el build
// marketing-preview. Solo GET/HEAD de vendix.online/; las tiendas y los
// dominios propios siguen con el index.html neutro. Debe coincidir con
// apps/frontend/scripts/marketing-host-selector.cjs.
var MARKETING_ROOT_OBJECT = '/marketing/index.html';

// SEO-TECH-02/04: en /marketing<ruta>/index.html (prerender-routes.marketing.txt) + guías por prefijo.
var GUIDE_RE = /^\/guias\/[a-z0-9-]+$/;
var MARKETING_PRERENDERED = { '/pricing': 1, '/soluciones/software-pos': 1, '/sectores/restaurantes': 1, '/implementacion': 1, '/migracion': 1, '/comparativas/software-pos-colombia': 1, '/herramientas/calculadora-de-margen': 1 };

// SEO-TECH-04: las rutas que no deben indexarse reciben una copia de la shell con
// <meta name="robots" content="noindex, follow"> en el HTML servido (la sube
// deploy-s3.yml como /noindex/index.html). Así el noindex no depende de que el
// buscador ejecute JavaScript. Es la misma app: solo cambia esa etiqueta.
// En vendix.online: ayuda, PQR, autenticación y paneles privados. En las tiendas
// (subdominios y dominios propios): carrito, checkout, cuenta, enlaces con token,
// PQR y paneles. Portada, catálogo, productos, novedades, ofertas y cartas no
// están aquí: siguen indexables. Solo GET/HEAD.
var NOINDEX_OBJECT = '/noindex/index.html';
// Las mismas shells con la marca Vendix en la vista previa (título, descripción, OG): lo que
// vendix.online sirve sin HTML propio (legales, ayuda, PQR, auth, paneles). Nunca a una tienda.
var BRAND_OBJECT = '/marketing/shell.html';
var BRAND_NOINDEX_OBJECT = '/marketing/shell-noindex.html';
var MARKETING_NOINDEX_PREFIXES = [
  '/ayuda',
  '/pqr',
  '/auth',
  '/admin',
  '/super-admin',
  '/superadmin',
  '/repartos',
  '/onboarding',
  '/reset-password',
  '/authenticate',
  // Puente del signup de WhatsApp: Meta solo responde en vendix.online.
  '/integraciones'
];
// Todos los prefijos de la app en vendix.online: los noindex y las guías.
var MARKETING_PREFIXES = MARKETING_NOINDEX_PREFIXES.concat('/guias');
var STORE_NOINDEX_PREFIXES = [
  '/cart',
  '/wishlist',
  '/checkout',
  '/account',
  '/pedido',
  '/order',
  '/factura',
  '/preconsulta',
  '/pagar',
  '/fidelidad',
  '/seguimiento-servicio',
  '/pre-registro',
  '/calificar-estadia',
  '/hotel/reserva',
  '/flujos',
  '/firmar',
  '/estacion',
  '/fila',
  '/book',
  '/pqr',
  '/reset-password',
  '/auth',
  '/admin',
  '/super-admin',
  '/superadmin',
  '/repartos',
  '/onboarding'
];

function matchesPrefix(uri, prefixes) {
  var path = uri.length > 1 && endsWith(uri, '/') ? uri.substring(0, uri.length - 1) : uri;
  for (var i = 0; i < prefixes.length; i++) {
    var prefix = prefixes[i];
    if (path === prefix || path.indexOf(prefix + '/') === 0) {
      return true;
    }
  }
  return false;
}

function isMarketingAppRoute(uri) {
  var path = uri.length > 1 && endsWith(uri, '/') ? uri.substring(0, uri.length - 1) : uri;
  return MARKETING_PAGES[path] || matchesPrefix(uri, MARKETING_PREFIXES);
}

function isNoindexRoute(host, uri) {
  return matchesPrefix(uri, host === MARKETING_HOST ? MARKETING_NOINDEX_PREFIXES : STORE_NOINDEX_PREFIXES);
}

// SEO-TECH-03: en tiendas (todo host que no sea vendix.online), ruta sin
// extensión cuyo 1.er segmento no es de la app → sin reescribir: S3 da 404
// con index.html de cuerpo. Volver atrás: false (todo a /index.html). La
// lista la vigila store-routes-drift.test.cjs.
var STORE_UNKNOWN_404 = true;
var STORE_SEGMENTS = {
  'account': 1, 'book': 1, 'calificar-estadia': 1, 'cart': 1, 'cartas': 1,
  'catalog': 1, 'checkout': 1, 'estacion': 1, 'factura': 1, 'fidelidad': 1, 'fila': 1,
  'firmar': 1, 'flujos': 1, 'hotel': 1, 'new': 1, 'novedades': 1,
  'ofertas': 1, 'order': 1, 'pagar': 1, 'pedido': 1, 'pqr': 1,
  'pre-registro': 1, 'preconsulta': 1, 'producto': 1, 'productos': 1,
  'products': 1, 'reset-password': 1, 'sale': 1, 'seguimiento-servicio': 1,
  'wishlist': 1, 'pricing': 1, 'legal': 1, 'auth': 1, 'admin': 1,
  'super-admin': 1, 'superadmin': 1, 'repartos': 1, 'onboarding': 1,
  'authenticate': 1, 'integraciones': 1
};

function isStoreAppRoute(uri) {
  var seg = uri.split('/')[1] || '';
  return seg === '' || STORE_SEGMENTS[seg] === 1;
}

var SPA_PREFIXES = [
  '/productos/',
  '/products/',
  '/catalog/',
  '/pedido/',
  '/order/',
  '/factura/',
  '/preconsulta/',
  '/seguimiento-servicio/',
  '/pre-registro/',
  '/calificar-estadia/'
];

function handler(event) {
  var request = event.request;
  var uri = request.uri;

  if (uri.indexOf('/.well-known/') === 0) {
    return request;
  }

  var host = request.headers.host ? request.headers.host.value.toLowerCase() : '';
  if (host === 'www.' + MARKETING_HOST) {
    return redirect(MARKETING_ORIGIN + uri + queryString(request.querystring));
  }
  if (host === MARKETING_HOST && MARKETING_ALIASES[uri]) {
    return redirect(MARKETING_ORIGIN + MARKETING_ALIASES[uri] + queryString(request.querystring));
  }
  // Barra final en una página con HTML propio: 301 a la canónica (guía inexistente: 404).
  var bare = uri.length > 1 && endsWith(uri, '/') ? uri.slice(0, -1) : '';
  if (host === MARKETING_HOST && bare && (MARKETING_PRERENDERED[bare] || GUIDE_RE.test(bare))) {
    return redirect(MARKETING_ORIGIN + bare + queryString(request.querystring));
  }
  if (host.indexOf('www.') === 0 && host.length > 4 && !endsWith(host, '.' + MARKETING_HOST)) {
    return redirect('https://' + host.substring(4) + uri + queryString(request.querystring));
  }

  var isRead = request.method === 'GET' || request.method === 'HEAD';
  var isMarketingRead = isRead && host === MARKETING_HOST;
  if (isMarketingRead && uri === '/') {
    request.uri = MARKETING_ROOT_OBJECT;
    return request;
  }
  if (isMarketingRead && (MARKETING_PRERENDERED[uri] || GUIDE_RE.test(uri))) {
    request.uri = '/marketing' + uri + '/index.html';
    return request;
  }

  var lastSegment = uri.substring(uri.lastIndexOf('/') + 1);
  if (isRead && lastSegment.indexOf('.') === -1 && isNoindexRoute(host, uri)) {
    request.uri = isMarketingRead ? BRAND_NOINDEX_OBJECT : NOINDEX_OBJECT;
    return request;
  }

  for (var i = 0; i < SPA_PREFIXES.length; i++) {
    if (uri.indexOf(SPA_PREFIXES[i]) === 0) {
      request.uri = '/index.html';
      return request;
    }
  }

  if (lastSegment.indexOf('.') === -1) {
    if (host === MARKETING_HOST && !isMarketingAppRoute(uri)) {
      return request;
    }
    if (STORE_UNKNOWN_404 && host !== MARKETING_HOST && !isStoreAppRoute(uri)) {
      return request;
    }
    request.uri = isMarketingRead ? BRAND_OBJECT : '/index.html';
  }

  return request;
}
