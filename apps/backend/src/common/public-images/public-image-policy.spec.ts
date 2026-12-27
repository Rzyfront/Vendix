import { classifyPublicImage } from './public-image-policy';
import { readPublicImagesConfig } from './public-images.config';

const STORE = 'organizations/acme-1/stores/centro-94';

describe('lista permitida de imágenes públicas', () => {
  it.each([
    [`${STORE}/products/pizza-1.webp`, 'photo', 94],
    [`${STORE}/products/12/pizza-1.webp`, 'photo', 94],
    [`${STORE}/categories/1-bebidas.webp`, 'photo', 94],
    [`${STORE}/ecommerce/slider/1-promo.webp`, 'banner', 94],
    [`${STORE}/brands/1-marca.webp`, 'logo', 94],
    [`${STORE}/logos/1-logo.png`, 'logo', 94],
    ['organizations/acme-1/logos/1-logo.webp', 'logo', null],
    [`${STORE}/lodging/1-suite.webp`, 'photo', 94],
    ['stores/94/apps/landing/uuid-abc.webp', 'banner', 94],
    ['stores/94/apps/booking_page/uuid-abc.webp', 'banner', 94],
  ])('publica %s', (key, kind, store_id) => {
    expect(classifyPublicImage(key)).toEqual({ kind, store_id });
  });

  it.each([
    [`${STORE}/receipts/1-comprobante.webp`],
    [`${STORE}/purchase-orders/scans/1-factura.webp`],
    [`${STORE}/purchase-orders/attachments/8/1.webp`],
    [`${STORE}/bank-account-logos/1-qr.webp`],
    [`${STORE}/marketing/anuncios/1.webp`],
    [`${STORE}/marketing/email-templates/1.png`],
    [`${STORE}/favicons/1.png`],
    [`${STORE}/branding/pwa/icon-192.png`],
    ['organizations/acme-1/users/7/avatars/1.webp'],
    ['organizations/acme-1/support/3/1.webp'],
    // La galería de apps también guarda firmas y sellos de impresión.
    ['stores/94/apps/shared/uuid-abc.png'],
    ['stores/94/apps/shared/uuid-abc.webp'],
    ['stores/94/apps/landing/../shared/uuid-abc.webp'],
    ['stores/94/apps/landing/shared/uuid-abc.webp'],
    ['stores/94/apps/landing/thumb_uuid-abc.webp'],
    ['stores/94/apps/landing/uuid-abc.pdf'],
    ['stores/94/otra/landing/uuid-abc.webp'],
    ['global/help-center/articles/1.webp'],
    ['public/img/abc/480.webp'],
    // Una carpeta permitida más adentro no abre una privada.
    [`${STORE}/receipts/products/1.webp`],
    [`organizations/acme-1/support/stores/x-94/products/1.webp`],
    [`${STORE}/products/../receipts/1.webp`],
    [`${STORE}/products/%2e%2e/receipts/1.webp`],
    [`${STORE}/products/factura.pdf`],
    [`${STORE}/products/hoja.xlsx`],
    [`${STORE}/products/logo.svg`],
    [`${STORE}/products/thumb_pizza-1.webp`],
    // El original de buena calidad es privado.
    [`${STORE}/products/original_pizza-1.webp`],
    ['https://otro.example/products/1.webp'],
    [''],
    [null],
    [undefined],
  ])('no publica %s', (key) => {
    expect(classifyPublicImage(key, { usedByProduct: true })).toBeNull();
  });

  it('una imagen de Vex solo es pública si ya es foto de un producto', () => {
    const key = 'vexi-generated/stores/94/1.webp';
    expect(classifyPublicImage(key)).toBeNull();
    expect(classifyPublicImage(key, { usedByProduct: true })).toEqual({ kind: 'photo', store_id: 94 });
  });
});

describe('interruptores', () => {
  const read = (base?: string, stores?: string) =>
    readPublicImagesConfig((name) => (name === 'PUBLIC_IMAGES_BASE_URL' ? base : stores));

  it('sin dominio o sin tiendas, todo queda apagado', () => {
    expect(read(undefined, 'all').allows(94)).toBe(false);
    expect(read('http://img.example.com', 'all').base_url).toBeNull();
    expect(read('https://img.example.com', undefined).allows(94)).toBe(false);
  });

  it('enciende solo las tiendas indicadas', () => {
    const config = read('https://img.example.com/', '94, 34');
    expect(config.base_url).toBe('https://img.example.com');
    expect([94, 34, 9, null].map((id) => config.allows(id))).toEqual([true, true, false, false]);
  });

  it('`all,-12` enciende todas menos la 12', () => {
    const config = read('https://img.example.com', 'all,-12');
    expect([94, 12, null].map((id) => config.allows(id))).toEqual([true, false, true]);
  });
});
