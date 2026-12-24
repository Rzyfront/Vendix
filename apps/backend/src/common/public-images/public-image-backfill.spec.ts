import { parsePublicImagesArgs } from '../../scripts/images/build-public-images.args';
import { BackfillDeps, backfillPublicImages, removeUnusedPublicImages } from './public-image-backfill';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

const S = 'organizations/acme-1/stores/centro-94';
const none = { findMany: jest.fn(async () => []) };

function setup(done: string[] = []) {
  const db = {
    product_images: {
      findMany: jest.fn(async (args: any) =>
        args.where.id.gt > 0 ? [] : [
          { id: 1, image_url: `${S}/products/a.webp` },
          { id: 2, image_url: `${S}/products/a.webp` },
          { id: 3, image_url: `https://bucket.s3.amazonaws.com/${S}/products/b.webp?X-Amz-Signature=x` },
          { id: 4, image_url: 'https://externa.example/c.jpg' },
          { id: 5, image_url: `${S}/receipts/pago.webp` },
          { id: 6, image_url: 'vexi-generated/stores/94/d.webp' },
        ]),
    },
    categories: { findMany: jest.fn(async (_: any) => [{ image_url: `${S}/categories/e.webp` }]) },
    brands: none,
    stores: { findMany: jest.fn(async (_: any) => [{ logo_url: `${S}/logos/f.webp` }]) },
    store_settings: {
      findMany: jest.fn(async (_: any) => [
        { settings: { ecommerce: { slider: { photos: [{ url: `${S}/ecommerce/slider/g.webp` }, null] } } } },
        { settings: null },
      ]),
    },
    store_app_media: { findMany: jest.fn(async (_: any) => [{ s3_key: 'stores/94/apps/landing/h.webp' }]) },
    lodging_unit_types: { findMany: jest.fn(async (_: any) => [{ images: [`${S}/lodging/i.webp`] }]) },
    public_image_sizes: {
      findMany: jest.fn(async (_: any) => done.map((source_key) => ({ source_key, recipe: 'v1', store_id: 94 }))),
    },
  };
  const generate = jest.fn<any, any[]>(async () => ({ status: 'created', source_bytes: 100, sizes: [{ width: 480, bytes: 20 }] }));
  const download = jest.fn(async () => sharp({ create: { width: 600, height: 600, channels: 3, background: '#a33' } }).webp().toBuffer());
  const deps = { db, bucket: 'bucket', recipe: 'v1', generate, download } as unknown as BackfillDeps;
  return { db, deps, generate, download };
}

describe('conversión de las imágenes actuales', () => {
  it('la simulación cuenta y no escribe', async () => {
    const { deps, generate, download } = setup();
    const report = await backfillPublicImages(deps, { store_ids: [94], run: false });
    expect(report).toMatchObject({ simulated: true, total: 9, not_allowed: 1, pending: 8, converted: 0 });
    expect(generate).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it('la muestra mide el ahorro sin escribir', async () => {
    const { deps, generate, download } = setup();
    const report = await backfillPublicImages(deps, { store_ids: [94], run: false, sample: 2 });
    expect(report.measured).toBe(2);
    expect(report.card_bytes).toBeGreaterThan(0);
    expect(download).toHaveBeenCalledTimes(2);
    expect(generate).not.toHaveBeenCalled();
  });

  it('filtra por tienda en todas las fuentes', async () => {
    const { db, deps } = setup();
    await backfillPublicImages(deps, { store_ids: [94, 34], run: false });
    const store = { store_id: { in: [94, 34] } };
    expect(db.product_images.findMany.mock.calls[0][0].where.products).toEqual({ is: store });
    expect(db.categories.findMany.mock.calls[0][0].where).toMatchObject(store);
    expect(db.store_settings.findMany.mock.calls[0][0].where).toEqual(store);
    expect(db.stores.findMany.mock.calls[0][0].where).toMatchObject({ id: { in: [94, 34] } });
    // Sin `app_kind` son las firmas y sellos de impresión: nunca se listan.
    expect(db.store_app_media.findMany.mock.calls[0][0].where).toEqual({ ...store, kind: 'image', app_kind: { not: null } });
    expect(db.lodging_unit_types.findMany.mock.calls[0][0].where).toEqual(store);
  });

  it('nunca pide convertir un comprobante y salta lo ya hecho', async () => {
    const { deps, generate } = setup([`${S}/products/a.webp`]);
    const report = await backfillPublicImages(deps, { store_ids: null, run: true });
    const keys = generate.mock.calls.map(([key]) => key);
    expect(keys).toEqual([
      `${S}/products/b.webp`, 'vexi-generated/stores/94/d.webp', `${S}/categories/e.webp`, `${S}/logos/f.webp`, `${S}/ecommerce/slider/g.webp`,
      'stores/94/apps/landing/h.webp', `${S}/lodging/i.webp`,
    ]);
    expect(report).toMatchObject({ already_done: 1, converted: 7 });
  });

  it('una imagen con error no detiene el lote; se puede limitar y pausar', async () => {
    const failing = setup();
    failing.generate.mockRejectedValueOnce(new Error('S3 caído'));
    const report = await backfillPublicImages(failing.deps, { store_ids: null, run: true });
    expect(report.failed).toEqual([{ key: `${S}/products/a.webp`, reason: 'S3 caído' }]);
    expect(report.converted).toBe(7);

    expect((await backfillPublicImages(setup().deps, { store_ids: null, run: true, limit: 2 })).converted).toBe(2);

    const paused = setup();
    let calls = 0;
    const stopped = await backfillPublicImages({ ...paused.deps, shouldStop: () => (calls += 1) > 3 }, { store_ids: null, run: true });
    expect(stopped).toMatchObject({ stopped: true, converted: 3 });
  });
});

describe('limpieza de copias sin uso', () => {
  const NOW = Date.parse('2026-12-23T12:00:00Z');
  const run = async (keys: string[]) => {
    const { db } = setup(keys);
    const all = {
      ...db,
      organizations: { findMany: jest.fn(async () => [{ logo_url: 'organizations/acme-1/logos/org.webp' }]) },
      organization_settings: { findMany: jest.fn(async () => [{ settings: { branding: { logo_url: 'organizations/acme-1/logos/marca.webp' } } }]) },
      domain_settings: { findMany: jest.fn(async () => [{ config: null }]) },
    };
    const remove = jest.fn(async (_key: string) => undefined);
    const removed = await removeUnusedPublicImages(all as any, 'bucket', remove, NOW);
    return { all, removed, keys: remove.mock.calls.map(([key]) => key) };
  };

  it('quita la foto reemplazada de categoría, marca, logo y banner; conserva las que se usan', async () => {
    const old = ['categories', 'brands', 'logos', 'ecommerce/slider'].map((folder) => `${S}/${folder}/vieja.webp`);
    const used = [
      `${S}/products/b.webp`, `${S}/categories/e.webp`, `${S}/logos/f.webp`, `${S}/ecommerce/slider/g.webp`,
      'vexi-generated/stores/94/d.webp', 'stores/94/apps/landing/h.webp', `${S}/lodging/i.webp`, 'organizations/acme-1/logos/org.webp', 'organizations/acme-1/logos/marca.webp',
    ];
    const { keys, removed } = await run([...used, ...old]);
    expect(keys).toEqual(old);
    expect(removed).toBe(4);
  });

  it('revisa el uso en todas las tiendas y espera un día antes de quitar', async () => {
    const { all } = await run([`${S}/logos/vieja.webp`]);
    expect(all.public_image_sizes.findMany.mock.calls[0][0].where).toEqual({
      updated_at: { lt: new Date('2026-12-22T12:00:00Z') },
    });
    expect(all.categories.findMany.mock.calls[0][0].where).not.toHaveProperty('store_id');
  });

  it('sin copias no consulta nada más', async () => {
    const { all, removed } = await run([]);
    expect(removed).toBe(0);
    expect(all.product_images.findMany).not.toHaveBeenCalled();
  });
});

describe('opciones del comando', () => {
  it('por defecto simula y exige decir las tiendas', () => {
    expect(parsePublicImagesArgs(['--stores=94,34'])).toMatchObject({ store_ids: [94, 34], run: false });
    expect(parsePublicImagesArgs(['--all', '--run', '--limit=10'])).toMatchObject({ store_ids: null, run: true, limit: 10 });
    for (const args of [[], ['--run'], ['--stores='], ['--stores=94,x'], ['--all', '--stores=94'], ['--all', '--borrar'], ['--all', '--run', '--sample=3']]) {
      expect(() => parsePublicImagesArgs(args)).toThrow();
    }
  });
});
