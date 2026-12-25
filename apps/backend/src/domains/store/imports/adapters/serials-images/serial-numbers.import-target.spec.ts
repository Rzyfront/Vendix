import { Prisma } from '@prisma/client';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { IMPORT_TARGET_PERMISSIONS, importHandlerPermissionProblems, type ImportRunItem, type ImportStagingRow } from '../../contracts/imports-contract';
import { nextPageMark, reconcileInterrupted } from '../../match/import-interrupted';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { SERIAL_PARITY_CODE, SerialNumbersImportTarget } from './serial-numbers.import-target';
import { applyCtx, createProduct, forbidden, inStore, itemOf, loadPage, revertCtx, setStock, stagingRow, stockUnits, unique } from './serials-images.fakes-spec';

/**
 * u3-17 · seriales (odd/tasks/importador-universal.md §5.3.1 «Seriales»;
 * R7, D2, D10 · S7, S12, S2).
 *
 * Como encargado de bodega, quiero subir la lista de IMEI de mis equipos y
 * poder deshacerla, para no escribirlos uno por uno.
 *
 * Pasos en pantalla: Importar → archivo con SKU, Bodega y Serial → Revisar →
 * Cargar → Inventario › Seriales muestra los 20 «En stock» → Deshacer → ya no
 * están. Con 19 unidades en bodega y 20 seriales, las 20 filas dicen que hay
 * más seriales que unidades y no se crea ninguno.
 *
 * The Postgres block runs the REAL writer (`bulkBackfill`), the REAL probe
 * and the REAL undo in the transaction of the two-store harness.
 */

describe('SerialNumbersImportTarget · contrato', () => {
  const target = new SerialNumbersImportTarget(forbidden('prisma'), forbidden('writer'));

  it('el registro lo acepta con los permisos de §5.5: crear seriales para cargar, borrarlos para deshacer', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toEqual({ create: ['store:inventory:serial_numbers:create'] });
    expect(target.revertPermission).toEqual(IMPORT_TARGET_PERMISSIONS.serial_numbers.revert);
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.require('serial_numbers')).toBe(target);
  });

  it('solo crea, después de los productos, con deshacer best_effort porque el servicio guarda por su cuenta', () => {
    expect(target).toMatchObject({ movements: ['create'], dependsOn: ['products'], undo: 'best_effort', atomicity: 'page' });
    expect(target.impact()).toBe('low');
    expect(target.fields.map((f) => [f.key, f.required])).toEqual([
      ['sku', true],
      ['location', false],
      ['serial_number', true],
      ['warranty_expiry', false],
    ]);
  });

  it('sin tienda en el contexto no lee ni escribe', async () => {
    await expect(target.validateRows([stagingRow(1, { sku: 'A', serial_number: '1' })], { table_id: 't1' })).rejects.toThrow('request context');
  });
});

describeTwoStores('SerialNumbersImportTarget · dos tiendas (Postgres)', () => {
  jest.setTimeout(180_000);
  afterAll(closeTwoStoreHarness);

  const target = (h: TwoStoreHarness) =>
    new SerialNumbersImportTarget(
      { withoutScope: () => h.tx } as never,
      new InventorySerialNumbersService({ $transaction: (fn: (tx: unknown) => unknown) => fn(h.tx) } as never),
    );

  const imeis = (n: number): string[] => {
    const base = unique('imei');
    return Array.from({ length: n }, (_, i) => `${base}-${String(i + 1).padStart(3, '0')}`);
  };

  const rowsOf = (sku: string, serials: string[], tableId: number, extra: Record<string, unknown> = {}): ImportStagingRow[] =>
    serials.map((serial_number, i) => stagingRow(i + 1, { sku, serial_number, ...extra }, tableId));

  const serialsOf = (h: TwoStoreHarness, productId: number) =>
    h.tx.inventory_serial_numbers.findMany({ where: { product_id: productId }, orderBy: { id: 'asc' } });

  const phone = async (h: TwoStoreHarness, store: HarnessStore, units: number) => {
    const product = await createProduct(h, store, { requires_serial_numbers: true });
    await setStock(h, store, product.id, units);
    return product;
  };

  const undo = (h: TwoStoreHarness, store: HarnessStore, handler: SerialNumbersImportTarget, items: ImportRunItem[]) =>
    inStore(store, () => handler.revert(items, [], revertCtx(h)));

  it('20 seriales de un producto con 20 unidades: los 20 en stock en su bodega; al deshacer, 0', async () => {
    await withTwoStores(async (h) => {
      const product = await phone(h, h.a, 20);
      const run = await h.createRun(h.a);
      const handler = target(h);
      const { validations, results, items } = await loadPage(h, h.a, run, handler, rowsOf(product.sku, imeis(20), run.table_id, { warranty_expiry: '2028-01-31' }));

      expect(validations.map((v) => [v.status, v.action, v.issues])).toEqual(Array(20).fill(['valid', 'create', []]));
      expect(results.map((r) => r.status)).toEqual(Array(20).fill('created'));
      const stored = await serialsOf(h, product.id);
      expect(stored).toHaveLength(20);
      expect(stored.every((s) => s.status === 'in_stock' && s.location_id === h.a.location_id)).toBe(true);
      expect(stored[0].warranty_expiry?.toISOString()).toBe('2028-01-31T00:00:00.000Z');
      // One item per serial, each undone on its own.
      expect(new Set(items.map((i) => i.entity_id))).toEqual(new Set(stored.map((s) => s.id)));
      expect(new Set(results.map((r) => (r as { group_key?: string }).group_key)).size).toBe(20);
      expect(await stockUnits(h, product.id)).toEqual([20]);

      expect(await inStore(h.a, () => handler.laterActivity(items, revertCtx(h)))).toEqual([]);
      const outcomes = await undo(h, h.a, handler, items);
      expect(outcomes.map((o) => o.status)).toEqual(Array(20).fill('reverted'));
      expect(await serialsOf(h, product.id)).toEqual([]);
      expect(await stockUnits(h, product.id)).toEqual([20]);
    });
  });

  it('20 seriales con 19 unidades: la revisión lo dice en las 20 filas y no se crea ninguno', async () => {
    await withTwoStores(async (h) => {
      const product = await phone(h, h.a, 19);
      const run = await h.createRun(h.a);
      const { validations, results } = await loadPage(h, h.a, run, target(h), rowsOf(product.sku, imeis(20), run.table_id));
      expect(validations.map((v) => [v.status, v.issues[0].code])).toEqual(Array(20).fill(['error', SERIAL_PARITY_CODE]));
      expect(validations[0].issues[0].message).toContain('(20) que unidades en stock (19)');
      expect(results.map((r) => r.status)).toEqual(Array(20).fill('error'));
      expect(await serialsOf(h, product.id)).toEqual([]);
    });
  });

  it('si la unidad se vende entre la revisión y la carga, también son 0 seriales', async () => {
    await withTwoStores(async (h) => {
      const product = await phone(h, h.a, 20);
      const run = await h.createRun(h.a);
      const { validations, results } = await loadPage(h, h.a, run, target(h), rowsOf(product.sku, imeis(20), run.table_id), () =>
        h.tx.stock_levels.updateMany({ where: { product_id: product.id }, data: { quantity_on_hand: 19 } }),
      );
      expect(validations.every((v) => v.status === 'valid')).toBe(true);
      expect(results.map((r) => [r.status, r.error?.code])).toEqual(Array(20).fill(['error', SERIAL_PARITY_CODE]));
      expect(await serialsOf(h, product.id)).toEqual([]);
    });
  });

  it('la regla cuenta los seriales que ya había, y solo detiene su producto', async () => {
    await withTwoStores(async (h) => {
      const full = await phone(h, h.a, 2);
      const free = await phone(h, h.a, 2);
      await h.insert('inventory_serial_numbers', { product_id: full.id, serial_number: unique('old'), location_id: h.a.location_id, status: 'in_stock' });
      const run = await h.createRun(h.a);
      const [s1, s2, s3, s4] = imeis(4);
      const { results } = await loadPage(h, h.a, run, target(h), [
        stagingRow(1, { sku: full.sku, serial_number: s1 }, run.table_id),
        stagingRow(2, { sku: free.sku, serial_number: s2 }, run.table_id),
        stagingRow(3, { sku: full.sku, serial_number: s3 }, run.table_id),
        stagingRow(4, { sku: free.sku, serial_number: s4 }, run.table_id),
      ]);
      expect(results.map((r) => r.error?.code ?? r.status)).toEqual([SERIAL_PARITY_CODE, 'created', SERIAL_PARITY_CODE, 'created']);
      expect(await serialsOf(h, full.id)).toHaveLength(1);
      expect(await serialsOf(h, free.id)).toHaveLength(2);
    });
  });

  it('vendido, reservado, en un documento o trasladado: queda bloqueado por uso; editado, por cambio; el resto se deshace', async () => {
    await withTwoStores(async (h) => {
      const product = await phone(h, h.a, 6);
      const other = (await h.insert('inventory_locations', {
        organization_id: h.a.organization_id,
        store_id: h.a.store_id,
        name: unique('Bodega 2'),
        code: unique('B2'),
      })) as number;
      const run = await h.createRun(h.a);
      const handler = target(h);
      const { items } = await loadPage(h, h.a, run, handler, rowsOf(product.sku, imeis(6), run.table_id, { location: await locationName(h, h.a) }));
      const [sold, reserved, documented, moved, edited, free] = items.map((i) => i.entity_id as number);
      const change = (id: number, data: Prisma.inventory_serial_numbersUncheckedUpdateManyInput) =>
        h.tx.inventory_serial_numbers.updateMany({ where: { id }, data });
      await change(sold, { status: 'sold', sold_date: new Date() });
      await change(reserved, { status: 'reserved' });
      await h.insert('sales_document_serials', { serial_number_id: documented, document_item_id: 1 });
      await change(moved, { location_id: other });
      await change(edited, { notes: 'pantalla rayada' });

      const expected = ['used_downstream', 'used_downstream', 'used_downstream', 'used_downstream', 'changed_after_import'];
      const later = await inStore(h.a, () => handler.laterActivity(items, revertCtx(h)));
      expect(new Map(later.map((l) => [l.item_id, l.reason]))).toEqual(new Map(expected.map((reason, i) => [items[i].id, reason])));
      const outcomes = await undo(h, h.a, handler, items);
      expect(outcomes.map((o) => [o.status, o.reason])).toEqual([...expected.map((reason) => ['blocked', reason]), ['reverted', undefined]]);
      expect((await serialsOf(h, product.id)).map((s) => s.id).sort()).toEqual([sold, reserved, documented, moved, edited].sort());
      expect((await serialsOf(h, product.id)).some((s) => s.id === free)).toBe(false);
    });
  });

  it('el servidor se cae, alguien vende uno de los seriales creados y luego se da «Continuar»: también se reconoce y su deshacer dice que se vendió', async () => {
    await withTwoStores(async (h) => {
      const product = await phone(h, h.a, 2);
      const run = await h.createRun(h.a);
      const handler = target(h);
      const rows = rowsOf(product.sku, imeis(2), run.table_id, { location: await locationName(h, h.a) });
      const startedAt = new Date(Date.now() - 1_000);
      const { items: lost } = await loadPage(h, h.a, run, handler, rows);
      const [sold, free] = lost.map((i) => i.entity_id as number);
      // The page never committed: its serials are there and its items are not.
      await h.tx.import_run_items.deleteMany({ where: { run_id: run.id } });
      await h.tx.inventory_serial_numbers.updateMany({ where: { id: sold }, data: { status: 'sold', sold_date: new Date() } });

      const ctx = applyCtx(h, h.a, run);
      const goOn = (at: Date) => inStore(h.a, () => reconcileInterrupted(handler, rows, nextPageMark(null, rows, handler, null, at), ctx));
      const { adopted, rejected } = await goOn(startedAt);
      expect(rows.map((row) => adopted.get(row.id)?.entity_id)).toEqual([sold, free]);
      expect([...rejected]).toEqual([]);
      // A sold serial that was there before the page is not its own.
      expect((await goOn(new Date(Date.now() + 60_000))).adopted.size).toBe(0);

      const after = (await inStore(h.a, () => handler.captureAfter([sold], [], ctx)))[sold] as Record<string, unknown>;
      const item = await itemOf(h, run, handler.key, rows[0].row_ref, sold, after);
      const later = await inStore(h.a, () => handler.laterActivity([item], revertCtx(h)));
      expect(later.map((l) => [l.item_id, l.reason])).toEqual([[item.id, 'used_downstream']]);
    });
  });

  it('un SKU o una bodega de la tienda B no existen para la A: nada se escribe en ninguna', async () => {
    await withTwoStores(async (h) => {
      const own = await phone(h, h.a, 5);
      const foreign = await phone(h, h.b, 5);
      const run = await h.createRun(h.a);
      const [s1, s2] = imeis(2);
      const handler = new SerialNumbersImportTarget({ withoutScope: () => h.tx } as never, forbidden('writer'));
      const { validations, results } = await loadPage(h, h.a, run, handler, [
        stagingRow(1, { sku: foreign.sku, serial_number: s1 }, run.table_id),
        stagingRow(2, { sku: own.sku, serial_number: s2, location: await locationName(h, h.b) }, run.table_id),
      ]);
      expect(validations.map((v) => [v.status, v.issues.map((i) => `${i.field}:${i.code}`)])).toEqual([
        ['error', ['sku:not_found']],
        ['error', ['location:not_found']],
      ]);
      expect(results.map((r) => r.error?.code)).toEqual(['not_found', 'not_found']);
      // Even if the preview had let the row through.
      const forced = await inStore(h.a, () =>
        handler.applyPage([stagingRow(1, { sku: foreign.sku, serial_number: s1 }, run.table_id)], {
          tx: h.tx,
          run_public_id: run.public_id,
          snapshot: { run_id: run.id, store_id: h.a.store_id, organization_id: h.a.organization_id } as never,
        }),
      );
      expect(forced[0]).toMatchObject({ status: 'error', error: { code: 'not_found' } });
      expect([...(await serialsOf(h, own.id)), ...(await serialsOf(h, foreign.id))]).toEqual([]);
    });
  });

  it('un ítem que apunta a un serial de otra tienda no borra nada', async () => {
    await withTwoStores(async (h) => {
      const product = await phone(h, h.a, 1);
      const foreign = await phone(h, h.b, 1);
      const theirs = (await h.insert('inventory_serial_numbers', { product_id: foreign.id, serial_number: unique('b'), location_id: h.b.location_id, status: 'in_stock' })) as number;
      const run = await h.createRun(h.a);
      const handler = target(h);
      const { items } = await loadPage(h, h.a, run, handler, rowsOf(product.sku, imeis(1), run.table_id));
      const [outcome] = await undo(h, h.a, handler, [{ ...items[0], entity_id: theirs }]);
      expect(outcome).toMatchObject({ status: 'not_applicable', reason: 'not_found' });
      expect(await serialsOf(h, foreign.id)).toHaveLength(1);
    });
  });

  it('serial repetido en el archivo, ya registrado aquí o en otra empresa: error de su fila, sin decir de quién es', async () => {
    await withTwoStores(async (h) => {
      const product = await phone(h, h.a, 10);
      const foreign = await phone(h, h.b, 10);
      const [mine, theirs, fresh] = imeis(3);
      await h.insert('inventory_serial_numbers', { product_id: product.id, serial_number: mine, location_id: h.a.location_id, status: 'sold' });
      await h.insert('inventory_serial_numbers', { product_id: foreign.id, serial_number: theirs, location_id: h.b.location_id, status: 'in_stock' });
      const run = await h.createRun(h.a);
      const { validations, results } = await loadPage(h, h.a, run, target(h), rowsOf(product.sku, [mine.toLowerCase(), theirs, fresh, fresh.toLowerCase()], run.table_id));
      expect(validations.map((v) => v.issues[0]?.code ?? v.status)).toEqual(['serial_exists', 'serial_exists', 'valid', 'duplicate_in_file']);
      expect(validations[0].issues[0].message).toBe(validations[1].issues[0].message);
      expect(results.map((r) => r.status)).toEqual(['error', 'error', 'created', 'error']);
    });
  });

  it('variante por su SKU, SKU sin distinguir mayúsculas y producto que no maneja seriales', async () => {
    await withTwoStores(async (h) => {
      const product = await createProduct(h, h.a, { requires_serial_numbers: true });
      const sku = unique('var');
      const variant = (await h.insert('product_variants', { product_id: product.id, sku, name: 'Negro' })) as number;
      await setStock(h, h.a, product.id, 1, variant);
      const plain = await createProduct(h, h.a);
      await setStock(h, h.a, plain.id, 5);
      const run = await h.createRun(h.a);
      const [s1, s2] = imeis(2);
      const { validations, results } = await loadPage(h, h.a, run, target(h), [
        stagingRow(1, { sku: sku.toLowerCase(), serial_number: s1 }, run.table_id),
        stagingRow(2, { sku: plain.sku, serial_number: s2 }, run.table_id),
      ]);
      expect(results[0].status).toBe('created');
      expect((await serialsOf(h, product.id))[0]).toMatchObject({ product_variant_id: variant, serial_number: s1 });
      expect(validations[1].issues[0].code).toBe('not_serialized');
    });
  });

  it('la bodega solo se puede omitir cuando la tienda tiene una', async () => {
    await withTwoStores(async (h) => {
      const product = await phone(h, h.a, 1);
      await h.insert('inventory_locations', { organization_id: h.a.organization_id, store_id: h.a.store_id, name: unique('otra'), code: unique('O') });
      const run = await h.createRun(h.a);
      const { validations } = await loadPage(h, h.a, run, target(h), [
        stagingRow(1, { sku: '', serial_number: '' }, run.table_id),
        stagingRow(2, { sku: product.sku, serial_number: imeis(1)[0] }, run.table_id),
      ]);
      expect(validations[0].issues.map((i) => `${i.field}:${i.code}`)).toEqual(['serial_number:required', 'sku:required', 'location:required']);
      expect(validations[1].issues.map((i) => i.code)).toEqual(['required']);
    });
  });

  async function locationName(h: TwoStoreHarness, store: HarnessStore): Promise<string> {
    const found = await h.tx.inventory_locations.findFirstOrThrow({ where: { id: store.location_id } });
    return found.name.toUpperCase();
  }
});
