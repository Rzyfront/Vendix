import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { ProductsBulkImageService } from '../../../products/products-bulk-image.service';
import { IMPORT_TARGET_PERMISSIONS, importHandlerPermissionProblems, type ImportRunItem, type ImportStagingRow } from '../../contracts/imports-contract';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ProductImagesZipImportTarget } from './product-images-zip.import-target';
import { readProductImagesZip } from '../../extract/tabular/product-images-zip.reader';
import { MemoryS3, createProduct, forbidden, inStore, loadPage, photo, revertCtx, sha256, stagingRow, unique, zipOf } from './serials-images.fakes-spec';

/**
 * u3-17 · imágenes por ZIP (odd/tasks/importador-universal.md §5.3.1
 * «Imágenes ZIP»; R7, D2, D11 · S7, S12, S19).
 *
 * Como dueño de una tienda, quiero subir un ZIP con una carpeta de fotos por
 * SKU y poder quitarlas si no eran, para no cargarlas producto por producto.
 *
 * Pasos en pantalla: Importar → ZIP con tres carpetas → Revisar (una fila
 * por foto) → Cargar → cada producto muestra sus fotos → Deshacer → vuelven
 * a estar sin ellas.
 *
 * The Postgres block runs the REAL writer (`processImageZip`) with real
 * image bytes; only the bucket is in memory.
 */

describe('ProductImagesZipImportTarget · contrato', () => {
  const target = new ProductImagesZipImportTarget(forbidden('prisma'), forbidden('writer'), forbidden('s3'));

  it('el registro lo acepta: crear productos para cargar, editarlos para deshacer', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toEqual({ create: ['store:products:create'] });
    expect(target.revertPermission).toEqual(['store:products:update']);
    expect(target.revertPermission).toEqual(IMPORT_TARGET_PERMISSIONS.product_images_zip.revert);
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.require('product_images_zip')).toBe(target);
    expect(target).toMatchObject({ movements: ['create'], dependsOn: ['products'], undo: 'best_effort' });
  });
});

describeTwoStores('ProductImagesZipImportTarget · dos tiendas (Postgres)', () => {
  jest.setTimeout(180_000);
  afterAll(closeTwoStoreHarness);

  const setup = (h: TwoStoreHarness, s3 = new MemoryS3()) => {
    const writer = new ProductsBulkImageService(h.tx as never, s3 as never, new S3PathHelper());
    const target = new ProductImagesZipImportTarget({ withoutScope: () => h.tx } as never, writer, s3, [0, 1, 1]);
    return { s3, target };
  };

  /** A run of `store` whose file is `zip`, with its rows as the extractor lists them. */
  const upload = async (h: TwoStoreHarness, store: HarnessStore, s3: MemoryS3, zip: Buffer): Promise<{ run: HarnessRun; rows: ImportStagingRow[] }> => {
    const run = await h.createRun(store);
    const s3_key = `imports/${run.public_id}`;
    s3.objects.set(s3_key, zip);
    await h.tx.import_sources.updateMany({ where: { run_id: run.id }, data: { file_name: 'fotos.zip', format_class: 'zip', sha256: sha256(zip), s3_key } });
    const images = readProductImagesZip(zip)?.images ?? [];
    return { run, rows: images.map((image, i) => stagingRow(i + 1, { folder_sku: image.folder, zip_path: image.path }, run.table_id)) };
  };

  const imagesOf = (h: TwoStoreHarness, productId: number) =>
    h.tx.product_images.findMany({ where: { product_id: productId }, orderBy: [{ sort_order: 'asc' }, { id: 'asc' }] });

  const undo = async (h: TwoStoreHarness, store: HarnessStore, target: ProductImagesZipImportTarget, items: ImportRunItem[]) => {
    const outcomes = await inStore(store, () => target.revert(items, [], revertCtx(h)));
    await target.cleanupsSettled();
    return outcomes;
  };

  const stored = (s3: MemoryS3) => [...s3.objects.keys()].filter((key) => !key.startsWith('imports/'));

  it('un ZIP con 3 carpetas crea la foto de cada producto; al deshacer no queda ni la fila ni su objeto en S3', async () => {
    await withTwoStores(async (h) => {
      const { s3, target } = setup(h);
      const products = [await createProduct(h, h.a), await createProduct(h, h.a), await createProduct(h, h.a)];
      const zip = zipOf({
        [`${products[0].sku}/01-frente.png`]: await photo(1),
        [`${products[1].sku.toLowerCase()}/01.jpg`]: await photo(2, 'jpeg'),
        [`${products[2].sku}/01.webp`]: await photo(3, 'webp'),
      });
      const { run, rows } = await upload(h, h.a, s3, zip);
      expect(rows).toHaveLength(3);
      const { validations, results, items } = await loadPage(h, h.a, run, target, rows);
      expect(validations.map((v) => [v.status, v.issues])).toEqual(Array(3).fill(['valid', []]));
      expect(results.map((r) => r.status)).toEqual(['created', 'created', 'created']);
      for (const product of products) {
        const images = await imagesOf(h, product.id);
        expect(images).toHaveLength(1);
        expect(images[0]).toMatchObject({ is_main: true, sort_order: 0 });
        expect(items.map((i) => i.entity_id)).toContain(images[0].id);
      }
      // Image and thumbnail of each one.
      expect(stored(s3)).toHaveLength(6);

      expect(await inStore(h.a, () => target.laterActivity(items, revertCtx(h)))).toEqual([]);
      expect((await undo(h, h.a, target, items)).map((o) => o.status)).toEqual(['reverted', 'reverted', 'reverted']);
      for (const product of products) expect(await imagesOf(h, product.id)).toEqual([]);
      expect(stored(s3)).toEqual([]);
    });
  });

  it('cada fila es su foto: la principal es la primera de la carpeta y la foto que ya tenía el producto no se toca', async () => {
    await withTwoStores(async (h) => {
      const { s3, target } = setup(h);
      const product = await createProduct(h, h.a);
      const own = (await h.insert('product_images', { product_id: product.id, image_url: 'propia.webp', is_main: true, sort_order: 0 })) as number;
      const bytes = [await photo(1), await photo(2), await photo(3)];
      const zip = zipOf({ [`${product.sku}/b.png`]: bytes[1], [`${product.sku}/a.png`]: bytes[0], [`${product.sku}/c.png`]: bytes[2] });
      const { run, rows } = await upload(h, h.a, s3, zip);
      const { results, items } = await loadPage(h, h.a, run, target, rows);
      const images = await imagesOf(h, product.id);
      expect(images.map((i) => [i.is_main, i.sort_order])).toEqual([[true, 0], [false, 1], [false, 2], [false, 3]]);
      expect(rows.map((r) => r.data.zip_path)).toEqual(['a.png', 'b.png', 'c.png'].map((name) => `${product.sku}/${name}`));
      results.forEach((result, i) => {
        const image = images.find((x) => x.id === result.entity_id);
        expect(s3.objects.get(image?.image_url as string)?.equals(bytes[i])).toBe(true);
      });
      await undo(h, h.a, target, items);
      expect((await imagesOf(h, product.id)).map((i) => i.id)).toEqual([own]);
    });
  });

  it('reordenada o reemplazada: bloqueada por cambio; en una variante: por uso; ya borrada: deshecha; el resto se quita', async () => {
    await withTwoStores(async (h) => {
      const { s3, target } = setup(h);
      const product = await createProduct(h, h.a);
      const entries: Record<string, Buffer> = {};
      for (let i = 1; i <= 5; i += 1) entries[`${product.sku}/${i}.png`] = await photo(i);
      const { run, rows } = await upload(h, h.a, s3, zipOf(entries));
      const { items } = await loadPage(h, h.a, run, target, rows);
      const [reordered, replaced, variantOwned, gone, free] = items.map((i) => i.entity_id as number);
      await h.tx.product_images.updateMany({ where: { id: reordered }, data: { sort_order: 9 } });
      await h.tx.product_images.updateMany({ where: { id: replaced }, data: { image_url: 'otra.webp' } });
      await h.insert('product_variants', { product_id: product.id, sku: unique('v'), name: 'Rojo', image_id: variantOwned });
      await h.tx.product_images.deleteMany({ where: { id: gone } });

      const outcomes = await undo(h, h.a, target, items);
      expect(outcomes.map((o) => [o.status, o.reason])).toEqual([
        ['blocked', 'changed_after_import'],
        ['blocked', 'changed_after_import'],
        ['blocked', 'used_downstream'],
        ['reverted', 'already_reverted'],
        ['reverted', undefined],
      ]);
      expect((await imagesOf(h, product.id)).map((i) => i.id).sort()).toEqual([reordered, replaced, variantOwned].sort());
      expect(s3.deleted).toHaveLength(2);
      expect(free).toBeGreaterThan(0);
    });
  });

  it('si el deshacer no se confirma, la foto sigue en S3', async () => {
    await withTwoStores(async (h) => {
      const s3 = new MemoryS3();
      const writer = new ProductsBulkImageService(h.tx as never, s3 as never, new S3PathHelper());
      // The other connection still sees the row: the undo rolled back.
      const outside = { product_images: { count: async () => 1 } };
      const target = new ProductImagesZipImportTarget({ withoutScope: () => h.tx } as never, writer, s3, [0, 1]);
      const product = await createProduct(h, h.a);
      const { run, rows } = await upload(h, h.a, s3, zipOf({ [`${product.sku}/1.png`]: await photo(1) }));
      const { items } = await loadPage(h, h.a, run, target, rows);
      Object.assign(target, { prisma: { withoutScope: () => outside } });
      await undo(h, h.a, target, items);
      expect(s3.deleted).toEqual([]);
      expect(stored(s3)).toHaveLength(2);
    });
  });

  it('una carpeta con el SKU de la tienda B, o de nadie: «no hay un producto» y nada se escribe', async () => {
    await withTwoStores(async (h) => {
      const s3 = new MemoryS3();
      const target = new ProductImagesZipImportTarget({ withoutScope: () => h.tx } as never, forbidden('writer'), s3);
      const foreign = await createProduct(h, h.b);
      const { run, rows } = await upload(h, h.a, s3, zipOf({ [`${foreign.sku}/1.png`]: await photo(1), 'NO-EXISTE/1.png': await photo(2) }));
      const { validations, results } = await loadPage(h, h.a, run, target, rows);
      expect(validations.map((v) => [v.status, v.issues.map((i) => i.code)])).toEqual(Array(2).fill(['error', ['not_found']]));
      expect(results.map((r) => r.error?.code)).toEqual(['not_found', 'not_found']);
      expect(await imagesOf(h, foreign.id)).toEqual([]);
      expect(stored(s3)).toEqual([]);
    });
  });

  it('un ítem que apunta a la foto de otra tienda no la borra', async () => {
    await withTwoStores(async (h) => {
      const { s3, target } = setup(h);
      const product = await createProduct(h, h.a);
      const foreign = await createProduct(h, h.b);
      const theirs = (await h.insert('product_images', { product_id: foreign.id, image_url: 'b.webp' })) as number;
      const { run, rows } = await upload(h, h.a, s3, zipOf({ [`${product.sku}/1.png`]: await photo(1) }));
      const { items } = await loadPage(h, h.a, run, target, rows);
      await undo(h, h.a, target, [{ ...items[0], entity_id: theirs }]);
      expect(await imagesOf(h, foreign.id)).toHaveLength(1);
      expect(s3.deleted).toEqual([]);
    });
  });

  it('una foto dañada y la sexta de un producto fallan solas; las demás entran', async () => {
    await withTwoStores(async (h) => {
      const { s3, target } = setup(h);
      const damaged = await createProduct(h, h.a);
      const crowded = await createProduct(h, h.a);
      const entries: Record<string, Buffer> = { [`${damaged.sku}/1.png`]: Buffer.from('no es una foto'), [`${damaged.sku}/2.png`]: await photo(2) };
      for (let i = 1; i <= 6; i += 1) entries[`${crowded.sku}/${i}.png`] = await photo(i + 10);
      const { run, rows } = await upload(h, h.a, s3, zipOf(entries));
      const { validations, results } = await loadPage(h, h.a, run, target, rows);
      const codes = Object.fromEntries(rows.map((row, i) => [row.data.zip_path, results[i].error?.code ?? results[i].status]));
      expect(codes).toEqual({
        [`${damaged.sku}/1.png`]: 'image_unreadable',
        [`${damaged.sku}/2.png`]: 'created',
        ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`${crowded.sku}/${n}.png`, 'created'])),
        [`${crowded.sku}/6.png`]: 'image_limit',
      });
      // The limit is already said in the preview.
      expect(validations.filter((v) => v.status === 'error').map((v) => v.issues[0].code)).toEqual(['image_limit']);
      expect(await imagesOf(h, damaged.id)).toHaveLength(1);
      expect(await imagesOf(h, crowded.id)).toHaveLength(5);
    });
  });

  it('S3 falla en la segunda foto: la primera queda con su fila y las otras dicen que no se subieron', async () => {
    await withTwoStores(async (h) => {
      const { s3, target } = setup(h);
      const product = await createProduct(h, h.a);
      const bytes = await photo(1);
      const { run, rows } = await upload(h, h.a, s3, zipOf({ [`${product.sku}/1.png`]: bytes, [`${product.sku}/2.png`]: await photo(2), [`${product.sku}/3.png`]: await photo(3) }));
      s3.failUpload = 2;
      const { results, items } = await loadPage(h, h.a, run, target, rows);
      expect(results.map((r) => r.error?.code ?? r.status)).toEqual(['created', 'writer_rejected', 'writer_rejected']);
      const [image] = await imagesOf(h, product.id);
      expect(items.map((i) => i.entity_id)).toEqual([image.id]);
      expect(s3.objects.get(image.image_url)?.equals(bytes)).toBe(true);
    });
  });

  it('una tabla que no viene de un ZIP no puede cargar imágenes, y un ZIP que ya no está lo dice en cada fila', async () => {
    await withTwoStores(async (h) => {
      const { s3, target } = setup(h);
      const product = await createProduct(h, h.a);
      const excel = await h.createRun(h.a);
      const { validations } = await loadPage(h, h.a, excel, target, [stagingRow(1, { folder_sku: product.sku, zip_path: 'a/b.png' }, excel.table_id)]);
      expect(validations[0].issues[0].code).toBe('zip_required');

      const { run, rows } = await upload(h, h.a, s3, zipOf({ [`${product.sku}/1.png`]: await photo(1) }));
      await h.tx.import_sources.updateMany({ where: { run_id: run.id }, data: { s3_key: null } });
      const { results } = await loadPage(h, h.a, run, target, rows);
      expect(results[0].error?.code).toBe('source_unavailable');
      expect(await imagesOf(h, product.id)).toEqual([]);
    });
  });
});
