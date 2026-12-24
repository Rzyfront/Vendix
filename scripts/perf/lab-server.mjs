// Tienda de laboratorio: sirve un build real del frontend y una API simulada con datos
// inventados. Imita producción (HTTP/2 y Brotli para la app, fotos por HTTP/1.1 con enlace firmado
// que cambia en cada respuesta). No toca producción ni usa datos de clientes.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
export const STORE_HOST = 'tienda-lab.vendix.online';
const API_HOST = 'api.vendix.online';
const PHOTO_HOST = 'fotos-lab.vendix.online';
const SIZES_HOST = 'img-lab.vendix.online';

const DISHES = 153; // tamaño de la carta que se midió en el plan
const SIZES = {
  foto: { widths: [160, 320, 480, 800, 1200], width: 1200, height: 1200 },
  // Medidas y peso del banner de ejemplo del plan: ya llega bien comprimido.
  banner: { widths: [160, 320, 480, 800, 1200, 1531], width: 1531, height: 656 },
  logo: { widths: [160, 240], width: 240, height: 120 },
};
const TYPES = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
};

/** Certificado de un solo uso; Chrome lo acepta por su huella y así sí usa su caché normal. */
function makeCertificate(dir) {
  const key = path.join(dir, 'lab.key');
  const cert = path.join(dir, 'lab.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=lab', '-addext', 'subjectAltName=DNS:*.vendix.online'],
  { stdio: 'ignore' });
  const pem = fs.readFileSync(cert);
  const spki = new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' });
  return { key: fs.readFileSync(key), cert: pem, spkiHash: createHash('sha256').update(spki).digest('base64') };
}

const BANNER_BYTES = 61_500;

/** Fotos inventadas con el peso de las reales (~147 kB a 1200 px; banner ~61 kB). */
async function makePhotos() {
  const sharp = require('sharp');
  const cells = 150;
  const seed = Buffer.alloc(cells * cells * 3);
  let n = 7;
  for (let i = 0; i < seed.length; i += 1) seed[i] = (n = (n * 48271) % 2147483647) % 256;
  const base = await sharp(seed, { raw: { width: cells, height: cells, channels: 3 } })
    .resize(1200, 1200, { kernel: 'cubic' }).modulate({ saturation: 0.6 }).png().toBuffer();
  // Tamaños livianos con los mismos anchos y calidad del backend (public-images/image-sizes.ts).
  const sizes = {};
  const build = async (kind, source, widths, options) => {
    for (const w of widths) sizes[`${kind}/${w}`] = await sharp(source).resize({ width: w }).webp({ alphaQuality: 100, ...options }).toBuffer();
  };
  const webp = (w, h, quality) => sharp(base).resize(w, h, { fit: 'cover' }).webp({ quality }).toBuffer();
  const [full, logo] = [await webp(1200, 1200, 72), await webp(240, 120, 80)];
  let banner;
  for (let quality = 85; quality > 0 && !(banner?.length <= BANNER_BYTES); quality -= 5) banner = await webp(1531, 656, quality);
  await build('foto', full, SIZES.foto.widths, { quality: 65 });
  await build('banner', banner, SIZES.banner.widths, { quality: 78, smartSubsample: true });
  // Como el backend: ningún tamaño pesa más que un original que ya venía liviano.
  const heavy = SIZES.banner.widths.filter((w) => sizes[`banner/${w}`].length >= banner.length);
  heavy.forEach((w) => delete sizes[`banner/${w}`]);
  if (heavy.includes(SIZES.banner.width)) sizes[`banner/${SIZES.banner.width}`] = banner;
  SIZES.banner.widths = SIZES.banner.widths.filter((w) => sizes[`banner/${w}`]);
  await build('logo', logo, SIZES.logo.widths, { quality: 90, smartSubsample: true });
  return { full, banner, logo, sizes };
}

/** `sizedShare`: parte de las fotos que ya tiene tamaños livianos (0 a 1). */
function buildApi({ improved, sizedShare }) {
  const signed = (name) => `https://${PHOTO_HOST}/${name}?X-Amz-Signature=${randomBytes(32).toString('hex')}&X-Amz-Credential=lab&X-Amz-Expires=86400`;
  // Reparto fijo: la foto 7 siempre tiene, o nunca tiene, tamaños.
  const sized = (field, kind, n = 0) => ((n * 37) % 100) / 100 < sizedShare
    ? { [`${field}_sizes`]: { base: `https://${SIZES_HOST}/img/${createHash('sha256').update(`${kind}${n}`).digest('hex').slice(0, 32)}/${kind}/`, ...SIZES[kind] } } : {};
  const section = (enabled, sort_order) => ({ enabled, sort_order });
  const ecommerce = {
    catalog: { enable_quick_filters: true, products_per_page: 12 },
    slider: { enable: true, photos: [{ url: signed('banner-1.webp'), ...sized('url', 'banner'), title: '', caption: '' }] },
    home_sections: {
      slider: section(true, 10), categories: section(true, 30), brands: section(false, 40),
      featured_products: section(true, 50), menus: { ...section(true, 20), limit: 8 },
    },
    footer: { store_info: { about_us: 'Tienda de laboratorio', support_email: 'lab@example.com' } },
  };
  const categories = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, name: `Categoría ${i + 1}`, slug: `categoria-${i + 1}`, description: null, is_featured: false, image_url: signed(`foto-c${i}.webp`), ...sized('image_url', 'foto', 1000 + i),
  }));
  const dish = (id) => ({
    id, name: `Plato de prueba ${id}`, slug: `plato-${id}`, base_price: 10000 + id * 100, sale_price: null, is_on_sale: false,
    final_price: 10000 + id * 100, regular_final_price: 10000 + id * 100, is_combo: false, has_variants: false, variant_count: 0,
    image_url: signed(`foto-${id}.webp`), ...sized('image_url', 'foto', id),
  });
  const product = (id) => ({
    ...dish(id), ...(improved ? { thumbnail_url: signed(`thumb_foto-${id}.webp`) } : {}), description: 'Producto de prueba', sku: `LAB-${id}`, stock_quantity: 10, available_stock: 10, is_available: true,
    track_inventory: false, product_type: 'prepared', brand: null, categories: [], is_available_now: true, next_available: null,
  });
  const available = { is_available_now: true, next_available: null, availability_windows: [] };
  const menus = () => [{
    id: 1, name: 'Carta', is_active: true, ...available,
    sections: Array.from({ length: Math.ceil(DISHES / 12) }, (_, s) => ({
      id: s + 1, name: `Sección ${s + 1}`, sort_order: s, ...available,
      items: Array.from({ length: Math.min(12, DISHES - s * 12) }, (_, i) => {
        const id = s * 12 + i + 1;
        return { id, product_id: id, sort_order: i, is_available_now: true, is_sold_out: false, next_available: null, product: dish(id) };
      }),
    })),
  }];
  const now = '2026-01-01T00:00:00.000Z';
  const settings = { industries: ['restaurant'], ecommerce };
  return (url) => {
    const p = url.pathname.replace(/^\/api/, '');
    if (p.startsWith('/public/domains/resolve/')) {
      return { id: 1, hostname: STORE_HOST, organization_id: 1, store_id: 1, app: 'STORE_ECOMMERCE', domain_type: 'ecommerce', status: 'active',
        ssl_status: 'issued', is_primary: true, organization_name: 'Laboratorio', organization_slug: 'laboratorio', store_name: 'Tienda Lab',
        store_slug: 'tienda-lab', store_logo_url: signed('logo.webp'), ...sized('store_logo_url', 'logo'), created_at: now, updated_at: now, ecommerce,
        branding: { name: 'Tienda Lab', primary_color: '#2F6F4E', logo_url: signed('logo.webp'), ...sized('logo_url', 'logo') },
        currency: { code: 'COP', symbol: '$', decimal_places: 0, name: 'Peso' } };
    }
    if (p === '/ecommerce/catalog/config/public') return settings;
    if (p === '/ecommerce/catalog/categories') {
      return improved && url.searchParams.has('mark_products') ? categories.map((c) => ({ ...c, has_products: true })) : categories;
    }
    if (p === '/ecommerce/catalog/menus') return { store_timezone: 'America/Bogota', now: { day_of_week: 1, minutes: 720 }, menus: menus() };
    if (p === '/ecommerce/catalog') return Array.from({ length: Number(url.searchParams.get('limit') || 12) }, (_, i) => product(i + 1));
    return [];
  };
}

/**
 * `improved` = API de esta entrega (comprimida, CORS recordado, categorías marcadas).
 * `requests` acumula lo que pidió el navegador, para contar repetidos.
 */
export async function startLab({ dist, improved, sizedShare = 0, tmp }) {
  const { key, cert, spkiHash } = makeCertificate(tmp);
  const photos = await makePhotos();
  const api = buildApi({ improved, sizedShare });
  const requests = [];
  const compressed = new Map();
  const index = path.join(dist, 'index.html');

  const app = http2.createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
    const url = new URL(req.url, `https://${req.headers[':authority'] ?? req.headers.host}`);
    if (url.hostname === API_HOST) {
      requests.push({ method: req.method, url: url.pathname + url.search });
      const cors = { 'access-control-allow-origin': req.headers.origin ?? '*', 'access-control-allow-credentials': 'true', vary: 'Origin' };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE',
          'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '',
          ...(improved ? { 'access-control-max-age': '7200' } : {}) });
        return res.end();
      }
      const data = api(url);
      const total = Array.isArray(data) ? data.length : 0;
      const body = Buffer.from(JSON.stringify({ success: true, message: 'ok', data, meta: { total, page: 1, limit: 12, total_pages: 1 } }));
      const headers = { ...cors, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
      if (!improved || body.length < 1024) { res.writeHead(200, headers); return res.end(body); }
      res.writeHead(200, { ...headers, 'content-encoding': 'br' });
      return res.end(zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }));
    }
    // Dominio de imágenes: HTTP/2, caché de un año y enlace que no cambia.
    if (url.hostname === SIZES_HOST) {
      const body = photos.sizes[url.pathname.split('/').slice(-2).join('/').replace('.webp', '')];
      if (!body) { res.writeHead(403); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/webp', 'content-length': body.length, 'cache-control': 'public, max-age=31536000, immutable' });
      return res.end(body);
    }
    // App: archivos del build; cualquier otra ruta es la SPA, como en CloudFront.
    let file = path.join(dist, path.normalize(decodeURIComponent(url.pathname)));
    if (!file.startsWith(dist) || !path.extname(file)) file = index;
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
    const headers = { 'content-type': type, 'cache-control': file === index ? 'public,max-age=0,must-revalidate' : 'public,max-age=31536000,immutable' };
    if (!/javascript|css|html|json|svg/.test(type)) { res.writeHead(200, headers); return res.end(fs.readFileSync(file)); }
    if (!compressed.has(file)) {
      compressed.set(file, zlib.brotliCompressSync(fs.readFileSync(file), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }));
    }
    res.writeHead(200, { ...headers, 'content-encoding': 'br' });
    return res.end(compressed.get(file));
  });
  const photoServer = https.createServer({ key, cert }, (req, res) => {
    const name = req.url.split('?')[0];
    const body = name.includes('banner') ? photos.banner : name.includes('logo') ? photos.logo : photos.full;
    res.writeHead(200, { 'content-type': 'image/webp', 'content-length': body.length });
    res.end(body);
  });
  const listen = (server) => new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server.address().port)));
  const [appPort, photoPort] = [await listen(app), await listen(photoServer)];
  return {
    url: `https://${STORE_HOST}`,
    requests,
    chromeArgs: [
      `--host-resolver-rules=MAP ${PHOTO_HOST}:443 127.0.0.1:${photoPort},MAP *.vendix.online:443 127.0.0.1:${appPort}`,
      `--ignore-certificate-errors-spki-list=${spkiHash}`,
    ],
    close() { app.close(); photoServer.close(); photoServer.closeAllConnections(); },
  };
}
